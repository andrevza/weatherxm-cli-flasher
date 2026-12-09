import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, link, unlink, stat, readdir, rename } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fetchCatalog, resolveCatalogFirmware } from './catalog.js';
import { validateManifest } from './upstream/flasher/manifest.js';
import { parseAppDescriptor } from './upstream/flasher/appDescriptor.js';
import { parseEsp32S3ImageBoundary, verifySecureBootV2Image } from './upstream/flasher/secureBoot.js';
import type { FirmwareEntry, FirmwareManifest, VerifiedFirmware } from './upstream/flasher/manifest.js';
import { WG1200_CONSTANTS } from './upstream/flasher/constants.js';

export type FirmwareProgress = (event: { stage: string; completed?: number; total?: number; detail?: string }) => void;

export interface CachedFirmware {
  entry: FirmwareEntry;
  verified: VerifiedFirmware;
  descriptor: NonNullable<ReturnType<typeof parseAppDescriptor>>;
  cachePath: string;
  reused: boolean;
  signature: ReturnType<typeof verifySecureBootV2Image>;
  selectionSource?: 'live-catalog' | 'cached-catalog' | 'retained-cache';
}

interface CacheAssociation { catalogId: string; manifestUrl: string; downloadedAt: string; entry: FirmwareEntry; }
interface CacheMetadata { formatVersion: 1 | 2; manifestUrl: string; downloadedAt: string; entry: FirmwareEntry; catalogId?: string; associations?: CacheAssociation[]; }
const defaultCacheDirectory = () => process.env.WG1200_FIRMWARE_CACHE || join(homedir(), '.cache/weatherxm-flash/firmware');
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

export function cacheImagePath(digest: string, cacheDirectory = defaultCacheDirectory()): string {
  if (!/^[a-f0-9]{64}$/i.test(digest)) throw new Error('Invalid firmware cache digest');
  return join(cacheDirectory, `${digest.toLowerCase()}.bin`);
}

export interface FirmwareImageInspection {
  file: string | null; bytes: number; sha256: string; imageFormatValid: boolean; imageDigestValid: boolean;
  signatureValid: boolean; signatureStatus: 'valid' | 'invalid' | 'absent' | 'unsupported';
  descriptor: ReturnType<typeof parseAppDescriptor>; chipId: number | null; signerKeyDigests: string[];
  provenance: 'local-unverified'; errors: string[];
}

export function inspectFirmwareImage(data: Uint8Array, file: string | null = null): FirmwareImageInspection {
  const descriptor = parseAppDescriptor(data);
  const signature = verifySecureBootV2Image(data);
  const boundary = parseEsp32S3ImageBoundary(data);
  const imageFormatValid = signature.imageFormatValid || boundary.status === 'no-signature';
  return { file, bytes: data.byteLength, sha256: sha256(data), imageFormatValid,
    imageDigestValid: signature.imageDigestValid, signatureValid: signature.signatureValid,
    signatureStatus: signature.signatureValid ? 'valid' : boundary.status === 'no-signature' ? 'absent' : boundary.status === 'invalid-signature' ? 'invalid' : 'unsupported',
    descriptor, chipId: signature.chipId ?? boundary.chipId, signerKeyDigests: signature.blocks.flatMap((block) => block.publicKeyHash ? [block.publicKeyHash] : []),
    provenance: 'local-unverified', errors: boundary.status === 'no-signature' ? ['No Secure Boot V2 signature block is present'] : [...signature.errors] };
}

export async function inspectFirmwareFile(path: string): Promise<FirmwareImageInspection> {
  const data = new Uint8Array(await readFile(path));
  const report = inspectFirmwareImage(data, path);
  if (!report.descriptor) report.errors.unshift('ESP application descriptor was not found');
  if (data.byteLength > WG1200_CONSTANTS.MAX_APP_SIZE_BYTES) report.errors.push('Image exceeds the WG1200 application partition size');
  return report;
}

export interface CachedInventoryItem {
  file: string; sha256: string; expectedSha256: string | null; bytes: number | null; expectedBytes: number | null; status: 'verified' | 'corrupt' | 'metadata-invalid' | 'verification-failed';
  catalogIds: string[]; versions: string[]; family: string | null; downloadedAt: string | null; manifestUrls: string[]; sourceUrls: string[];
  catalogMetadata: FirmwareEntry[]; releaseClasses: string[]; signerKeyDigests: string[]; deviceSignerTrust: 'NOT_CHECKED'; metadataTrust: 'local-untrusted' | null;
  imageFormatValid: boolean | null; imageDigestValid: boolean | null; signatureValid: boolean | null; errors: string[];
}

function metadataAssociations(metadata: CacheMetadata): CacheAssociation[] {
  if (metadata.formatVersion === 2) return Array.isArray(metadata.associations) ? metadata.associations : [];
  return [{ catalogId: metadata.catalogId ?? '', manifestUrl: metadata.manifestUrl, downloadedAt: metadata.downloadedAt, entry: metadata.entry }];
}

function validCacheEntry(entry: FirmwareEntry): boolean {
  return Boolean(entry && typeof entry.name === 'string' && typeof entry.version === 'string' && typeof entry.file === 'string' &&
    Number.isSafeInteger(entry.bytes) && entry.bytes > 0 && /^[a-f0-9]{64}$/i.test(entry.sha256) && entry.secure_boot_v2 === true);
}

function validCacheMetadata(metadata: CacheMetadata): boolean {
  if (![1, 2].includes(metadata?.formatVersion) || !validCacheEntry(metadata.entry) || typeof metadata.manifestUrl !== 'string' || typeof metadata.downloadedAt !== 'string') return false;
  if (metadata.formatVersion === 1) return true;
  const associations = metadata.associations;
  return Array.isArray(associations) && associations.length > 0 && associations.every((item) => item && typeof item.catalogId === 'string' &&
    typeof item.manifestUrl === 'string' && typeof item.downloadedAt === 'string' && validCacheEntry(item.entry));
}

function descriptorVersionMatches(catalogVersion: string, embeddedVersion: string): boolean {
  const expected = catalogVersion.replace(/^v/i, '').trim();
  const actual = embeddedVersion.replace(/^v/i, '').trim();
  return actual === expected || actual.startsWith(`${expected}-`) || actual.startsWith(`${expected}+`);
}

export async function listCachedFirmware(cacheDirectory = defaultCacheDirectory()): Promise<CachedInventoryItem[]> {
  let names: string[];
  try { names = await readdir(cacheDirectory); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  const items: CachedInventoryItem[] = [];
  for (const name of names.filter((value) => /^[a-f0-9]{64}\.bin$/i.test(value)).sort()) {
    const file = join(cacheDirectory, name); const digest = name.slice(0, 64).toLowerCase();
    let metadata: CacheMetadata;
    try {
      metadata = JSON.parse(await readFile(`${file}.json`, 'utf8')) as CacheMetadata;
      if (!validCacheMetadata(metadata)) throw new Error('invalid or unsupported cache metadata format');
    } catch (error) {
      items.push({ file, sha256: digest, expectedSha256: null, bytes: null, expectedBytes: null, status: 'metadata-invalid', catalogIds: [], versions: [], family: null,
        releaseClasses: [], signerKeyDigests: [], deviceSignerTrust: 'NOT_CHECKED', metadataTrust: null,
        downloadedAt: null, manifestUrls: [], sourceUrls: [], catalogMetadata: [], imageFormatValid: null, imageDigestValid: null, signatureValid: null,
        errors: [error instanceof Error ? error.message : String(error)] });
      continue;
    }
    try {
      const data = new Uint8Array(await readFile(file)); const actual = sha256(data);
      const evidence = inspectFirmwareImage(data, file);
      const associations = metadataAssociations(metadata);
      const errors: string[] = [];
      const integrityValid = actual === digest && actual === metadata.entry.sha256.toLowerCase();
      if (!integrityValid) errors.push('content hash does not match filename or retained metadata');
      if (data.byteLength !== metadata.entry.bytes) errors.push('image size does not match retained catalog metadata');
      if (!evidence.descriptor || data.byteLength > WG1200_CONSTANTS.MAX_APP_SIZE_BYTES ||
          (metadata.entry.category && evidence.descriptor.firmwareType !== metadata.entry.category)) errors.push('image structure, descriptor family, or application size is invalid');
      if (evidence.descriptor && !descriptorVersionMatches(metadata.entry.version, evidence.descriptor.version)) errors.push('retained version does not match the embedded application descriptor');
      for (const association of associations) {
        if (association.entry.sha256.toLowerCase() !== actual || association.entry.bytes !== data.byteLength ||
            !evidence.descriptor || !descriptorVersionMatches(association.entry.version, evidence.descriptor.version) ||
            familyOf(association.entry) !== evidence.descriptor?.firmwareType) errors.push(`retained catalog association '${association.catalogId || '(unknown id)'}' conflicts with image evidence`);
      }
      if (!evidence.signatureValid) errors.push(`Secure Boot V2 signature is not valid: ${evidence.errors.join('; ')}`);
      items.push({ file, sha256: digest, expectedSha256: metadata.entry.sha256, bytes: data.byteLength, expectedBytes: metadata.entry.bytes,
        status: !integrityValid ? 'corrupt' : errors.length ? 'verification-failed' : 'verified',
        catalogIds: [...new Set(associations.map((association) => association.catalogId).filter(Boolean))],
        versions: [...new Set(associations.map((association) => association.entry.version))],
        family: associations[0]?.entry.category ?? evidence.descriptor?.firmwareType ?? null,
        sourceUrls: associations.map((association) => { try { return new URL(association.entry.file, association.manifestUrl).href; } catch { return ''; } }).filter(Boolean),
        catalogMetadata: associations.map((association) => association.entry),
        releaseClasses: [...new Set(associations.map((association) => /(?:legacy|previous|deprecated)/i.test(`${association.catalogId} ${association.entry.label ?? ''}`) ? 'legacy'
          : /(?:experimental|_exp(?:_|$)|\bexp\b)/i.test(`${association.catalogId} ${association.entry.label ?? ''}`) ? 'experimental'
            : /stable/i.test(association.entry.label ?? '') ? 'stable' : 'unclassified'))],
        signerKeyDigests: evidence.signerKeyDigests, deviceSignerTrust: 'NOT_CHECKED', metadataTrust: 'local-untrusted',
        downloadedAt: associations.map((association) => association.downloadedAt).sort()[0] ?? metadata.downloadedAt,
        manifestUrls: [...new Set(associations.map((association) => association.manifestUrl).filter(Boolean))],
        imageFormatValid: evidence.imageFormatValid, imageDigestValid: evidence.imageDigestValid,
        signatureValid: evidence.signatureValid, errors });
    } catch (error) {
      let size: number | null = null; try { size = (await stat(file)).size; } catch { /* missing cache payload */ }
      items.push({ file, sha256: digest, expectedSha256: metadata.entry.sha256, bytes: size, expectedBytes: metadata.entry.bytes, status: 'verification-failed',
        catalogIds: [...new Set(metadataAssociations(metadata).map((association) => association.catalogId).filter(Boolean))],
        versions: [...new Set(metadataAssociations(metadata).map((association) => association.entry.version))],
        family: metadata.entry.category ?? null, downloadedAt: metadata.downloadedAt,
        sourceUrls: metadataAssociations(metadata).map((association) => { try { return new URL(association.entry.file, association.manifestUrl).href; } catch { return ''; } }).filter(Boolean),
        catalogMetadata: metadataAssociations(metadata).map((association) => association.entry),
        releaseClasses: [], signerKeyDigests: [], deviceSignerTrust: 'NOT_CHECKED', metadataTrust: 'local-untrusted',
        manifestUrls: [...new Set(metadataAssociations(metadata).map((association) => association.manifestUrl).filter(Boolean))],
        imageFormatValid: null, imageDigestValid: null, signatureValid: null,
        errors: [error instanceof Error ? error.message : String(error)] });
    }
  }
  return items;
}

export async function readCachedFirmware(file: string, cacheDirectory = defaultCacheDirectory(), selectedEntry?: FirmwareEntry): Promise<CachedFirmware> {
  if (!/^[a-f0-9]{64}\.bin$/i.test(file)) throw new Error('Invalid content-addressed firmware cache filename');
  const absolute = join(cacheDirectory, file);
  const data = new Uint8Array(await readFile(absolute));
  const metadata = JSON.parse(await readFile(`${absolute}.json`, 'utf8')) as CacheMetadata;
  if (!validCacheMetadata(metadata)) throw new Error('Cached firmware metadata is invalid');
  const actual = sha256(data);
  if (actual !== file.slice(0, 64).toLowerCase() || actual !== metadata.entry.sha256.toLowerCase()) throw new Error('Cached firmware content hash mismatch');
  const entry = selectedEntry ?? metadata.entry;
  const signature = validateImage({ ...entry, sha256: actual }, data);
  const descriptor = parseAppDescriptor(data);
  if (!descriptor) throw new Error('Cached firmware has no valid ESP application descriptor');
  if (!descriptorVersionMatches(entry.version, descriptor.version)) throw new Error('Retained catalog version does not match the embedded firmware descriptor');
  return { entry, verified: { entry, data, sha256: actual }, descriptor, cachePath: absolute, reused: true, signature, selectionSource: 'retained-cache' };
}

function familyOf(entry: FirmwareEntry): string {
  return entry.category ?? (/meshtastic/i.test(entry.name) ? 'meshtastic' : /weatherxm/i.test(entry.name) ? 'weatherxm' : '');
}

async function resolveRetainedCache(key: string, version: string | undefined, cacheDirectory: string): Promise<CachedFirmware | null> {
  const names = await readdir(cacheDirectory).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? [] : Promise.reject(error));
  const matches: Array<{ file: string; entry: FirmwareEntry; catalogId: string }> = [];
  for (const name of names.filter((value) => /^[a-f0-9]{64}\.bin$/i.test(value))) {
    try {
      const metadata = JSON.parse(await readFile(join(cacheDirectory, `${name}.json`), 'utf8')) as CacheMetadata;
      if (!validCacheMetadata(metadata)) continue;
      for (const association of metadataAssociations(metadata)) {
        const exactId = association.catalogId === key;
        const familyMatch = familyOf(association.entry) === key;
        if (version ? (exactId || familyMatch) && association.entry.version.replace(/^v/i, '') === version.replace(/^v/i, '') : exactId || familyMatch) {
          matches.push({ file: name, entry: association.entry, catalogId: association.catalogId });
        }
      }
    } catch { /* Invalid historical metadata is reported by inventory listing and is not selectable. */ }
  }
  const unique = [...new Map(matches.map((candidate) => [candidate.file, candidate])).values()];
  if (unique.length > 1) throw new Error(`Cached firmware selection '${key}${version ? ` ${version}` : ''}' is ambiguous; use an exact catalog identifier or --version. Available: ${unique.map((item) => `${item.catalogId || 'unknown-id'} ${item.entry.version}`).join(', ')}`);
  if (!unique.length) return null;
  const chosen = unique[0];
  try { return await readCachedFirmware(chosen.file, cacheDirectory, chosen.entry); }
  catch (error) { throw new Error(`Cached firmware ${chosen.entry.version} failed revalidation: ${error instanceof Error ? error.message : String(error)}`); }
}

function validateImage(entry: FirmwareEntry, data: Uint8Array): CachedFirmware['signature'] {
  if (data.byteLength !== entry.bytes) throw new Error(`Firmware size mismatch: expected ${entry.bytes}, received ${data.byteLength}`);
  if (data.byteLength > WG1200_CONSTANTS.MAX_APP_SIZE_BYTES) throw new Error('Firmware image exceeds the WG1200 application partition');
  const actual = sha256(data);
  if (actual.toLowerCase() !== entry.sha256.toLowerCase()) throw new Error(`Firmware SHA-256 mismatch: expected ${entry.sha256}, received ${actual}`);
  const descriptor = parseAppDescriptor(data);
  if (!descriptor) throw new Error('Firmware image has no valid ESP application descriptor');
  if (entry.category && descriptor.firmwareType !== entry.category) throw new Error(`Firmware descriptor type ${descriptor.firmwareType} does not match manifest category ${entry.category}`);
  const signature = verifySecureBootV2Image(data);
  if (!signature.imageFormatValid || !signature.imageDigestValid || !signature.signatureValid) {
    throw new Error(`Firmware Secure Boot V2 signature validation failed: ${signature.errors.join('; ')}`);
  }
  if (signature.chipId !== 9) throw new Error('Firmware image is not for ESP32-S3');
  return signature;
}

async function readVerifiedCache(entry: FirmwareEntry, manifestUrl: string, cacheDirectory: string): Promise<CachedFirmware | null> {
  const path = cacheImagePath(entry.sha256, cacheDirectory);
  const metadataPath = `${path}.json`;
  try {
    const data = await readFile(path);
    let metadata: CacheMetadata | null = null;
    try { metadata = JSON.parse(await readFile(metadataPath, 'utf8')) as CacheMetadata; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (metadata && !validCacheMetadata(metadata)) throw new Error('Cached firmware metadata format or content is invalid');
    const signature = validateImage(entry, data);
    const descriptor = parseAppDescriptor(data)!;
    if (!metadata) {
      // Recover an image promoted before a process interruption; its complete
      // content is rechecked against the currently validated HTTPS manifest.
      const temp = `${metadataPath}.${randomUUID()}.tmp`;
      const handle = await open(temp, 'wx', 0o600);
      try { await handle.writeFile(JSON.stringify({ formatVersion: 2, manifestUrl, downloadedAt: new Date().toISOString(), catalogId: '', entry,
        associations: [{ catalogId: '', manifestUrl, downloadedAt: new Date().toISOString(), entry }] } satisfies CacheMetadata)); await handle.sync(); }
      finally { await handle.close(); }
      try { await promoteNoReplace(temp, metadataPath); }
      catch (error) { await unlink(temp).catch(() => undefined); if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    return { entry, verified: { entry, data, sha256: sha256(data) }, descriptor, cachePath: path, reused: true, signature, selectionSource: 'live-catalog' };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`Cached firmware is corrupt or untrusted at ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function recordAssociation(path: string, manifestUrl: string, catalogId: string, entry: FirmwareEntry): Promise<void> {
  let current: CacheMetadata | undefined;
  try { current = JSON.parse(await readFile(`${path}.json`, 'utf8')) as CacheMetadata; } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (current && !validCacheMetadata(current)) throw new Error('Existing firmware cache metadata is invalid and was preserved');
  const downloadedAt = current?.downloadedAt ?? new Date().toISOString();
  const associations = current ? metadataAssociations(current) : [];
  const association: CacheAssociation = { catalogId, manifestUrl, downloadedAt: new Date().toISOString(), entry };
  const next: CacheMetadata = { formatVersion: 2, manifestUrl, downloadedAt, catalogId, entry,
    associations: [...associations.filter((item) => !(item.catalogId === catalogId && item.manifestUrl === manifestUrl && item.entry.version === entry.version)), association] };
  const temp = `${path}.json.${randomUUID()}.tmp`;
  const handle = await open(temp, 'wx', 0o600);
  try { await handle.writeFile(JSON.stringify(next, null, 2)); await handle.sync(); } finally { await handle.close(); }
  await rename(temp, `${path}.json`);
}

async function downloadToTemporaryFile(url: string, destination: string, expectedBytes: number,
  onProgress?: FirmwareProgress, fetcher: typeof fetch = fetch): Promise<{ bytes: number; sha256: string }> {
  const response = await fetcher(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`Firmware download failed: HTTP ${response.status} ${response.statusText}`);
  if (!response.body) throw new Error('Firmware download response has no body');
  const headerLength = response.headers.get('content-length');
  const contentLength = headerLength && /^\d+$/.test(headerLength) ? Number(headerLength) : undefined;
  if (contentLength !== undefined && contentLength !== expectedBytes) throw new Error(`HTTP Content-Length ${contentLength} does not match manifest size ${expectedBytes}`);
  const handle = await open(destination, 'wx', 0o600);
  const hash = createHash('sha256');
  let completed = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      hash.update(value);
      let offset = 0;
      while (offset < value.byteLength) {
        const result = await handle.write(value, offset, value.byteLength - offset);
        if (result.bytesWritten <= 0) throw new Error('Firmware cache write made no progress');
        offset += result.bytesWritten;
      }
      completed += value.byteLength;
      onProgress?.({ stage: 'Downloading firmware', completed, total: contentLength ?? expectedBytes });
      if (completed > expectedBytes) throw new Error('Firmware download exceeded the manifest size');
    }
    if (contentLength !== undefined && completed !== contentLength) throw new Error(`Truncated firmware response: expected Content-Length ${contentLength}, received ${completed}`);
    if (completed !== expectedBytes) throw new Error(`Firmware size mismatch: expected ${expectedBytes}, received ${completed}`);
    await handle.sync();
    return { bytes: completed, sha256: hash.digest('hex') };
  } finally {
    reader.releaseLock();
    await handle.close();
  }
}

async function promoteNoReplace(temp: string, final: string): Promise<void> {
  await link(temp, final);
  await unlink(temp);
}

async function acquireCacheLock(path: string, onWait: () => Promise<CachedFirmware | null>): Promise<Awaited<ReturnType<typeof open>> | null> {
  const deadline = Date.now() + 10 * 60_000;
  for (;;) {
    try {
      const handle = await open(path, 'wx', 0o600);
      await handle.writeFile(`${process.pid}\n`);
      return handle;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const cached = await onWait();
      if (cached) return null;
      if (Date.now() >= deadline) throw new Error('Timed out waiting for another verified firmware cache download to finish');
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}

async function cacheManifest(manifest: FirmwareManifest, manifestUrl: string, cacheDirectory: string): Promise<void> {
  const path = join(cacheDirectory, `catalog-${createHash('sha256').update(manifestUrl).digest('hex')}.json`);
  const temp = `${path}.${randomUUID()}.tmp`;
  const handle = await open(temp, 'wx', 0o600);
  try { await handle.writeFile(JSON.stringify({ manifestUrl, cachedAt: new Date().toISOString(), manifest })); await handle.sync(); }
  finally { await handle.close(); }
  try { await (await import('node:fs/promises')).rename(temp, path); }
  catch (error) { await unlink(temp).catch(() => undefined); throw error; }
}

export async function retainCatalogManifest(manifest: FirmwareManifest, manifestUrl: string, cacheDirectory = defaultCacheDirectory()): Promise<void> {
  await mkdir(cacheDirectory, { recursive: true, mode: 0o700 });
  await cacheManifest(manifest, manifestUrl, cacheDirectory);
}

export async function loadCachedManifest(manifestUrl: string, cacheDirectory = defaultCacheDirectory()): Promise<FirmwareManifest | null> {
  const path = join(cacheDirectory, `catalog-${createHash('sha256').update(manifestUrl).digest('hex')}.json`);
  try {
    const cached = JSON.parse(await readFile(path, 'utf8')) as { manifestUrl?: string; manifest?: FirmwareManifest };
    if (cached.manifestUrl !== manifestUrl || !cached.manifest) return null;
    // Revalidate schema and hardware metadata even when offline.
    const { validateManifest } = await import('./upstream/flasher/manifest.js');
    return validateManifest(cached.manifest);
  } catch { return null; }
}

export async function loadLatestCachedManifest(cacheDirectory = defaultCacheDirectory()): Promise<{ manifest: FirmwareManifest; manifestUrl: string; cachedAt: string } | null> {
  const names = await readdir(cacheDirectory).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? [] : Promise.reject(error));
  const candidates: Array<{ manifest: FirmwareManifest; manifestUrl: string; cachedAt: string }> = [];
  for (const name of names.filter((value) => /^catalog-[a-f0-9]{64}\.json$/i.test(value))) {
    try {
      const cached = JSON.parse(await readFile(join(cacheDirectory, name), 'utf8')) as { manifestUrl?: string; cachedAt?: string; manifest?: FirmwareManifest };
      if (cached.manifestUrl && cached.cachedAt && cached.manifest) candidates.push({ manifest: validateCachedManifest(cached.manifest), manifestUrl: cached.manifestUrl, cachedAt: cached.cachedAt });
    } catch { /* Ignore invalid historical catalog files; they do not authorize firmware. */ }
  }
  return candidates.sort((a, b) => b.cachedAt.localeCompare(a.cachedAt))[0] ?? null;
}

function validateCachedManifest(manifest: FirmwareManifest): FirmwareManifest {
  return validateManifest(manifest);
}

export async function getOfficialFirmware(input: {
  key: string; manifestUrl: string; version?: string; cacheDirectory?: string; progress?: FirmwareProgress;
  fetcher?: typeof fetch; offline?: boolean;
}): Promise<CachedFirmware> {
  const cacheDirectory = input.cacheDirectory ?? defaultCacheDirectory();
  await mkdir(cacheDirectory, { recursive: true, mode: 0o700 });
  const fetcher = input.fetcher ?? fetch;
  let manifest: FirmwareManifest;
  let catalogSource: CachedFirmware['selectionSource'] = 'live-catalog';
  try {
    if (input.offline) throw new Error('offline requested');
    input.progress?.({ stage: 'Retrieving firmware catalog', detail: 'connecting to official catalog' });
    manifest = await fetchCatalog(input.manifestUrl, fetcher);
    await cacheManifest(manifest, input.manifestUrl, cacheDirectory);
  } catch (error) {
    const cached = await loadCachedManifest(input.manifestUrl, cacheDirectory);
    if (!cached) {
      const retained = await resolveRetainedCache(input.key, input.version, cacheDirectory);
      if (retained) return retained;
      throw error;
    }
    catalogSource = 'cached-catalog';
    manifest = cached;
  }
  let resolved: ReturnType<typeof resolveCatalogFirmware>;
  try { resolved = resolveCatalogFirmware(manifest, input.key, input.version); }
  catch (error) {
    if (error instanceof Error && /ambiguous/i.test(error.message)) throw error;
    const retained = await resolveRetainedCache(input.key, input.version, cacheDirectory);
    if (retained) return retained;
    throw error;
  }
  const { key: catalogId, entry } = resolved;
  const cachePath = cacheImagePath(entry.sha256, cacheDirectory);
  const cached = await readVerifiedCache(entry, input.manifestUrl, cacheDirectory);
  if (cached) {
    await recordAssociation(cachePath, input.manifestUrl, catalogId, entry);
    input.progress?.({ stage: 'Verified firmware cache', completed: entry.bytes, total: entry.bytes, detail: 'reused verified image' });
    return { ...cached, selectionSource: catalogSource };
  }
  if (input.offline) throw new Error(`Verified firmware ${entry.version} is not present in the local cache`);
  const url = new URL(entry.file, input.manifestUrl);
  if (url.protocol !== 'https:' || url.origin !== new URL(input.manifestUrl).origin) throw new Error('Firmware image URL must use HTTPS and the official manifest origin');
  const lockPath = `${cachePath}.lock`;
  const lock = await acquireCacheLock(lockPath, () => readVerifiedCache(entry, input.manifestUrl, cacheDirectory));
  if (!lock) {
    const afterWait = await readVerifiedCache(entry, input.manifestUrl, cacheDirectory);
    if (afterWait) return { ...afterWait, reused: true };
    throw new Error('Concurrent firmware download ended without a valid cache entry');
  }
  try {
  const afterLock = await readVerifiedCache(entry, input.manifestUrl, cacheDirectory);
  if (afterLock) return { ...afterLock, reused: true };
  let lastError: unknown;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const temp = `${cachePath}.${randomUUID()}.tmp`;
    try {
      input.progress?.({ stage: 'Downloading firmware', detail: `attempt ${attempt}/2` });
      const downloaded = await downloadToTemporaryFile(url.href, temp, entry.bytes, input.progress, fetcher);
      if (downloaded.sha256.toLowerCase() !== entry.sha256.toLowerCase()) throw new Error(`Firmware SHA-256 mismatch: expected ${entry.sha256}, received ${downloaded.sha256}`);
      const data = new Uint8Array(await readFile(temp));
      input.progress?.({ stage: 'Validating firmware image and signature', detail: 'checking image structure and Secure Boot V2 signature' });
      const signature = validateImage(entry, data);
      const descriptor = parseAppDescriptor(data)!;
      const downloadedAt = new Date().toISOString();
      const metadata: CacheMetadata = { formatVersion: 2, manifestUrl: input.manifestUrl, downloadedAt, catalogId, entry,
        associations: [{ catalogId, manifestUrl: input.manifestUrl, downloadedAt, entry }] };
      const metadataTemp = `${cachePath}.json.${randomUUID()}.tmp`;
      const metaHandle = await open(metadataTemp, 'wx', 0o600);
      try { await metaHandle.writeFile(JSON.stringify(metadata, null, 2)); await metaHandle.sync(); }
      finally { await metaHandle.close(); }
      try { await promoteNoReplace(temp, cachePath); }
      catch (error) {
        await unlink(metadataTemp).catch(() => undefined);
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          const existing = await readVerifiedCache(entry, input.manifestUrl, cacheDirectory);
          if (existing) return existing;
        }
        throw error;
      }
      try { await promoteNoReplace(metadataTemp, `${cachePath}.json`); }
      catch (error) {
        await unlink(metadataTemp).catch(() => undefined);
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      const bytes = new Uint8Array(await readFile(cachePath));
      return { entry, verified: { entry, data: bytes, sha256: downloaded.sha256 }, descriptor, cachePath, reused: false, signature, selectionSource: catalogSource };
    } catch (error) {
      lastError = error;
      await unlink(temp).catch(() => undefined);
      if (attempt === 2 || /SHA-256 mismatch|descriptor|signature validation|Content-Length|size mismatch|exceeded/.test(error instanceof Error ? error.message : '')) break;
    }
  }
  throw new Error(`Firmware download/verification failed after bounded retry: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
  } finally {
    await lock.close();
    await unlink(lockPath).catch(() => undefined);
  }
}

export async function verifyCachedImageFile(path: string, entry: FirmwareEntry): Promise<{ data: Uint8Array; descriptor: NonNullable<ReturnType<typeof parseAppDescriptor>>; signature: ReturnType<typeof verifySecureBootV2Image>; sha256: string }> {
  const metadataPath = `${path}.json`;
  const [metadataRaw, fileStat, data] = await Promise.all([readFile(metadataPath, 'utf8'), stat(path), readFile(path)]);
  const metadata = JSON.parse(metadataRaw) as CacheMetadata;
  if (metadata.formatVersion !== 1 || metadata.entry.sha256.toLowerCase() !== entry.sha256.toLowerCase()) throw new Error('Cached firmware provenance mismatch');
  if (fileStat.size !== entry.bytes) throw new Error(`Cached firmware size mismatch: expected ${entry.bytes}, got ${fileStat.size}`);
  const signature = validateImage(entry, data);
  const descriptor = parseAppDescriptor(data);
  if (!descriptor) throw new Error('Cached firmware has no application descriptor');
  return { data: new Uint8Array(data), descriptor, signature, sha256: sha256(data) };
}
