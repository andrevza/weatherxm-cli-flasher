import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getOfficialFirmware, inspectFirmwareImage, listCachedFirmware, loadLatestCachedManifest, retainCatalogManifest } from '../src/firmwareStore.js';
import { resolveCatalogFirmware } from '../src/catalog.js';
import { WG1200_CONSTANTS } from '../src/upstream/flasher/constants.js';
import type { FirmwareManifest } from '../src/upstream/flasher/manifest.js';
import { validateManifest } from '../src/upstream/flasher/manifest.js';
import { createSignedWeatherXmImage } from './fixtures/secureFirmware.js';
import { selectStageOnlyFirmware } from '../src/device.js';

const dirs: string[] = [];
async function tempDir() { const dir = await mkdtemp(join(tmpdir(), 'wg1200-fw-cache-')); dirs.push(dir); return dir; }
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

function manifestFor(data: Uint8Array) {
  const entry = { name: 'WeatherXM', version: '0.8.34', file: 'https://flash.weatherxm.com/firmware/wxm.bin', bytes: data.byteLength,
    sha256: createHashHex(data), category: 'weatherxm', secure_boot_v2: true };
  const mesh = { ...entry, name: 'Meshtastic', category: 'meshtastic' };
  return { schema: 1, hardware: WG1200_CONSTANTS.HARDWARE, chip: WG1200_CONSTANTS.CHIP, flash_bytes: WG1200_CONSTANTS.FLASH_SIZE_BYTES,
    app_partition_bytes: WG1200_CONSTANTS.MAX_APP_SIZE_BYTES, firmwares: { weatherxm: entry, meshtastic: mesh } };
}
function createHashHex(data: Uint8Array) { return createHash('sha256').update(data).digest('hex'); }
function fetchMock(data: Uint8Array, options: { failFirstImage?: boolean; truncated?: boolean; badHash?: boolean } = {}) {
  const manifest = manifestFor(data);
  const requests: string[] = [];
  let imageRequest = 0;
  const fetcher = vi.fn(async (input: string | URL | Request) => {
    const url = String(input); requests.push(url);
    if (url.endsWith('/manifest.json')) return new Response(JSON.stringify(manifest), { status: 200, headers: { 'content-type': 'application/json' } });
    imageRequest++;
    if (options.failFirstImage && imageRequest === 1) throw new TypeError('simulated network reset');
    const body = options.truncated ? data.subarray(0, data.length - 12) : data;
    const headers = options.truncated ? { 'content-length': String(data.length) } : { 'content-length': String(body.length) };
    const responseData = options.badHash ? Uint8Array.from(body, (value, index) => index === 45 ? value ^ 1 : value) : body;
    return new Response(Buffer.from(responseData), { status: 200, headers });
  }) as unknown as typeof fetch;
  return { fetcher, requests, imageRequest };
}

describe('verified persistent firmware cache', () => {
  it('resolves stable defaults, exact legacy and experimental versions, and rejects missing or ambiguous versions', () => {
    const data = createSignedWeatherXmImage().data;
    const manifest = manifestFor(data) as FirmwareManifest;
    manifest.firmwares.weatherxm_0_6_2 = { ...manifest.firmwares.weatherxm, version: '0.6.2', label: 'WeatherXM v0.6.2', file: 'legacy.bin' };
    manifest.firmwares.weatherxm_0_9_4_exp = { ...manifest.firmwares.weatherxm, version: '0.9.4', label: 'WeatherXM v0.9.4 experimental', file: 'experimental.bin' };
    expect(resolveCatalogFirmware(manifest, 'weatherxm').entry.version).toBe('0.8.34');
    expect(resolveCatalogFirmware(manifest, 'weatherxm', '0.6.2').entry.version).toBe('0.6.2');
    expect(resolveCatalogFirmware(manifest, 'weatherxm', '0.9.4').entry.version).toBe('0.9.4');
    expect(resolveCatalogFirmware(manifest, 'weatherxm_0_9_4_exp').entry.version).toBe('0.9.4');
    expect(() => resolveCatalogFirmware(manifest, 'weatherxm', '0.7.0')).toThrow(/unavailable.*no release was substituted/);
    manifest.firmwares.weatherxm_0_9_4_duplicate = { ...manifest.firmwares.weatherxm_0_9_4_exp };
    expect(() => resolveCatalogFirmware(manifest, 'weatherxm', '0.9.4')).toThrow(/ambiguous/);
    const genericCatalog = { ...manifest, firmwares: { wxm_stable_default: { ...manifest.firmwares.weatherxm, category: 'weatherxm' } }, defaults: { weatherxm: 'wxm_stable_default' } } as FirmwareManifest;
    expect(resolveCatalogFirmware(genericCatalog, 'weatherxm').key).toBe('wxm_stable_default');
    expect(validateManifest(genericCatalog).firmwares.wxm_stable_default.version).toBe('0.8.34');
    const changedDefault = { ...manifest, defaults: { weatherxm: 'weatherxm_0_9_4_exp' } } as FirmwareManifest;
    expect(resolveCatalogFirmware(changedDefault, 'weatherxm').key).toBe('weatherxm_0_9_4_exp');
  });

  it('selects WeatherXM 0.9.4 through the inventory resolver and retains historical cached selection offline', async () => {
    const dir = await tempDir(); const { data } = createSignedWeatherXmImage('0.9.4-g68681d6');
    const manifest = manifestFor(data) as FirmwareManifest;
    manifest.firmwares.weatherxm.version = '0.9.4';
    const url = 'https://flash.weatherxm.com/firmware/manifest.json';
    const fetcher = vi.fn(async (input: string | URL | Request) => String(input).endsWith('/manifest.json')
      ? new Response(JSON.stringify(manifest), { status: 200 })
      : new Response(Buffer.from(data), { status: 200, headers: { 'content-length': String(data.byteLength) } })) as unknown as typeof fetch;
    const selected = await selectStageOnlyFirmware({ version: '0.9.4', manifestUrl: url, cacheDirectory: dir, fetcher });
    expect(selected).toMatchObject({ entry: { version: '0.9.4' }, descriptor: { version: '0.9.4-g68681d6' }, reused: false });
    expect(selected.verified.sha256).toBe(createHashHex(data));
    for (const name of await readdir(dir)) if (name.startsWith('catalog-')) await rm(join(dir, name), { force: true });
    const offline = await selectStageOnlyFirmware({ version: '0.9.4', manifestUrl: url, offline: true, cacheDirectory: dir,
      fetcher: vi.fn(async () => { throw new TypeError('offline'); }) as unknown as typeof fetch });
    expect(offline.cachePath).toBe(selected.cachePath);
    expect(offline.reused).toBe(true);
  });

  it('downloads exact release, verifies image/hash/signature, promotes atomically and reuses offline', async () => {
    const dir = await tempDir(); const { data } = createSignedWeatherXmImage(); const mock = fetchMock(data, { failFirstImage: true });
    const progress: Array<{ stage: string; completed?: number; total?: number }> = [];
    const first = await getOfficialFirmware({ key: 'weatherxm', manifestUrl: 'https://flash.weatherxm.com/firmware/manifest.json', version: 'v0.8.34',
      cacheDirectory: dir, fetcher: mock.fetcher, progress: (event) => progress.push(event) });
    expect(first).toMatchObject({ reused: false, entry: { version: '0.8.34' }, descriptor: { firmwareType: 'weatherxm' }, signature: { signatureValid: true } });
    expect(await readFile(first.cachePath)).toEqual(Buffer.from(data));
    expect(JSON.parse(await readFile(`${first.cachePath}.json`, 'utf8')).formatVersion).toBe(2);
    const before = mock.requests.filter((url) => url.endsWith('/wxm.bin')).length;
    const offline = await getOfficialFirmware({ key: 'weatherxm', manifestUrl: 'https://flash.weatherxm.com/firmware/manifest.json',
      offline: true, cacheDirectory: dir, fetcher: mock.fetcher });
    expect(offline.reused).toBe(true);
    expect(mock.requests.filter((url) => url.endsWith('/wxm.bin')).length).toBe(before);
    expect(progress.some((event) => event.stage === 'Downloading firmware' && event.completed === data.length)).toBe(true);
    expect((await readdir(dir)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('keeps verified historical firmware selectable when its catalog and cached manifest disappear', async () => {
    const dir = await tempDir(); const { data } = createSignedWeatherXmImage(); const mock = fetchMock(data);
    const retained = await getOfficialFirmware({ key: 'weatherxm', version: '0.8.34', manifestUrl: 'https://flash.weatherxm.com/firmware/manifest.json', cacheDirectory: dir, fetcher: mock.fetcher });
    for (const name of await readdir(dir)) if (name.startsWith('catalog-')) await rm(join(dir, name), { force: true });
    const offline = await getOfficialFirmware({ key: 'weatherxm', version: '0.8.34', manifestUrl: 'https://flash.weatherxm.com/firmware/manifest.json', offline: true, cacheDirectory: dir,
      fetcher: vi.fn(async () => { throw new TypeError('offline'); }) as unknown as typeof fetch });
    expect(offline.cachePath).toBe(retained.cachePath);
    expect(offline.reused).toBe(true);
    expect(await listCachedFirmware(dir)).toMatchObject([{ sha256: createHashHex(data), status: 'verified', versions: ['0.8.34'] }]);
  });

  it('accepts a safe embedded build suffix while retaining the catalog release version', async () => {
    const dir = await tempDir(); const { data } = createSignedWeatherXmImage('0.8.34-gabcdef'); const mock = fetchMock(data);
    const retained = await getOfficialFirmware({ key: 'weatherxm', version: '0.8.34', manifestUrl: 'https://flash.weatherxm.com/firmware/manifest.json', cacheDirectory: dir, fetcher: mock.fetcher });
    expect(retained.descriptor.version).toBe('0.8.34-gabcdef');
    expect(await listCachedFirmware(dir)).toMatchObject([{ status: 'verified', versions: ['0.8.34'] }]);
    for (const name of await readdir(dir)) if (name.startsWith('catalog-')) await rm(join(dir, name), { force: true });
    const offline = await getOfficialFirmware({ key: 'weatherxm', version: '0.8.34', manifestUrl: 'https://flash.weatherxm.com/firmware/manifest.json', offline: true, cacheDirectory: dir,
      fetcher: vi.fn(async () => { throw new TypeError('offline'); }) as unknown as typeof fetch });
    expect(offline.cachePath).toBe(retained.cachePath);
  });

  it('retains and validates a catalog used by offline inventory listing', async () => {
    const dir = await tempDir(); const { data } = createSignedWeatherXmImage(); const manifest = manifestFor(data) as FirmwareManifest;
    const url = 'https://flash.weatherxm.com/firmware/manifest.json';
    await retainCatalogManifest(manifest, url, dir);
    expect(await loadLatestCachedManifest(dir)).toMatchObject({ manifestUrl: url, manifest: { firmwares: { weatherxm: { version: '0.8.34' } } } });
  });

  it('retains multiple catalog IDs for identical content and reports corrupt metadata without hiding the image', async () => {
    const dir = await tempDir(); const { data } = createSignedWeatherXmImage(); const manifest = manifestFor(data) as FirmwareManifest;
    manifest.firmwares.weatherxm_alias = { ...manifest.firmwares.weatherxm, label: 'WeatherXM alias', file: 'alias.bin' };
    const fetcher = vi.fn(async (input: string | URL | Request) => String(input).endsWith('/manifest.json')
      ? new Response(JSON.stringify(manifest), { status: 200 }) : new Response(Buffer.from(data), { status: 200 } as ResponseInit)) as unknown as typeof fetch;
    const url = 'https://flash.weatherxm.com/firmware/manifest.json';
    const first = await getOfficialFirmware({ key: 'weatherxm', manifestUrl: url, cacheDirectory: dir, fetcher });
    await getOfficialFirmware({ key: 'weatherxm_alias', manifestUrl: url, cacheDirectory: dir, fetcher });
    const metadataPath = `${first.cachePath}.json`;
    expect(JSON.parse(await readFile(metadataPath, 'utf8')).associations.map((item: { catalogId: string }) => item.catalogId)).toEqual(['weatherxm', 'weatherxm_alias']);
    await writeFile(metadataPath, '{broken');
    expect(await listCachedFirmware(dir)).toMatchObject([{ status: 'metadata-invalid', sha256: createHashHex(data) }]);
  });

  it('inspects a local signed image without asserting catalog provenance', () => {
    const { data } = createSignedWeatherXmImage();
    expect(inspectFirmwareImage(data)).toMatchObject({ bytes: data.length, imageFormatValid: true, imageDigestValid: true,
      signatureValid: true, signatureStatus: 'valid', provenance: 'local-unverified', descriptor: { firmwareType: 'weatherxm' } });
    const corrupt = Uint8Array.from(data); corrupt[0] = 0;
    expect(inspectFirmwareImage(corrupt)).toMatchObject({ signatureValid: false, provenance: 'local-unverified' });
  });

  it('does not substitute releases and rejects truncated, wrong-hash and corrupt cache data', async () => {
    const dir = await tempDir(); const { data } = createSignedWeatherXmImage();
    const mock = fetchMock(data);
    await expect(getOfficialFirmware({ key: 'weatherxm', version: '0.8.33', manifestUrl: 'https://flash.weatherxm.com/firmware/manifest.json', cacheDirectory: dir, fetcher: mock.fetcher })).rejects.toThrow(/no release was substituted/);
    await expect(getOfficialFirmware({ key: 'weatherxm', manifestUrl: 'https://flash.weatherxm.com/firmware/manifest.json', cacheDirectory: dir, fetcher: fetchMock(data, { truncated: true }).fetcher })).rejects.toThrow(/Content-Length|bounded retry/);
    await expect(getOfficialFirmware({ key: 'weatherxm', manifestUrl: 'https://flash.weatherxm.com/firmware/manifest.json', cacheDirectory: dir, fetcher: fetchMock(data, { badHash: true }).fetcher })).rejects.toThrow(/SHA-256 mismatch|bounded retry/);
    const good = await getOfficialFirmware({ key: 'weatherxm', manifestUrl: 'https://flash.weatherxm.com/firmware/manifest.json', cacheDirectory: dir, fetcher: mock.fetcher });
    await writeFile(good.cachePath, new Uint8Array(data.length).fill(0));
    await expect(getOfficialFirmware({ key: 'weatherxm', manifestUrl: 'https://flash.weatherxm.com/firmware/manifest.json', offline: true, cacheDirectory: dir, fetcher: mock.fetcher })).rejects.toThrow(/corrupt or untrusted/);
  });

  it('serializes concurrent cache downloads and avoids duplicate image fetches', async () => {
    const dir = await tempDir(); const { data } = createSignedWeatherXmImage(); const mock = fetchMock(data);
    const options = { key: 'weatherxm', manifestUrl: 'https://flash.weatherxm.com/firmware/manifest.json', cacheDirectory: dir, fetcher: mock.fetcher };
    const [left, right] = await Promise.all([getOfficialFirmware(options), getOfficialFirmware(options)]);
    expect(left.verified.sha256).toBe(right.verified.sha256);
    expect(mock.requests.filter((url) => url.endsWith('/wxm.bin'))).toHaveLength(1);
  });
});
import { createHash } from 'node:crypto';
