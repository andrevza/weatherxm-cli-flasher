import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { activationPartitionMatchesBaseline, createActivationEvidence, inspectActivationEvidence } from '../src/otaDevice.js';
import { otaDeviceBinding } from '../src/otaManagement.js';
import { WG1200_CONSTANTS } from '../src/upstream/flasher/constants.js';
import { calculateOtaSeqCrc32, ESP_OTA_IMG_VALID } from '../src/upstream/flasher/otadata.js';
import { createHash as createHashHex } from 'node:crypto';
import { parseAppDescriptor } from '../src/upstream/flasher/appDescriptor.js';
import type { FirmwareManifest } from '../src/upstream/flasher/manifest.js';
import { createSignedWeatherXmImage } from './fixtures/secureFirmware.js';

function md5(bytes: Uint8Array) { return createHash('md5').update(bytes).digest('hex'); }
function sha256(bytes: Uint8Array) { return createHashHex('sha256').update(bytes).digest('hex'); }

function makeMetadata(selected: 'ota_0' | 'ota_1', validCrc = true) {
  const bytes = new Uint8Array(8192).fill(0xff); const view = new DataView(bytes.buffer);
  const sequences = selected === 'ota_1' ? [6, 5] : [5, 4];
  sequences.forEach((sequence, index) => {
    const at = index * 4096;
    view.setUint32(at, sequence, true); view.setUint32(at + 24, ESP_OTA_IMG_VALID, true);
    view.setUint32(at + 28, index === 0 && !validCrc ? 0 : calculateOtaSeqCrc32(sequence), true);
  });
  return bytes;
}

function testManifest(target: Uint8Array, recovery: Uint8Array): FirmwareManifest {
  const entry = (name: string, version: string, file: string, image: Uint8Array) => ({ name, version, label: name,
    category: 'weatherxm', file, bytes: image.byteLength, sha256: sha256(image), secure_boot_v2: true });
  const images = [target, recovery].map((image) => ({ image, version: parseAppDescriptor(image.subarray(0, 4096))!.version.replace(/-g[0-9a-f]{7,}$/i, '') }));
  const stable = images.find((candidate) => candidate.version === '0.8.34')!;
  const experimental = images.find((candidate) => candidate.version === '0.9.4')!;
  return { schema: 1, hardware: WG1200_CONSTANTS.HARDWARE, chip: WG1200_CONSTANTS.CHIP,
    flash_bytes: WG1200_CONSTANTS.FLASH_SIZE_BYTES, app_partition_bytes: WG1200_CONSTANTS.MAX_APP_SIZE_BYTES,
    firmwares: { weatherxm: entry('WeatherXM', '0.8.34', '0.8.34.bin', stable.image),
      weatherxm_0_9_4_exp: entry('WeatherXM Experimental', '0.9.4', '0.9.4.bin', experimental.image) } };
}

function trustedState(targetDigest: string, recoveryDigest: string, securityVersion = 0) {
  return { chip: { model: 'ESP32-S3', revision: '0.2', status: 'verified' as const },
    secureBootV2: { state: 'enabled' as const, status: 'verified' as const },
    keyBlocks: [targetDigest, recoveryDigest].map((publicKeyHash, index) => ({ block: index + 4, purposeCode: index + 9,
      purpose: `SECURE_BOOT_DIGEST${index}`, readProtected: false, publicKeyHash, digestStatus: 'verified' as const, readDiagnostic: null })),
    revocation: [{ digestSlot: 0, revoked: false, status: 'verified' as const }, { digestSlot: 1, revoked: false, status: 'verified' as const }],
    secureVersion: { value: securityVersion, status: 'verified' as const },
    antiRollbackEnforcement: { state: 'unknown' as const, status: 'unknown' as const, explanation: 'not established' },
    downloadMode: { disableAllDownload: false, disableUsbSerialJtagDownload: false, disableUsbOtgDownload: false, securityDownloadEnabled: false, status: 'verified' as const },
    flashEncryption: { cryptCount: 0, enabled: false, disableManualEncryption: false, status: 'verified' as const }, evidence: 'verified' as const };
}

async function activationFixture(input: { targetSlot: 'ota_0' | 'ota_1'; targetImage: Uint8Array; recoveryImage: Uint8Array;
  targetSignerDigest: string; recoverySignerDigest: string;
  selectedByMetadata: 'ota_0' | 'ota_1'; mode?: 'fast' | 'thorough'; badCrc?: boolean; wrongTargetDigest?: boolean;
  wrongRecoveryDigest?: boolean; securityVersion?: number; trustOnlyRecovery?: boolean }) {
  const directory = await mkdtemp(join(tmpdir(), 'wg-ota-activation-'));
  const targetImage = input.targetImage; const recoveryImage = input.recoveryImage;
  const manifest = testManifest(targetImage, recoveryImage);
  const stableImage = [targetImage, recoveryImage].find((image) => parseAppDescriptor(image.subarray(0, 4096))!.version.startsWith('0.8.34'))!;
  const experimentalImage = [targetImage, recoveryImage].find((image) => parseAppDescriptor(image.subarray(0, 4096))!.version.startsWith('0.9.4'))!;
  const manifestUrl = 'https://flash.weatherxm.com/firmware/manifest.json';
  const fetcher = (async (request: string | URL | Request) => {
    const url = String(request);
    if (url.endsWith('/manifest.json')) return new Response(JSON.stringify(manifest), { status: 200 });
    const image = url.endsWith('/0.9.4.bin') ? experimentalImage : stableImage;
    return new Response(Buffer.from(image), { status: 200, headers: { 'content-length': String(image.byteLength) } });
  }) as typeof fetch;
  const raw = makeMetadata(input.selectedByMetadata, !input.badCrc);
  const binding = otaDeviceBinding('aa:bb:cc:dd:ee:ff', 'b'.repeat(64));
  const metadataPath = join(directory, 'otadata.bin');
  await writeFile(metadataPath, raw);
  await writeFile(`${metadataPath}.manifest.json`, JSON.stringify({ format: 'wg1200-ota-metadata-backup-v1', createdAt: '2000-01-01T00:00:00.000Z',
    partition: { label: 'otadata', offset: WG1200_CONSTANTS.OTADATA.offset, length: WG1200_CONSTANTS.OTADATA.size },
    backupFile: 'otadata.bin', bytes: raw.byteLength, sha256: sha256(raw), deviceBinding: binding, independentReadbackVerified: true,
    tool: { version: '0.1.1', gitCommit: null, sourceSha256: null } }));
  const targetPart = input.targetSlot === 'ota_0' ? WG1200_CONSTANTS.APP_OTA_0 : WG1200_CONSTANTS.APP_OTA_1;
  const recoverySlot = input.targetSlot === 'ota_0' ? 'ota_1' : 'ota_0';
  const recoveryPart = recoverySlot === 'ota_0' ? WG1200_CONSTANTS.APP_OTA_0 : WG1200_CONSTANTS.APP_OTA_1;
  const targetPhysical = new Uint8Array(targetPart.size).fill(0xff); targetPhysical.set(input.wrongTargetDigest ? recoveryImage : targetImage);
  const recoveryPhysical = new Uint8Array(recoveryPart.size).fill(0xff); recoveryPhysical.set(recoveryImage);
  const reads: Array<{ offset: number; size: number }> = [];
  const actualRecovery = input.wrongRecoveryDigest ? Uint8Array.from(recoveryImage, (byte, index) => index === 6000 ? byte ^ 1 : byte) : recoveryImage;
  const transport = {
    async *readRegionChunks(offset: number, size: number) {
      reads.push({ offset, size });
      let source: Uint8Array;
      let sourceOffset: number;
      if (offset === WG1200_CONSTANTS.OTADATA.offset) { source = raw; sourceOffset = offset; }
      else if (offset >= targetPart.offset && offset < targetPart.offset + targetPart.size) { source = targetPhysical; sourceOffset = targetPart.offset; }
      else { source = recoveryPhysical; sourceOffset = recoveryPart.offset; }
      yield source.subarray(offset - sourceOffset, offset - sourceOffset + size);
    },
    async readSecureBootConfiguration() {
      return trustedState(input.trustOnlyRecovery ? input.recoverySignerDigest : input.targetSignerDigest, input.recoverySignerDigest, input.securityVersion ?? 0);
    },
    async md5FlashRegion(offset: number) { return offset === targetPart.offset ? md5(input.wrongTargetDigest ? recoveryImage : targetImage) : md5(actualRecovery); },
  };
  const evidence = createActivationEvidence(input.targetImage, sha256(input.targetImage), input.targetImage.byteLength, input.mode ?? 'fast');
  try {
    const result = await inspectActivationEvidence(transport, { macAddress: 'aa:bb:cc:dd:ee:ff', secureCert: { sha256: 'b'.repeat(64) } }, {
      portPath: '/dev/null', target: input.targetSlot, metadataBackupManifest: `${metadataPath}.manifest.json`, verificationMode: input.mode ?? 'fast',
      firmwareVersion: evidence.descriptor.version.replace(/-g[0-9a-f]{7,}$/i, ''), manifestUrl, fetcher,
      cacheDirectory: directory, progress: undefined,
    }, evidence);
    return { result, reads };
  } finally { await rm(directory, { recursive: true, force: true }); }
}

describe('OTA activation image baselines', () => {
  it('matches independently authenticated 0.9.4 target and 0.8.34 recovery images', () => {
    const target = createSignedWeatherXmImage('0.9.4-g68681d6', '33'.repeat(32)).data;
    const recovery = createSignedWeatherXmImage('0.8.34-g86b609b', '44'.repeat(32)).data;

    expect(activationPartitionMatchesBaseline(target.subarray(0, 4096), target, md5(target))).toBe(true);
    expect(activationPartitionMatchesBaseline(recovery.subarray(0, 4096), recovery, md5(recovery))).toBe(true);
    expect(activationPartitionMatchesBaseline(target.subarray(0, 4096), recovery, md5(recovery))).toBe(false);
    expect(activationPartitionMatchesBaseline(recovery.subarray(0, 4096), target, md5(target))).toBe(false);
  });

  it('rejects a mismatched on-chip digest, changed header, or invalid signed baseline', () => {
    const baseline = createSignedWeatherXmImage('0.9.4-g68681d6').data;
    const alteredHeader = Uint8Array.from(baseline.subarray(0, 4096)); alteredHeader[128] ^= 1;
    const invalidSignature = Uint8Array.from(baseline); invalidSignature[invalidSignature.length - 4096 + 900] ^= 1;

    expect(activationPartitionMatchesBaseline(baseline.subarray(0, 4096), baseline, '00'.repeat(16))).toBe(false);
    expect(activationPartitionMatchesBaseline(alteredHeader, baseline, md5(baseline))).toBe(false);
    expect(activationPartitionMatchesBaseline(baseline.subarray(0, 4096), invalidSignature, md5(invalidSignature))).toBe(false);
  });

  it('preflights activation from 0.8.34 to 0.9.4 with separate target and recovery baselines', async () => {
    const target = createSignedWeatherXmImage('0.9.4-g68681d6', '33'.repeat(32));
    const recovery = createSignedWeatherXmImage('0.8.34-g86b609b', '44'.repeat(32));
    const { result } = await activationFixture({ targetSlot: 'ota_0', targetImage: target.data, recoveryImage: recovery.data,
      targetSignerDigest: target.publicKeyDigest, recoverySignerDigest: recovery.publicKeyDigest, selectedByMetadata: 'ota_1' });
    expect(result.plan.blockers).toEqual([]);
    expect(result.plan).toMatchObject({ target: 'ota_0', selectedByMetadata: 'ota_1', expectedTargetSha256: sha256(target.data) });
    expect(result.recoveryDescriptor.version).toBe('0.8.34-g86b609b');
    expect(result.backupVerified).toBe(true);
  });

  it('preflights return activation from 0.9.4 to 0.8.34 without assuming slot identity', async () => {
    const stable = createSignedWeatherXmImage('0.8.34-g86b609b', '44'.repeat(32));
    const experimental = createSignedWeatherXmImage('0.9.4-g68681d6', '33'.repeat(32));
    const { result } = await activationFixture({ targetSlot: 'ota_1', targetImage: stable.data, recoveryImage: experimental.data,
      targetSignerDigest: stable.publicKeyDigest, recoverySignerDigest: experimental.publicKeyDigest, selectedByMetadata: 'ota_0' });
    expect(result.plan.blockers).toEqual([]);
    expect(result.plan).toMatchObject({ target: 'ota_1', selectedByMetadata: 'ota_0', expectedTargetSha256: sha256(stable.data) });
    expect(result.recoveryDescriptor.version).toBe('0.9.4-g68681d6');
  });

  it('blocks incorrect target/recovery bytes, signer mismatch, security-floor mismatch, and corrupt OTA CRC', async () => {
    const target = createSignedWeatherXmImage('0.9.4-g68681d6', '33'.repeat(32));
    const recovery = createSignedWeatherXmImage('0.8.34-g86b609b', '44'.repeat(32));
    const common = { targetSlot: 'ota_0' as const, targetImage: target.data, recoveryImage: recovery.data,
      targetSignerDigest: target.publicKeyDigest, recoverySignerDigest: recovery.publicKeyDigest, selectedByMetadata: 'ota_1' as const };
    await expect(activationFixture({ ...common, wrongTargetDigest: true })).rejects.toThrow(/header or descriptor differs/);
    await expect(activationFixture({ ...common, wrongRecoveryDigest: true })).rejects.toThrow(/recovery baseline/);
    await expect(activationFixture({ ...common, trustOnlyRecovery: true })).rejects.toThrow(/explicit device Secure Boot result UNTRUSTED/);
    await expect(activationFixture({ ...common, securityVersion: 1 })).rejects.toThrow(/below the readable device eFuse floor/);
    await expect(activationFixture({ ...common, badCrc: true })).rejects.toThrow(/corrupt sequence CRC/);
  });

  it('uses header and on-chip MD5 in Fast mode, and independently reads both full images in Thorough mode', async () => {
    const target = createSignedWeatherXmImage('0.9.4-g68681d6', '33'.repeat(32));
    const recovery = createSignedWeatherXmImage('0.8.34-g86b609b', '44'.repeat(32));
    const common = { targetSlot: 'ota_0' as const, targetImage: target.data, recoveryImage: recovery.data,
      targetSignerDigest: target.publicKeyDigest, recoverySignerDigest: recovery.publicKeyDigest, selectedByMetadata: 'ota_1' as const };
    const fast = await activationFixture({ ...common, mode: 'fast' });
    expect(fast.reads.filter((read) => read.offset === WG1200_CONSTANTS.APP_OTA_0.offset || read.offset === WG1200_CONSTANTS.APP_OTA_1.offset)
      .map((read) => read.size)).toEqual([4096, 4096]);
    const thorough = await activationFixture({ ...common, mode: 'thorough' });
    expect(thorough.reads.filter((read) => read.offset === WG1200_CONSTANTS.APP_OTA_0.offset || read.offset === WG1200_CONSTANTS.APP_OTA_1.offset)
      .map((read) => read.size)).toEqual([WG1200_CONSTANTS.APP_OTA_0.size, WG1200_CONSTANTS.APP_OTA_1.size]);
  });
});
