import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compareImageBytes, createInactiveBackup, createPartitionBackup, runStageOnlyTransaction, StageOnlyVerificationFailure, validateInactiveBackup, type StageOnlyOperations } from '../src/stageOnly.js';
import { retryExactConfirmation } from '../src/verification.js';
import { createLocalStageOnlyFirmware } from '../src/device.js';
import { createSignedWeatherXmImage } from './fixtures/secureFirmware.js';

const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const md5 = (data: Uint8Array) => createHash('md5').update(data).digest('hex');
const tempDirs: string[] = [];
async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'wg1200-stage-test-'));
  tempDirs.push(dir);
  return dir;
}
async function* oneChunk(data: Uint8Array) { yield data; }
afterEach(async () => { await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

describe('Thorough image comparison', () => {
  it('reports every differing byte, first offset, contiguous ranges, and affected 4 KiB sectors', () => {
    const expected = new Uint8Array(0x2000).fill(0xaa);
    const actual = expected.slice(); actual[2] = 0; actual[3] = 0; actual[0x1001] = 0;
    expect(compareImageBytes(expected, actual)).toEqual({ equal: false, comparedBytes: 0x2000, differingBytes: 3,
      firstDifference: 2, ranges: [{ start: 2, end: 4 }, { start: 0x1001, end: 0x1002 }], rangesTruncated: false,
      affectedSectors: [0, 1] });
  });
  it('reports length mismatches and makes range truncation explicit', () => {
    expect(compareImageBytes(new Uint8Array([1, 2]), new Uint8Array([1])).firstDifference).toBe(1);
    const expected = new Uint8Array(300).fill(0xaa); const actual = expected.slice();
    for (let i = 0; i < actual.length; i += 2) actual[i] = 0;
    expect(compareImageBytes(expected, actual).ranges).toHaveLength(128);
    expect(compareImageBytes(expected, actual).rangesTruncated).toBe(true);
  });
});

function ops(overrides: Partial<StageOnlyOperations> = {}) {
  const events: string[] = [];
  const defaults: StageOnlyOperations = {
    revalidate: vi.fn(async () => { events.push('revalidate'); return true; }),
    writeApplication: vi.fn(async () => { events.push('write'); }),
    readHardwareMd5: vi.fn(async () => { events.push('md5'); return md5(bytes); }),
    readbackSha256: vi.fn(async () => { events.push('sha256'); return sha(bytes); }),
    auditUnchanged: vi.fn(async () => { events.push('audit'); return [{ name: 'otadata', offset: 0x13000, length: 8192, algorithm: 'MD5' as const,
      expectedDigest: md5(new Uint8Array(8192).fill(0xaa)), actualDigest: md5(new Uint8Array(8192).fill(0xaa)), status: 'UNCHANGED' as const }]; }),
    readOtadata: vi.fn(async () => { events.push('otadata'); return new Uint8Array(8192).fill(0xaa); }),
    resetNormal: vi.fn(async () => { events.push('reset'); }),
  };
  return { events, mock: { ...defaults, ...overrides }, input: {
    activeSlot: 'ota_1' as const, targetSlot: 'ota_0' as const, targetOffset: 0x420000, targetLength: 0x400000,
    firmwareBytes: bytes, expectedSha256: sha(bytes), expectedMd5: md5(bytes),
    otadataBefore: new Uint8Array(8192).fill(0xaa), confirm: vi.fn(async () => true),
  } };
}

describe('stage-only transaction', () => {
  it('accepts an explicitly selected, valid local WeatherXM image and rejects invalid image bytes', async () => {
    const { data } = createSignedWeatherXmImage('0.9.4-g68681d6');
    await expect(createLocalStageOnlyFirmware(data, '/tmp/weatherxm-local.bin')).resolves.toMatchObject({
      entry: { category: 'weatherxm', version: '0.9.4-g68681d6' }, verified: { sha256: sha(data) }, cachePath: '/tmp/weatherxm-local.bin',
    });
    await expect(createLocalStageOnlyFirmware(new Uint8Array([0, 1, 2]), '/tmp/invalid.bin')).rejects.toThrow(/FIRMWARE INVALID/);
  });

  it('defaults to Fast, verifies on-chip MD5 and protected state, preserves otadata, and never calls activation', async () => {
    const { events, mock, input } = ops();
    const result = await runStageOnlyTransaction(mock, input);
    expect(result).toMatchObject({ outcome: 'FIRMWARE STAGED AND VERIFIED — NOT ACTIVATED', expectedSha256: sha(bytes), actualSha256: null, bytesRead: 0, range: { start: 0x420000, end: 0x420008 } });
    expect(events).toEqual(['revalidate', 'write', 'md5', 'audit', 'otadata', 'reset']);
    expect(mock.writeApplication).toHaveBeenCalledWith(0x420000, bytes);
    expect('writeOtaSelectSector' in mock).toBe(false);
  });

  it('runs complete physical target SHA-256 only when Thorough is explicitly selected', async () => {
    const { events, mock, input } = ops();
    const result = await runStageOnlyTransaction(mock, { ...input, verificationMode: 'thorough' });
    expect(result.actualSha256).toBe(sha(bytes));
    expect(result.bytesRead).toBe(bytes.length);
    expect(events).toEqual(['revalidate', 'write', 'md5', 'sha256', 'audit', 'otadata', 'reset']);
  });

  it('blocks an active target, wrong target layout, oversized image, hash mismatch, and operator cancellation before writing', async () => {
    for (const overrides of [
      { activeSlot: 'ota_0' as const }, { targetOffset: 0x820000 }, { targetLength: 0x3fffff }, { targetSlot: 'ota_1' as const },
      { expectedSha256: '0'.repeat(64) },
    ]) {
      const { mock, input } = ops();
      await expect(runStageOnlyTransaction(mock, { ...input, ...overrides })).rejects.toThrow(/STAGING BLOCKED/);
      expect(mock.writeApplication).not.toHaveBeenCalled();
    }
    const { mock, input } = ops(); input.confirm = vi.fn(async () => false);
    await expect(runStageOnlyTransaction(mock, input)).rejects.toThrow(/OPERATOR CANCELLED/);
    expect(mock.writeApplication).not.toHaveBeenCalled();
  });

  it('stages to ota_1 when fresh selection says ota_0 is active', async () => {
    const { events, mock, input } = ops();
    const result = await runStageOnlyTransaction(mock, { ...input, activeSlot: 'ota_0', targetSlot: 'ota_1', targetOffset: 0x820000 });
    expect(result.range).toEqual({ start: 0x820000, end: 0x820008 });
    expect(events).toEqual(['revalidate', 'write', 'md5', 'audit', 'otadata', 'reset']);
    expect(mock.writeApplication).toHaveBeenCalledWith(0x820000, bytes);
  });

  it('blocks if live revalidation fails and handles write interruption as potentially partial', async () => {
    const preflight = ops({ revalidate: vi.fn(async () => false) });
    await expect(runStageOnlyTransaction(preflight.mock, preflight.input)).rejects.toThrow(/PREFLIGHT FAILED/);
    expect(preflight.mock.writeApplication).not.toHaveBeenCalled();
    const interrupted = ops({ writeApplication: vi.fn(async () => { throw new Error('timeout'); }) });
    await expect(runStageOnlyTransaction(interrupted.mock, interrupted.input)).rejects.toThrow(/TARGET MAY BE PARTIALLY WRITTEN/);
    expect(interrupted.mock.readHardwareMd5).not.toHaveBeenCalled();
    expect(interrupted.mock.readOtadata).not.toHaveBeenCalled();
  });

  it('retries a typo without repeating preflight and writes only after the complete phrase matches', async () => {
    const { events, mock, input } = ops();
    const phrase = `STAGE ota_0 WeatherXM 0.8.34 ${sha(bytes)}`;
    const entries = ['partial sha', phrase];
    input.confirm = vi.fn(() => retryExactConfirmation({ phrase, askPhrase: async () => entries.shift()!, askRetry: async () => 'retry' }));
    await runStageOnlyTransaction(mock, { ...input, verificationMode: 'thorough' });
    expect(events).toEqual(['revalidate', 'write', 'md5', 'sha256', 'audit', 'otadata', 'reset']);
    expect(mock.writeApplication).toHaveBeenCalledTimes(1);
  });

  it('does not revalidate or write after five incorrect confirmation phrases', async () => {
    const { mock, input } = ops();
    const phrase = `STAGE ota_0 WeatherXM 0.8.34 ${sha(bytes)}`;
    input.confirm = vi.fn(() => retryExactConfirmation({ phrase, askPhrase: async () => `${phrase.slice(0, -1)}x`, askRetry: async () => 'retry' }));
    await expect(runStageOnlyTransaction(mock, input)).rejects.toThrow(/OPERATOR CANCELLED/);
    expect(mock.revalidate).not.toHaveBeenCalled();
    expect(mock.writeApplication).not.toHaveBeenCalled();
  });

  it('does not accept hardware MD5 or SHA-256 mismatch and audits unchanged regions after target MD5 failure', async () => {
    const md5Fail = ops({ readHardwareMd5: vi.fn(async () => 'f'.repeat(32)) });
    const md5Error = await runStageOnlyTransaction(md5Fail.mock, md5Fail.input).catch((error) => error);
    expect(md5Error).toBeInstanceOf(StageOnlyVerificationFailure);
    expect(md5Error.integrityAudit).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'otadata', status: 'UNCHANGED' })]));
    expect(md5Fail.mock.auditUnchanged).toHaveBeenCalledOnce();
    expect(md5Fail.mock.readbackSha256).not.toHaveBeenCalled();
    const shaFail = ops({ readbackSha256: vi.fn(async () => 'f'.repeat(64)) });
    await expect(runStageOnlyTransaction(shaFail.mock, { ...shaFail.input, verificationMode: 'thorough' })).rejects.toThrow(/SHA-256 expected/);
    expect(shaFail.mock.readOtadata).not.toHaveBeenCalled();
  });

  it('classifies verification I/O failures and does not proceed to later checks', async () => {
    const md5ReadFail = ops({ readHardwareMd5: vi.fn(async () => { throw new Error('serial timeout'); }) });
    await expect(runStageOnlyTransaction(md5ReadFail.mock, md5ReadFail.input)).rejects.toThrow(/VERIFICATION MISMATCH: hardware MD5 read failed/);
    expect(md5ReadFail.mock.readbackSha256).not.toHaveBeenCalled();

    const shaReadFail = ops({ readbackSha256: vi.fn(async () => { throw new Error('serial disconnected'); }) });
    await expect(runStageOnlyTransaction(shaReadFail.mock, { ...shaReadFail.input, verificationMode: 'thorough' })).rejects.toThrow(/VERIFICATION MISMATCH: SHA-256 readback failed/);
    expect(shaReadFail.mock.auditUnchanged).toHaveBeenCalledOnce();

    const protectedReadFail = ops({ auditUnchanged: vi.fn(async () => [{ name: 'otadata', offset: 0x13000, length: 8192, algorithm: 'MD5' as const,
      expectedDigest: md5(new Uint8Array(8192)), actualDigest: null, status: 'UNVERIFIED' as const }]) });
    await expect(runStageOnlyTransaction(protectedReadFail.mock, protectedReadFail.input)).rejects.toThrow(/PROTECTED REGION UNVERIFIED/);

    const metadataReadFail = ops({ readOtadata: vi.fn(async () => { throw new Error('read failed'); }) });
    const metadataError = await runStageOnlyTransaction(metadataReadFail.mock, metadataReadFail.input).catch((error) => error);
    expect(metadataError).toBeInstanceOf(StageOnlyVerificationFailure);
    expect(metadataError.message).toMatch(/VERIFICATION MISMATCH: OTA metadata readback failed/);
    expect(metadataError.integrityAudit).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'otadata', status: 'UNVERIFIED' })]));
    expect(metadataReadFail.mock.resetNormal).not.toHaveBeenCalled();

    const resetFail = ops({ resetNormal: vi.fn(async () => { throw new Error('reset unavailable'); }) });
    await expect(runStageOnlyTransaction(resetFail.mock, resetFail.input)).rejects.toThrow(/VERIFICATION MISMATCH: normal-boot reset could not be confirmed/);
  });

  it('reports active-image/protected change and unexpected OTA metadata without activation', async () => {
    const protectedFail = ops({ auditUnchanged: vi.fn(async () => [{ name: 'preserved_ota', offset: 0x820000, length: 0x400000,
      algorithm: 'MD5' as const, expectedDigest: 'a'.repeat(32), actualDigest: 'b'.repeat(32), status: 'CHANGED' as const }]) });
    await expect(runStageOnlyTransaction(protectedFail.mock, protectedFail.input)).rejects.toThrow(/PROTECTED REGION CHANGED/);
    expect(protectedFail.mock.readOtadata).not.toHaveBeenCalled();
    const otaChanged = ops({ readOtadata: vi.fn(async () => new Uint8Array(8192).fill(0xbb)) });
    await expect(runStageOnlyTransaction(otaChanged.mock, otaChanged.input)).rejects.toThrow(/OTA metadata changed/);
    expect(otaChanged.mock.resetNormal).not.toHaveBeenCalled();
  });
});

describe('sensitive full partition backups', () => {
  it('writes restrictive files, records SHA-256 provenance and independently verifies without overwriting', async () => {
    const dir = await tempDir(); const outputPath = join(dir, 'factory.bin');
    const result = await createPartitionBackup({ outputPath, label: 'factory', offset: 0x20000, length: bytes.length,
      chip: { model: 'ESP32-S3', revision: 'v0.2' }, readChunks: oneChunk(bytes), hashLivePartition: async () => sha(bytes) });
    expect(result).toMatchObject({ format: 'wg1200-partition-backup-v1', sensitive: true, independentReadbackVerified: true,
      partition: { label: 'factory', offset: 0x20000, length: bytes.length }, sha256: sha(bytes), bytes: bytes.length });
    expect((await stat(outputPath)).mode & 0o777).toBe(0o600);
    expect((await stat(`${outputPath}.manifest.json`)).mode & 0o777).toBe(0o600);
    await expect(createPartitionBackup({ outputPath, label: 'factory', offset: 0x20000, length: bytes.length,
      chip: { model: 'ESP32-S3', revision: 'v0.2' }, readChunks: oneChunk(bytes), hashLivePartition: async () => sha(bytes) })).rejects.toThrow(/refusing to overwrite/);
  });

  it('cleans partial files on cancellation or independent readback mismatch', async () => {
    const dir = await tempDir(); const outputPath = join(dir, 'nvs.bin');
    const controller = new AbortController();
    async function* cancelled() { yield bytes.subarray(0, 2); controller.abort(); yield bytes.subarray(2); }
    await expect(createPartitionBackup({ outputPath, label: 'nvs', offset: 0xf000, length: bytes.length,
      chip: { model: 'ESP32-S3', revision: null }, readChunks: cancelled(), hashLivePartition: async () => sha(bytes), signal: controller.signal }))
      .rejects.toThrow(/cancelled/);
    expect(await readdir(dir)).toEqual([]);
    await expect(createPartitionBackup({ outputPath, label: 'nvs', offset: 0xf000, length: bytes.length,
      chip: { model: 'ESP32-S3', revision: null }, readChunks: oneChunk(bytes), hashLivePartition: async () => 'f'.repeat(64) }))
      .rejects.toThrow(/independent second flash-read/);
    expect(await readdir(dir)).toEqual([]);
  });
});

describe('inactive OTA backup artifacts', () => {
  it('streams a complete partition, performs an independent live hash, and finalizes file and manifest without overwrite', async () => {
    const dir = await tempDir();
    const output = join(dir, 'ota_0.bin');
    async function* chunks() { yield bytes.subarray(0, 3); yield bytes.subarray(3); }
    const manifest = await createInactiveBackup({ outputPath: output, label: 'ota_0', offset: 0x420000, length: bytes.length,
      chip: { model: 'ESP32-S3', revision: '0.2' }, readChunks: chunks(), hashLivePartition: async () => sha(bytes),
      inspect: async () => ({ descriptor: null, signature: { status: 'not-verified' as const, imageLength: null, explanation: 'No signed image boundary.' } }) });
    expect(manifest).toMatchObject({ partition: { label: 'ota_0', offset: 0x420000, length: 8 }, bytes: 8, sha256: sha(bytes), independentReadbackVerified: true, signatureVerification: { status: 'not-verified' } });
    expect(new Uint8Array(await readFile(output))).toEqual(bytes);
    const manifestPath = `${output}.manifest.json`;
    await expect(validateInactiveBackup(manifestPath, { label: 'ota_0', offset: 0x420000, length: 8 })).resolves.toMatchObject({ manifest: { sha256: sha(bytes) }, backupPath: output, backupMd5: md5(bytes) });
    await expect(createInactiveBackup({ outputPath: output, label: 'ota_0', offset: 0x420000, length: 8,
      chip: { model: 'ESP32-S3', revision: null }, readChunks: chunks(), hashLivePartition: async () => sha(bytes),
      inspect: async () => ({ descriptor: null, signature: { status: 'not-verified' as const, imageLength: null, explanation: 'n/a' } }) })).rejects.toThrow(/refusing to overwrite/);
  });

  it('does not finalize on short backup, live hash mismatch, corrupt bytes, wrong layout, or missing manifest', async () => {
    const dir = await tempDir();
    const mk = async (name: string, length: number, liveHash: string, parts: Uint8Array[]) => {
      async function* chunks() { for (const part of parts) yield part; }
      return createInactiveBackup({ outputPath: join(dir, name), label: 'ota_0', offset: 0x420000, length,
        chip: { model: 'ESP32-S3', revision: null }, readChunks: chunks(), hashLivePartition: async () => liveHash,
        inspect: async () => ({ descriptor: null, signature: { status: 'not-verified' as const, imageLength: null, explanation: 'n/a' } }) });
    };
    await expect(mk('short.bin', 9, sha(bytes), [bytes])).rejects.toThrow(/does not match partition length/);
    await expect(mk('mismatch.bin', 8, '0'.repeat(64), [bytes])).rejects.toThrow(/independent second flash-read/);
    await expect(validateInactiveBackup(join(dir, 'missing.json'), { label: 'ota_0', offset: 0x420000, length: 8 })).rejects.toThrow(/manifest is unreadable/);
    await expect(mk('valid.bin', 8, sha(bytes), [bytes])).resolves.toBeDefined();
    const manifestPath = join(dir, 'valid.bin.manifest.json');
    await expect(validateInactiveBackup(manifestPath, { label: 'ota_1', offset: 0x820000, length: 8 })).rejects.toThrow(/exact target partition/);
    await writeFile(join(dir, 'valid.bin'), 'corrupt');
    await expect(validateInactiveBackup(manifestPath, { label: 'ota_0', offset: 0x420000, length: 8 })).rejects.toThrow(/length or SHA-256/);
  });

  it('removes staged artifacts after a simulated flash read failure or unrecognized-image inspection failure', async () => {
    const dir = await tempDir();
    const output = join(dir, 'failed.bin');
    async function* brokenChunks() { yield bytes.subarray(0, 4); throw new Error('simulated serial disconnect'); }
    await expect(createInactiveBackup({ outputPath: output, label: 'ota_0', offset: 0x420000, length: 8,
      chip: { model: 'ESP32-S3', revision: null }, readChunks: brokenChunks(), hashLivePartition: async () => sha(bytes),
      inspect: async () => ({ descriptor: null, signature: { status: 'not-verified' as const, imageLength: null, explanation: 'n/a' } }) })).rejects.toThrow(/simulated serial disconnect/);
    await expect(readFile(output)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(`${output}.manifest.json`)).rejects.toMatchObject({ code: 'ENOENT' });

    async function* chunks() { yield bytes; }
    await expect(createInactiveBackup({ outputPath: output, label: 'ota_0', offset: 0x420000, length: 8,
      chip: { model: 'ESP32-S3', revision: null }, readChunks: chunks(), hashLivePartition: async () => sha(bytes),
      inspect: async () => { throw new Error('simulated unsupported image'); } })).rejects.toThrow(/simulated unsupported image/);
    await expect(readFile(output)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(`${output}.manifest.json`)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('removes temporary backup files when cancellation arrives during streaming', async () => {
    const dir = await tempDir();
    const output = join(dir, 'cancelled.bin');
    const controller = new AbortController();
    async function* chunks() { yield bytes.subarray(0, 4); controller.abort(); yield bytes.subarray(4); }
    await expect(createInactiveBackup({ outputPath: output, label: 'ota_0', offset: 0x420000, length: 8,
      chip: { model: 'ESP32-S3', revision: null }, readChunks: chunks(), signal: controller.signal,
      hashLivePartition: async () => sha(bytes), inspect: async () => ({ descriptor: null,
        signature: { status: 'not-verified' as const, imageLength: null, explanation: 'n/a' } }) })).rejects.toThrow(/cancelled/);
    expect(await readdir(dir)).toEqual([]);
  });

  it('does not write a verified manifest when cancelled during independent readback', async () => {
    const dir = await tempDir();
    const output = join(dir, 'cancelled-readback.bin');
    const controller = new AbortController();
    async function* chunks() { yield bytes; }
    await expect(createInactiveBackup({ outputPath: output, label: 'ota_0', offset: 0x420000, length: 8,
      chip: { model: 'ESP32-S3', revision: null }, readChunks: chunks(), signal: controller.signal,
      hashLivePartition: async () => { controller.abort(); return sha(bytes); },
      inspect: async () => ({ descriptor: null, signature: { status: 'not-verified' as const, imageLength: null, explanation: 'n/a' } }) })).rejects.toThrow(/cancelled/);
    expect(await readdir(dir)).toEqual([]);
  });
});
