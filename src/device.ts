import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { assertCompleteProtectedRegionSnapshots, stageOnlyProtectedRanges, type StageOnlyRegionDigestSnapshot, type Wg1200Inspection, type Wg1200Transport } from './upstream/flasher/transport.js';
import { WG1200_CONSTANTS } from './upstream/flasher/constants.js';
import { EXPECTED_WG1200_PARTITIONS, parsePartitionTableWithMetadata } from './upstream/flasher/partitions.js';
import { NodeSerialPort } from './nodeSerialPort.js';
import { buildTransactionalOtadataSector, determineActiveBootSlot } from './upstream/flasher/otadata.js';
import { md5Hex } from './upstream/flasher/hashing.js';
import { analyzeBootLogs, captureBootLogs } from './upstream/flasher/serialLog.js';
import { parseAppDescriptor } from './upstream/flasher/appDescriptor.js';
import { isValidAppDescriptor } from './upstream/flasher/appDescriptor.js';
import { assertAllowedApplicationWrite } from './upstream/flasher/writeGuard.js';
import { compareFirmware, firmwareInstallPolicy, type FirmwareComparison } from './upstream/flasher/firmwareComparison.js';
import type { FirmwareEntry, VerifiedFirmware } from './upstream/flasher/manifest.js';
import { assertFirmwareSecurityReady, FIRMWARE_SECURITY_BLOCK_REASON, firmwareSecurityReady } from './upstream/flasher/securityPolicy.js';
import { compareSecureBootTrust, verifySecureBootV2Image, type SecureBootDeviceState, type SecureBootImageEvidence } from './upstream/flasher/secureBoot.js';
import { compareImageBytes, createInactiveBackup, createPartitionBackup, validateInactiveBackup, runStageOnlyTransaction, StageOnlyVerificationFailure, type IntegrityAuditEntry, type StageOnlySummary, type InactiveBackupManifest } from './stageOnly.js';
import { getApplicationEraseRange } from './upstream/flasher/writeGuard.js';
import { DEFAULT_MANIFEST_URL } from './catalog.js';
import { getOfficialFirmware, inspectFirmwareImage, type FirmwareProgress } from './firmwareStore.js';
import { formatDuration, type ProgressReporter } from './progress.js';
import { ConfirmationCancelledError, establishProtectedRegionSnapshot, RegionVerificationMismatch, verifyInactiveBackupFreshness, type RegionVerificationRecord, type VerificationMode } from './verification.js';

export const STAGE_ONLY_WXM_0834_SHA256 = 'bb5af75dfe1b5df7d973110d834c8b7c26af983acc0ff2728900b3ca88dc19eb';

export interface DeviceOptions { portPath: string; baudRate?: number; traceSerial?: boolean; verbose?: boolean; redact?: boolean; progress?: ProgressReporter; offline?: boolean; cacheDirectory?: string; signal?: AbortSignal; }

export class StageOnlyOperationError extends Error {
  constructor(message: string, public kind: 'operator_cancelled' | 'operator_declined' | 'preflight_blocked' | 'transport_error' | 'firmware_verification_failed' | 'physical_write_failed' | 'post_write_verification_failed' | 'device_reset_failed',
    readonly writeInitiated: boolean, public normalBootResetSucceeded: boolean | null = null, public serialPortReleased: boolean | null = null,
    readonly targetVerification?: StageOnlyVerificationFailure['targetVerification'], readonly integrityAudit?: IntegrityAuditEntry[]) { super(message); this.name = 'StageOnlyOperationError'; }
}
export function stageOnlyConfirmationPhrase(summary: Pick<StageOnlySummary, 'targetSlot' | 'firmwareVersion' | 'firmwareSha256'>): string {
  return `STAGE ${summary.targetSlot} WeatherXM ${summary.firmwareVersion} ${summary.firmwareSha256}`;
}
export async function cleanupStageOnlyConnection(operations: { hardReset(): Promise<boolean>; disconnect(releaseReset: boolean): Promise<{ serialPortReleased: boolean }> }, alreadyReset = false): Promise<{ normalBootResetSucceeded: boolean | null; serialPortReleased: boolean }> {
  const normalBootResetSucceeded = alreadyReset ? null : await operations.hardReset();
  const { serialPortReleased } = await operations.disconnect(false);
  return { normalBootResetSucceeded, serialPortReleased };
}
function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) { const error = new Error('Operation cancelled with Ctrl+C'); error.name = 'AbortError'; throw error; }
}

function diagnostic(progress: ProgressReporter | undefined, message: string): void {
  if (progress) progress.log(message);
  else process.stderr.write(`${message.replaceAll('\r', '')}\n`);
}
async function disconnectAndReport(transport: { disconnect(releaseReset?: boolean): Promise<{ normalBootResetSucceeded: boolean | null; serialPortReleased: boolean }> }, progress?: ProgressReporter, releaseReset = true): Promise<void> {
  const result = await transport.disconnect(releaseReset);
  if (result.normalBootResetSucceeded === false) progress?.log('WARNING: normal-boot reset request failed; power-cycle the gateway before further use.');
  else if (result.normalBootResetSucceeded === true) progress?.finish('complete', 'normal boot reset signal sent');
  if (!result.serialPortReleased) progress?.log('WARNING: serial port release failed.');
}

function transportLogger(options: DeviceOptions) {
  const verbose = Boolean(options.verbose || options.traceSerial);
  return {
    log: (message: string) => { if (verbose) diagnostic(options.progress, `[wg1200] ${message}`); },
    error: (message: string) => diagnostic(options.progress, `[wg1200] ERROR ${message}`),
    debug: (message: string) => { if (verbose) diagnostic(options.progress, message); },
    progress: (stage: string, state: 'start' | 'complete' | 'failed' | 'bytes', detail?: string, completed?: number, total?: number) => {
      if (state === 'start') options.progress?.stage(stage, total, detail);
      else if (state === 'bytes') options.progress?.bytes(completed ?? 0, total);
      else options.progress?.finish(state, detail);
    },
  };
}
function serialLifecycle(options: DeviceOptions) {
  return (stage: string, state: 'start' | 'complete' | 'failed', detail?: string) => {
    if (state === 'start') options.progress?.log(`${stage}...`);
    else options.progress?.log(`${stage} ${state === 'complete' ? 'DONE' : 'FAILED'}${detail ? ` — ${detail}` : ''}`);
  };
}
export interface FlashConfirmation {
  deviceName: string; firmwareKey: string; firmwareLabel: string; activeSlot: string; targetSlot: string;
  targetOffset: number; bytes: number; sha256: string; recovery: boolean;
  comparison: FirmwareComparison;
}
export interface SelectedFirmware { entry: FirmwareEntry; verified: VerifiedFirmware; descriptor: NonNullable<ReturnType<typeof parseAppDescriptor>>; }
export interface FirmwareSecurityCheckResult {
  result: 'TRUSTED' | 'UNTRUSTED' | 'REVOKED' | 'INCOMPATIBLE' | 'UNKNOWN';
  firmware: { key: string; version: string; manifestSha256: string; descriptorSecureVersion: number };
  image: SecureBootImageEvidence;
  device: SecureBootDeviceState;
  trust: ReturnType<typeof compareSecureBootTrust>;
  applicationBootAndRollbackEstablished: false;
  installation: { readiness: 'BLOCKED'; reason: string };
  explanation: string;
}

export function assertInstallSecurityEvidence(image: SecureBootImageEvidence, device: SecureBootDeviceState): void {
  if (!image.imageFormatValid || !image.imageDigestValid || !image.signatureValid) {
    throw new Error('Firmware Secure Boot V2 signature verification failed; application write was not attempted');
  }
  if (device.secureBootV2.state !== 'enabled' || device.secureBootV2.status !== 'verified') {
    throw new Error('Device Secure Boot V2 state is not verified enabled; application write was not attempted');
  }
  const trust = compareSecureBootTrust(image, device);
  if (trust.result !== 'TRUSTED') throw new Error(`Firmware signer trust is ${trust.result}; application write was not attempted`);
  if (device.flashEncryption.status !== 'verified' || device.flashEncryption.enabled !== false) {
    throw new Error('Flash encryption is enabled or unknown; this writer cannot establish compatible encrypted-flash handling');
  }
  if (device.downloadMode.status !== 'verified' || device.downloadMode.disableAllDownload !== false || device.downloadMode.securityDownloadEnabled !== false) {
    throw new Error('ROM flash-writing availability is restricted or unknown; application write was not attempted');
  }
  if (device.antiRollbackEnforcement.state !== 'disabled') {
    throw new Error('Installed bootloader anti-rollback configuration is not established; application write was not attempted');
  }
}

export function assertStageOnlySecurityEvidence(image: SecureBootImageEvidence, device: SecureBootDeviceState): void {
  if (!device.chip.model.toLowerCase().includes('esp32-s3') || device.chip.status !== 'verified') throw new Error('STAGING BLOCKED — PREFLIGHT FAILED: unsupported or unverified chip');
  if (image.chipId !== 9) throw new Error('STAGING BLOCKED — PREFLIGHT FAILED: candidate is not an ESP32-S3 image');
  if (!image.imageFormatValid || !image.imageDigestValid || !image.signatureValid) throw new Error('STAGING BLOCKED — PREFLIGHT FAILED: candidate Secure Boot V2 signature is invalid');
  if (device.secureBootV2.state !== 'enabled' || device.secureBootV2.status !== 'verified') throw new Error('STAGING BLOCKED — PREFLIGHT FAILED: device Secure Boot V2 state is not verified enabled');
  const trust = compareSecureBootTrust(image, device);
  if (trust.result !== 'TRUSTED' || trust.securityVersionStatus !== 'meets-floor') throw new Error(`STAGING BLOCKED — PREFLIGHT FAILED: candidate signer/security-version check is ${trust.result}/${trust.securityVersionStatus}`);
  const digest0 = device.keyBlocks.find((block) => block.purposeCode === 9);
  if (!digest0 || digest0.digestStatus !== 'verified' || !digest0.publicKeyHash || device.revocation[0]?.revoked !== false ||
      !image.blocks.some((block) => block.blockValid && block.publicKeyHash?.toLowerCase() === digest0.publicKeyHash!.toLowerCase())) {
    throw new Error('STAGING BLOCKED — PREFLIGHT FAILED: candidate signer does not match active, non-revoked Secure Boot digest slot 0');
  }
  if (device.flashEncryption.status !== 'verified' || device.flashEncryption.enabled !== false ||
      device.flashEncryption.cryptCount !== 0 || device.flashEncryption.disableManualEncryption !== false) throw new Error('STAGING BLOCKED — PREFLIGHT FAILED: flash encryption is enabled or unknown');
  if (device.downloadMode.status !== 'verified' || device.downloadMode.disableAllDownload !== false ||
      device.downloadMode.disableUsbSerialJtagDownload !== false || device.downloadMode.disableUsbOtgDownload !== false ||
      device.downloadMode.securityDownloadEnabled !== false) throw new Error('STAGING BLOCKED — PREFLIGHT FAILED: ROM serial flash writing is restricted or unknown');
}

async function createOtaBackupWithTransport(transport: Wg1200Transport, outputPath: string, slot: 'ota_0' | 'ota_1',
  chip: { model: string; revision: string | null }, progress?: ProgressReporter, signal?: AbortSignal): Promise<InactiveBackupManifest> {
  const partition = slot === 'ota_0' ? WG1200_CONSTANTS.APP_OTA_0 : WG1200_CONSTANTS.APP_OTA_1;
  progress?.stage(`Reading and saving ${slot} firmware backup`, partition.size);
  const manifest = await createInactiveBackup({ outputPath, label: slot, offset: partition.offset, length: partition.size, chip,
    readChunks: transport.readRegionChunks(partition.offset, partition.size, (done, total) => progress?.bytes(done, total), signal),
    signal,
    progress,
    hashLivePartition: () => {
      progress?.stage(`Independently verifying ${slot}`, partition.size);
      return transport.hashRegionSha256(partition.offset, partition.size, (done, total) => progress?.bytes(done, total));
    },
  });
  progress?.finish('complete', 'backup and independent physical readback verified');
  return manifest;
}

/** Stream a full inactive OTA partition backup to disk; never reads credential partitions. */
export async function backupInactiveOta(options: DeviceOptions & { outputPath: string; selection?: 'active' | 'inactive' }): Promise<{ manifest: InactiveBackupManifest; manifestPath: string }> {
  const trace = options.traceSerial ? (message: string) => diagnostic(options.progress, `[serial] ${message}`) : undefined;
  const port = new NodeSerialPort(options.portPath, trace, undefined, false, serialLifecycle(options), Boolean(options.verbose || options.traceSerial));
  const { Wg1200Transport } = await import('./upstream/flasher/transport.js');
  const transport = new Wg1200Transport(transportLogger(options), Boolean(options.verbose || options.traceSerial));
  try {
    options.progress?.stage('Connecting to ROM and initializing flash reader');
    const inspection = await transport.connect(port, options.baudRate ?? WG1200_CONSTANTS.BAUDRATE_FLASH);
    options.progress?.finish('complete', 'ROM stub ready');
    options.progress?.stage('Discovering partition layout and OTA selection');
    assertSafeInspection(inspection, await exactLayoutErrors(transport));
    if (inspection.otadata.isAmbiguous || !['ota_0', 'ota_1'].includes(inspection.otadata.activeSlot)) throw new Error('BACKUP FAILED: OTA selection is ambiguous; inactive partition cannot be established');
    const activeSlot = inspection.otadata.activeSlot as 'ota_0' | 'ota_1';
    const inactiveSlot = inspection.otadata.targetSlot as 'ota_0' | 'ota_1';
    const targetSlot = options.selection === 'active' ? activeSlot : inactiveSlot;
    if (targetSlot === activeSlot && options.selection !== 'active') throw new Error('BACKUP FAILED: selected partition is active; refusing to create an inactive-slot backup');
    const partition = targetSlot === 'ota_0' ? WG1200_CONSTANTS.APP_OTA_0 : WG1200_CONSTANTS.APP_OTA_1;
    if ((options.selection !== 'active' && inspection.otadata.targetOffset !== partition.offset) || partition.size !== WG1200_CONSTANTS.MAX_APP_SIZE_BYTES) throw new Error('BACKUP FAILED: validated target does not match an exact WG1200 OTA partition');
    options.progress?.finish('complete');
    options.progress?.stage('Reading chip model and revision');
    const security = await transport.readSecureBootConfiguration();
    options.progress?.finish('complete');
    const manifest = await createOtaBackupWithTransport(transport, options.outputPath, targetSlot,
      { model: security.chip.model, revision: security.chip.revision }, options.progress, options.signal);
    return { manifest, manifestPath: `${options.outputPath}.manifest.json` };
  } finally { options.progress?.stage('Returning gateway to normal boot'); await disconnectAndReport(transport, options.progress); }
}

/** Explicit full-partition read-only backup; every supported dump is treated as sensitive. */
export async function backupDiscoveredPartition(options: DeviceOptions & { outputPath: string; label: string }): Promise<{ manifest: Awaited<ReturnType<typeof createPartitionBackup>>; manifestPath: string }> {
  const expected = EXPECTED_WG1200_PARTITIONS[options.label];
  if (!expected) throw new Error(`BACKUP FAILED: partition '${options.label}' is not on the WG1200 allowlist`);
  const port = new NodeSerialPort(options.portPath, options.traceSerial ? (message) => diagnostic(options.progress, `[serial] ${message}`) : undefined, undefined, false, serialLifecycle(options), Boolean(options.verbose || options.traceSerial));
  const { Wg1200Transport } = await import('./upstream/flasher/transport.js');
  const transport = new Wg1200Transport(transportLogger(options), Boolean(options.verbose || options.traceSerial));
  try {
    options.progress?.stage('Connecting to ROM and initializing flash reader');
    const inspection = await transport.connect(port, options.baudRate ?? WG1200_CONSTANTS.BAUDRATE_FLASH);
    options.progress?.finish('complete', 'ROM stub ready');
    assertSafeInspection(inspection, await exactLayoutErrors(transport));
    const found = inspection.partitions[options.label];
    if (!found || found.label !== options.label || found.offset !== expected.offset || found.size !== expected.size ||
        found.type !== expected.type || found.subtype !== expected.subtype) {
      throw new Error(`BACKUP FAILED: selected '${options.label}' is not the exact discovered allowlisted partition`);
    }
    options.progress?.log(`Sensitive device-specific backup: ${options.label}; protect the file and manifest before sharing.`);
    const security = await transport.readSecureBootConfiguration();
    options.progress?.stage(`Reading complete ${options.label} partition`, found.size);
    const manifest = await createPartitionBackup({ outputPath: options.outputPath, label: options.label, offset: found.offset, length: found.size,
      chip: { model: security.chip.model, revision: security.chip.revision },
      readChunks: transport.readRegionChunks(found.offset, found.size, (done, total) => options.progress?.bytes(done, total), options.signal),
      signal: options.signal, progress: options.progress,
      hashLivePartition: () => {
        options.progress?.stage(`Independently verifying ${options.label} with full physical SHA-256`, found.size);
        return transport.hashRegionSha256(found.offset, found.size, (done, total) => options.progress?.bytes(done, total), options.signal);
      } });
    options.progress?.finish('complete', 'backup and independent physical readback verified');
    return { manifest, manifestPath: `${options.outputPath}.manifest.json` };
  } finally { options.progress?.stage('Returning gateway to normal boot'); await disconnectAndReport(transport, options.progress); }
}

/** Stage-only writes the fresh OTA inactive slot and never commits OTA metadata. */
export type StageOnlyBackupDecision =
  | { choice: 'create'; outputPath: string }
  | { choice: 'reuse'; manifestPath: string }
  | { choice: 'decline' };

export async function stageOnlyFirmware(options: DeviceOptions & {
  backupManifestPath?: string;
  firmwareVersion?: string;
  firmwareFile?: string;
  verificationMode?: VerificationMode;
  chooseBackup?: (details: { targetSlot: 'ota_0' | 'ota_1'; targetOffset: number; targetLength: number; existingFirmware: string | null }) => Promise<StageOnlyBackupDecision>;
  confirm: (summary: StageOnlySummary) => Promise<boolean>;
}): Promise<{
  outcome: 'FIRMWARE STAGED AND VERIFIED — NOT ACTIVATED'; targetSlot: 'ota_0' | 'ota_1'; activeSlot: 'ota_0' | 'ota_1';
  firmwareVersion: string; secureBootSignatureVerified: true; signerSlot0Trusted: true;
  firmwareSha256: string; actualSha256: string | null; expectedMd5: string; actualMd5: string; hardwareMd5Verified: true; bytesRead: number;
  targetRange: { start: number; end: number }; eraseRange: { start: number; end: number };
  backupSha256: string; otaMetadataUnchanged: true; activeApplicationUnchanged: true;
  protectedRegionsUnchanged: true; automaticActivation: false; verificationMode: VerificationMode;
  protectedVerificationMode: VerificationMode; protectedRegionChecks: IntegrityAuditEntry[]; backupFreshnessChecks: RegionVerificationRecord[];
}> {
  const verificationMode = options.verificationMode ?? 'fast';
  const backupFreshnessChecks: RegionVerificationRecord[] = [];
  options.progress?.log(`Verification mode: ${verificationMode.toUpperCase()}. Device-side MD5 is a routine equality check, not cryptographic authentication; source SHA-256, Secure Boot signature, signer trust and security checks remain mandatory.${verificationMode === 'thorough' ? ' Thorough adds complete physical target SHA-256 readback.' : ''}`);
  options.progress?.stage(options.firmwareFile ? 'Verifying explicit local firmware image' : 'Retrieving and verifying firmware inventory selection', undefined,
    options.firmwareFile ? options.firmwareFile : 'checking persistent cache and official manifest');
  let selected: SelectedFirmware & { cachePath: string; reused: boolean };
  if (options.firmwareFile) {
    selected = await createLocalStageOnlyFirmware(new Uint8Array(await readFile(options.firmwareFile)), options.firmwareFile);
    options.progress?.finish('complete', 'local image structure, digest and signature verified');
  } else {
    selected = await selectStageOnlyFirmware({ version: options.firmwareVersion, offline: options.offline, cacheDirectory: options.cacheDirectory,
      progress: (event) => options.progress?.event(event) });
    options.progress?.finish('complete', selected.reused ? 'verified local cache reused' : 'downloaded and verified cache entry');
  }
  if (options.signal?.aborted) throw new StageOnlyOperationError('Operation cancelled with Ctrl+C', 'operator_cancelled', false, null, null);
  if (selected.descriptor.firmwareType !== 'weatherxm' || (selected.entry.category && selected.entry.category !== 'weatherxm') ||
      selected.verified.data.byteLength !== selected.entry.bytes || selected.verified.sha256.toLowerCase() !== selected.entry.sha256.toLowerCase()) {
    throw new Error('STAGING BLOCKED — PREFLIGHT FAILED: selected image identity, family, length, or SHA-256 is invalid');
  }
  const image = verifySecureBootV2Image(selected.verified.data);
  image.secureVersion = selected.descriptor.secureVersion;
  const trace = options.traceSerial ? (message: string) => diagnostic(options.progress, `[serial] ${message}`) : undefined;
  const port = new NodeSerialPort(options.portPath, trace, undefined, false, serialLifecycle(options), Boolean(options.verbose || options.traceSerial));
  const { Wg1200Transport } = await import('./upstream/flasher/transport.js');
  const transport = new Wg1200Transport(transportLogger(options), Boolean(options.verbose || options.traceSerial));
  let released = false;
  let writeStarted = false;
  let resetAttempted = false;
  let operationError: StageOnlyOperationError | undefined;
  try {
    throwIfAborted(options.signal);
    options.progress?.stage('Connecting to ROM and initializing flash reader');
    const before = await transport.connect(port, options.baudRate ?? WG1200_CONSTANTS.BAUDRATE_FLASH);
    throwIfAborted(options.signal);
    options.progress?.finish('complete', 'ROM stub ready');
    options.progress?.stage('Preflighting device and partition layout');
    assertSafeInspection(before, await exactLayoutErrors(transport));
    if (before.otadata.isAmbiguous || !['ota_0', 'ota_1'].includes(before.otadata.activeSlot) ||
        !['ota_0', 'ota_1'].includes(before.otadata.targetSlot) || before.otadata.activeSlot === before.otadata.targetSlot) {
      throw new Error('STAGING BLOCKED — PREFLIGHT FAILED: live OTA metadata must unambiguously identify distinct active and inactive OTA partitions');
    }
    const activeSlot = before.otadata.activeSlot as 'ota_0' | 'ota_1';
    const targetSlot = before.otadata.targetSlot as 'ota_0' | 'ota_1';
    const target = targetSlot === 'ota_0' ? WG1200_CONSTANTS.APP_OTA_0 : WG1200_CONSTANTS.APP_OTA_1;
    const foundTarget = before.partitions[targetSlot];
    if (before.otadata.targetOffset !== target.offset || !foundTarget || foundTarget.offset !== target.offset || foundTarget.size !== target.size ||
        foundTarget.type !== EXPECTED_WG1200_PARTITIONS[targetSlot].type || foundTarget.subtype !== EXPECTED_WG1200_PARTITIONS[targetSlot].subtype) {
      throw new Error('STAGING BLOCKED — PREFLIGHT FAILED: inactive OTA partition does not match the exact validated WG1200 layout');
    }
    if (!isValidAppDescriptor(before.currentFirmware) || before.currentFirmware?.firmwareType !== 'weatherxm') {
      throw new Error(`STAGING BLOCKED — PREFLIGHT FAILED: active ${activeSlot} does not contain a valid WeatherXM application descriptor`);
    }
    const security = await transport.readSecureBootConfiguration();
    throwIfAborted(options.signal);
    assertStageOnlySecurityEvidence(image, security);
    let backupManifestPath = options.backupManifestPath;
    if (options.chooseBackup) {
      const choice = await options.chooseBackup({ targetSlot, targetOffset: target.offset, targetLength: target.size,
        existingFirmware: before.inactiveFirmware?.version ?? null });
      throwIfAborted(options.signal);
      if (choice.choice === 'decline') throw new Error('STAGING BLOCKED — BACKUP REQUIRED: current stage-only policy does not permit proceeding without a verified target backup');
      if (choice.choice === 'reuse') backupManifestPath = choice.manifestPath;
      if (choice.choice === 'create') {
        const created = await createOtaBackupWithTransport(transport, choice.outputPath, targetSlot,
          { model: security.chip.model, revision: security.chip.revision }, options.progress, options.signal);
        if (!created.independentReadbackVerified) throw new Error('STAGING BLOCKED — BACKUP INVALID: newly created backup failed independent readback');
        backupManifestPath = `${choice.outputPath}.manifest.json`;
      }
    }
    if (!backupManifestPath) throw new Error('STAGING BLOCKED — BACKUP REQUIRED: create a new backup or provide a verified backup manifest');
    const backup = await validateInactiveBackup(backupManifestPath, { label: targetSlot, offset: target.offset, length: target.size });
    throwIfAborted(options.signal);
    const verifyBackupFreshness = async () => {
      options.progress?.stage(verificationMode === 'fast' ? `Checking ${targetSlot} backup freshness with device-side MD5` : `Checking ${targetSlot} backup freshness with physical SHA-256 read`, target.size);
      try {
        const result = await verifyInactiveBackupFreshness({ mode: verificationMode, address: target.offset, length: target.size,
          expectedMd5: backup.backupMd5, expectedSha256: backup.manifest.sha256,
          deviceMd5: () => transport.md5OtaPartition(targetSlot),
          readSha256: () => transport.hashRegionSha256(target.offset, target.size, (done, total) => options.progress?.bytes(done, total), options.signal),
          signal: options.signal,
          onFallback: (reason) => {
            options.progress?.log(`Fast verification unavailable (${reason}); falling back to a full physical SHA-256 read of ${targetSlot}.`);
            options.progress?.stage(`Fallback: reading complete ${targetSlot} for physical SHA-256`, target.size);
          },
        });
        backupFreshnessChecks.push(result);
        options.progress?.finish('complete', `${result.method}; ${result.algorithm} MATCH @ 0x${result.address.toString(16)} length ${result.length}; ${formatDuration(result.elapsedMs)}`);
        return true;
      } catch (error) {
        if (error instanceof RegionVerificationMismatch) throw new Error(`STAGING BLOCKED — BACKUP INVALID: ${error.message}`);
        throw error;
      }
    };
    await verifyBackupFreshness();
    throwIfAborted(options.signal);

    const otadataBefore = await transport.readOtadataSnapshot();
    if (otadataBefore.byteLength !== WG1200_CONSTANTS.OTADATA.size) throw new Error('STAGING BLOCKED — PREFLIGHT FAILED: incomplete OTA metadata snapshot');
    const metadataState = determineActiveBootSlot(otadataBefore);
    if (metadataState.isAmbiguous || metadataState.activeSlot !== activeSlot || metadataState.targetSlot !== targetSlot || metadataState.targetOffset !== target.offset) {
      throw new Error('STAGING BLOCKED — PREFLIGHT FAILED: raw OTA metadata does not confirm the inspected active/inactive partition pair');
    }
    let md5ProtectedSnapshots: readonly StageOnlyRegionDigestSnapshot[] | undefined;
    let protectedSnapshots: Awaited<ReturnType<Wg1200Transport['snapshotProtectedRegions']>> | undefined;
    let bootloaderHash: string | undefined;
    if (verificationMode === 'thorough') {
      options.progress?.stage('Capturing Thorough-mode device-side MD5 baselines for all unchanged regions');
      md5ProtectedSnapshots = await transport.snapshotProtectedRegionsMd5(activeSlot, (snapshot, elapsedMs) => {
        options.progress?.log(`Protected ${snapshot.name}: MD5 SNAPSHOT @ 0x${snapshot.offset.toString(16)} length ${snapshot.size} (${formatDuration(elapsedMs)})`);
      }, options.signal);
      options.progress?.finish('complete', `${md5ProtectedSnapshots.length} unchanged-region MD5 baselines captured`);
    }
    options.progress?.stage(verificationMode === 'fast' ? 'Capturing protected-region device-side MD5 snapshots' : 'Hashing protected regions with physical SHA-256');
    const protectedCapture = await establishProtectedRegionSnapshot({ mode: verificationMode,
      fastSnapshot: () => transport.snapshotProtectedRegionsMd5(activeSlot, (snapshot, elapsedMs) => {
        options.progress?.log(`Protected ${snapshot.name}: MD5 SNAPSHOT @ 0x${snapshot.offset.toString(16)} length ${snapshot.size} (${formatDuration(elapsedMs)})`);
      }, options.signal),
      thoroughSnapshot: async () => {
        options.progress?.stage(`Hashing protected partitions and active ${activeSlot} with physical SHA-256`);
        const snapshots = await transport.snapshotProtectedRegions(activeSlot, (name, done, total) => {
          options.progress?.event({ stage: `Physical SHA-256 snapshot ${name}`, completed: done, total });
        }, options.signal);
        options.progress?.finish('complete');
        options.progress?.stage('Hashing bootloader with physical SHA-256', WG1200_CONSTANTS.PARTITION_TABLE.offset);
        const hash = await transport.hashRegionSha256(0, WG1200_CONSTANTS.PARTITION_TABLE.offset, (done, total) => options.progress?.bytes(done, total), options.signal);
        throwIfAborted(options.signal);
        options.progress?.finish('complete');
        return { snapshots, bootloaderHash: hash };
      },
      signal: options.signal,
      onFallback: (reason) => options.progress?.log(`Fast protected-region MD5 unavailable (${reason}); falling back to full physical SHA-256 snapshots before confirmation.`),
    });
    const protectedVerificationMode = protectedCapture.mode;
    if (protectedCapture.mode === 'fast') {
      md5ProtectedSnapshots = protectedCapture.snapshot;
      options.progress?.finish('complete', `${md5ProtectedSnapshots.length} exact protected regions captured by device-side MD5`);
    } else {
      protectedSnapshots = protectedCapture.snapshot.snapshots;
      bootloaderHash = protectedCapture.snapshot.bootloaderHash;
    }
    if (!md5ProtectedSnapshots && !protectedSnapshots) throw new Error('STAGING BLOCKED — PREFLIGHT FAILED: protected-region snapshot was not established');
    const eraseRange = getApplicationEraseRange(target.offset, selected.verified.data.byteLength);
    const summary: StageOnlySummary = {
      deviceModel: security.chip.model, deviceName: before.deviceName ?? 'WeatherXM WG1200', activeSlot, activeFirmware: before.currentFirmware?.version ?? null,
      targetSlot, targetOffset: target.offset, targetLength: target.size,
      firmwareVersion: selected.entry.version, firmwareSha256: selected.verified.sha256, imageBytes: selected.verified.data.byteLength,
      backupFile: backup.backupPath, backupSha256: backup.manifest.sha256,
      backupFirmwareVersion: backup.manifest.firmwareVersion,
      backupSignatureStatus: backup.manifest.signatureVerification.status,
      eraseStart: eraseRange.start, eraseEnd: eraseRange.end, flashEncryption: security.flashEncryption.enabled === true,
      verificationMode, protectedVerificationMode,
      metadataWillChange: false, autoActivation: false,
    };
    const confirmed = await options.confirm(summary);
    throwIfAborted(options.signal);
    if (!confirmed) throw new Error('STAGING BLOCKED — OPERATOR DECLINED: confirmation was not accepted; no write was started');
    const transaction = await runStageOnlyTransaction({
      revalidate: async () => {
        options.progress?.stage('Revalidating device immediately before write');
        const fresh = await transport.inspect();
        assertSafeInspection(fresh, await exactLayoutErrors(transport));
        if (fresh.secureCert.sha256 !== before.secureCert.sha256 || fresh.currentFirmware?.appElfSha256 !== before.currentFirmware?.appElfSha256 ||
            fresh.currentFirmware?.firmwareType !== 'weatherxm' || fresh.otadata.activeSlot !== activeSlot ||
            fresh.otadata.targetSlot !== targetSlot || fresh.otadata.targetOffset !== target.offset) return false;
        assertStageOnlySecurityEvidence(image, await transport.readSecureBootConfiguration());
        const currentOtadata = await transport.readOtadataSnapshot();
        if (!Buffer.from(currentOtadata).equals(Buffer.from(otadataBefore))) return false;
        await verifyBackupFreshness();
        if (protectedVerificationMode === 'fast') {
          const result = await transport.verifyProtectedRegionsMd5(md5ProtectedSnapshots!, activeSlot, (snapshot, elapsedMs) => {
            options.progress?.log(`Rechecked protected ${snapshot.name}: MD5 ${formatDuration(elapsedMs)}`);
          }, options.signal);
          options.progress?.finish(result.valid ? 'complete' : 'failed', result.mismatches.join('; '));
          return result.valid;
        }
        if ((await transport.hashRegionSha256(0, WG1200_CONSTANTS.PARTITION_TABLE.offset, undefined, options.signal)) !== bootloaderHash) return false;
        const valid = (await transport.verifyProtectedRegions(protectedSnapshots!, activeSlot, (name, done, total) => {
          options.progress?.event({ stage: `Rechecking ${name}`, completed: done, total });
        }, options.signal)).valid;
        options.progress?.finish('complete');
        return valid;
      },
      writeApplication: async (offset, bytes) => {
        writeStarted = true;
        options.progress?.stage(`Erasing and writing ${targetSlot}`, bytes.byteLength);
        await transport.installStageOnlyApplication(offset, activeSlot, bytes, (done, total) => options.progress?.bytes(done, total));
        options.progress?.finish('complete');
      },
      readHardwareMd5: async (offset, length) => {
        options.progress?.stage(`ESP32 on-chip MD5 @ 0x${offset.toString(16)} length ${length}`);
        const digest = await transport.md5FlashRegion(offset, length);
        options.progress?.finish('complete', digest);
        return digest;
      },
      readbackSha256: async (offset, length) => {
        options.progress?.stage('Reading staged image for SHA-256', length);
        const hash = await transport.hashRegionSha256(offset, length, (done, total) => options.progress?.bytes(done, total));
        options.progress?.finish('complete');
        return hash;
      },
      auditUnchanged: async () => {
        options.progress?.stage(verificationMode === 'fast' ? 'Auditing unchanged regions with ESP32 MD5' : 'Auditing unchanged regions with SHA-256');
        if (protectedVerificationMode === 'fast') {
          const checks = await transport.auditProtectedRegionsMd5(md5ProtectedSnapshots!, activeSlot, (snapshot, elapsedMs) => {
            options.progress?.log(`MD5 ${snapshot.name} @ 0x${snapshot.offset.toString(16)} length ${snapshot.size}: ${formatDuration(elapsedMs)}`);
          }, options.signal);
          options.progress?.finish(checks.every((x) => x.status === 'UNCHANGED') ? 'complete' : 'failed');
          return checks.map((x) => ({ name: x.name, offset: x.offset, length: x.size, algorithm: x.algorithm,
            expectedDigest: x.expectedDigest, actualDigest: x.actualDigest, status: x.status }));
        }
        const md5Checks = md5ProtectedSnapshots ? await transport.auditProtectedRegionsMd5(md5ProtectedSnapshots, activeSlot, (snapshot, elapsedMs) => {
          options.progress?.log(`MD5 ${snapshot.name} @ 0x${snapshot.offset.toString(16)} length ${snapshot.size}: ${formatDuration(elapsedMs)}`);
        }, options.signal) : [];
        const checks: IntegrityAuditEntry[] = md5Checks.map((x) => ({ name: x.name, offset: x.offset, length: x.size, algorithm: x.algorithm,
          expectedDigest: x.expectedDigest, actualDigest: x.actualDigest, status: x.status }));
        for (const snap of protectedSnapshots!) {
          let actualDigest: string | null = null; let status: IntegrityAuditEntry['status'] = 'UNVERIFIED';
          try {
            actualDigest = await transport.hashRegionSha256(snap.offset, snap.size, (done, total) => options.progress?.event({ stage: `SHA-256 ${snap.name}`, completed: done, total }), options.signal);
            status = actualDigest === snap.sha256 ? 'UNCHANGED' : 'CHANGED';
          } catch { /* captured below as UNVERIFIED */ }
          checks.push({ name: snap.name, offset: snap.offset, length: snap.size, algorithm: 'SHA-256', expectedDigest: snap.sha256, actualDigest, status });
        }
        let bootActual: string | null = null; let bootStatus: IntegrityAuditEntry['status'] = 'UNVERIFIED';
        try { bootActual = await transport.hashRegionSha256(0, WG1200_CONSTANTS.PARTITION_TABLE.offset, undefined, options.signal); bootStatus = bootActual === bootloaderHash ? 'UNCHANGED' : 'CHANGED'; } catch { /* UNVERIFIED */ }
        checks.unshift({ name: 'bootloader', offset: 0, length: WG1200_CONSTANTS.PARTITION_TABLE.offset, algorithm: 'SHA-256', expectedDigest: bootloaderHash!, actualDigest: bootActual, status: bootStatus });
        let metadataActual: string | null = null; let metadataStatus: IntegrityAuditEntry['status'] = 'UNVERIFIED';
        try { const current = await transport.readOtadataSnapshot(); metadataActual = createHash('sha256').update(current).digest('hex'); metadataStatus = Buffer.from(current).equals(Buffer.from(otadataBefore)) ? 'UNCHANGED' : 'CHANGED'; } catch { /* UNVERIFIED */ }
        checks.push({ name: 'otadata', offset: WG1200_CONSTANTS.OTADATA.offset, length: WG1200_CONSTANTS.OTADATA.size, algorithm: 'SHA-256',
          expectedDigest: createHash('sha256').update(otadataBefore).digest('hex'), actualDigest: metadataActual, status: metadataStatus });
        options.progress?.finish(checks.every((x) => x.status === 'UNCHANGED') ? 'complete' : 'failed');
        return checks;
      },
      readOtadata: async () => {
        options.progress?.stage('Comparing OTA metadata byte-for-byte', WG1200_CONSTANTS.OTADATA.size);
        const result = await transport.readOtadataSnapshot();
        options.progress?.bytes(result.byteLength, WG1200_CONSTANTS.OTADATA.size);
        options.progress?.finish('complete');
        return result;
      },
      resetNormal: async () => {
        resetAttempted = true;
        options.progress?.stage('Returning gateway to normal boot');
        if (!(await transport.hardReset())) throw new Error('normal-mode reset signal was unavailable');
        released = true;
        options.progress?.finish('complete', 'normal boot reset signal sent');
      },
    }, {
      activeSlot, targetSlot, targetOffset: target.offset, targetLength: target.size,
      firmwareBytes: selected.verified.data, expectedSha256: selected.verified.sha256, verificationMode,
      expectedMd5: md5Hex(selected.verified.data), otadataBefore, confirm: async () => confirmed,
    });
    return { outcome: transaction.outcome, targetSlot, activeSlot, firmwareVersion: selected.entry.version,
      secureBootSignatureVerified: true, signerSlot0Trusted: true,
      firmwareSha256: selected.verified.sha256, actualSha256: transaction.actualSha256,
      expectedMd5: transaction.expectedMd5, actualMd5: transaction.actualMd5, hardwareMd5Verified: transaction.hardwareMd5Verified, bytesRead: transaction.bytesRead,
      targetRange: transaction.range, eraseRange: { start: eraseRange.start, end: eraseRange.end },
      backupSha256: backup.manifest.sha256, otaMetadataUnchanged: true, activeApplicationUnchanged: true,
      protectedRegionsUnchanged: true, automaticActivation: false, verificationMode, protectedVerificationMode,
      protectedRegionChecks: transaction.integrityAudit, backupFreshnessChecks };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const kind = error instanceof Error && (error.name === 'AbortError' || error instanceof ConfirmationCancelledError) ? 'operator_cancelled'
      : message.includes('OPERATOR DECLINED') ? 'operator_declined'
      : /signature|signer|Secure Boot V2|digest slot/i.test(message) ? 'firmware_verification_failed'
      : writeStarted && /VERIFICATION|PROTECTED REGION|normal-boot reset/i.test(message) ? 'post_write_verification_failed'
      : writeStarted ? 'physical_write_failed'
      : /serial connection|serial transport|ROM loader|transport/i.test(message) ? 'transport_error' : 'preflight_blocked';
    const clean = message.replace(/^STAGING (?:BLOCKED|FAILED) — [^:]+:\s*/, '');
    operationError = new StageOnlyOperationError(clean, kind, writeStarted, null, null,
      error instanceof StageOnlyVerificationFailure ? error.targetVerification : undefined,
      error instanceof StageOnlyVerificationFailure ? error.integrityAudit : undefined);
  } finally {
    let cleanup: { normalBootResetSucceeded: boolean | null; serialPortReleased: boolean };
    try {
      if (!resetAttempted) {
        resetAttempted = true;
        options.progress?.stage('Returning gateway to normal boot');
        released = await transport.hardReset();
        if (released) options.progress?.finish('complete', 'normal boot reset signal sent');
        else options.progress?.log('WARNING: normal-boot reset request failed; power-cycle the gateway before further use.');
      }
      cleanup = await cleanupStageOnlyConnection(transport, true);
    } catch (cleanupError) {
      cleanup = { normalBootResetSucceeded: released, serialPortReleased: false };
      options.progress?.log(`WARNING: gateway cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}; power-cycle the gateway before further use.`);
    }
    if (operationError) {
      operationError.normalBootResetSucceeded = released;
      operationError.serialPortReleased = cleanup.serialPortReleased;
      if (!released) operationError.kind = 'device_reset_failed';
    }
    options.progress?.close();
  }
  throw operationError ?? new Error('Stage-only operation ended without a result');
}

/** Thorough read-only comparison for diagnosing a previously staged OTA image; this function has no write calls. */
export async function diagnoseOtaImage(options: DeviceOptions & { targetSlot: 'ota_0' | 'ota_1' }): Promise<{
  outcome: 'READ-ONLY THOROUGH DIAGNOSTICS'; readOnly: true; flashWrites: 0; otaMetadataWrites: 0;
  target: { slot: 'ota_0' | 'ota_1'; offset: number; imageLength: number };
  firmware: { version: string; sha256: string; md5: string };
  deviceMd5: { beforeRead: string; afterRead: string; stable: boolean; matchesExpected: boolean };
  physicalReadback: { sha256: string; matchesExpected: boolean; bytesRead: number };
  byteComparison: ReturnType<typeof compareImageBytes>;
}> {
  options.progress?.stage('Retrieving and verifying official firmware for read-only diagnostics');
  const selected = await loadSelectedFirmware('weatherxm', DEFAULT_MANIFEST_URL, {
    progress: (event) => options.progress?.event(event), offline: options.offline, cacheDirectory: options.cacheDirectory,
  });
  if (selected.entry.version !== '0.8.34' || selected.entry.sha256.toLowerCase() !== STAGE_ONLY_WXM_0834_SHA256 ||
      selected.verified.data.byteLength !== 3674112) throw new Error('DIAGNOSTICS BLOCKED — official WeatherXM 0.8.34 reference image did not match the approved identity');
  const image = selected.verified.data;
  const expectedMd5 = md5Hex(image);
  const expectedSha256 = createHash('sha256').update(image).digest('hex');
  options.progress?.finish('complete', 'official image SHA-256 and Secure Boot signature verified');
  const port = new NodeSerialPort(options.portPath,
    options.traceSerial ? (message) => diagnostic(options.progress, `[serial] ${message}`) : undefined,
    undefined, false, serialLifecycle(options), Boolean(options.verbose || options.traceSerial));
  const { Wg1200Transport } = await import('./upstream/flasher/transport.js');
  const transport = new Wg1200Transport(transportLogger(options), Boolean(options.verbose || options.traceSerial));
  try {
    options.progress?.stage('Connecting to ROM and initializing read-only flash reader');
    const inspection = await transport.connect(port, options.baudRate ?? WG1200_CONSTANTS.BAUDRATE_FLASH);
    options.progress?.finish('complete', 'ROM stub ready; diagnostics issue no flash writes');
    assertSafeInspection(inspection, await exactLayoutErrors(transport));
    const target = options.targetSlot === 'ota_0' ? WG1200_CONSTANTS.APP_OTA_0 : WG1200_CONSTANTS.APP_OTA_1;
    const discovered = inspection.partitions[options.targetSlot];
    const expectedPartition = EXPECTED_WG1200_PARTITIONS[options.targetSlot];
    if (!discovered || discovered.offset !== target.offset || discovered.size !== target.size ||
        discovered.type !== expectedPartition.type || discovered.subtype !== expectedPartition.subtype) {
      throw new Error('DIAGNOSTICS BLOCKED — target is not the exact discovered WG1200 OTA partition');
    }
    options.progress?.stage(`Repeat device-side MD5 before ${options.targetSlot} readback`);
    const md5Before = await transport.md5FlashRegion(target.offset, image.byteLength);
    options.progress?.finish('complete', md5Before === expectedMd5 ? 'MATCH' : 'MISMATCH');
    options.progress?.stage(`Reading ${options.targetSlot} image for Thorough SHA-256 and byte comparison`, image.byteLength);
    const chunks: Uint8Array[] = [];
    for await (const chunk of transport.readRegionChunks(target.offset, image.byteLength,
      (done, total) => options.progress?.bytes(done, total), options.signal)) chunks.push(chunk);
    const readback = Buffer.concat(chunks, image.byteLength);
    const actualSha256 = createHash('sha256').update(readback).digest('hex');
    const byteComparison = compareImageBytes(image, readback);
    options.progress?.finish(byteComparison.equal ? 'complete' : 'failed', `${byteComparison.differingBytes} differing bytes`);
    options.progress?.stage(`Repeat device-side MD5 after ${options.targetSlot} readback`);
    const md5After = await transport.md5FlashRegion(target.offset, image.byteLength);
    options.progress?.finish('complete', md5After === expectedMd5 ? 'MATCH' : 'MISMATCH');
    return { outcome: 'READ-ONLY THOROUGH DIAGNOSTICS', readOnly: true, flashWrites: 0, otaMetadataWrites: 0,
      target: { slot: options.targetSlot, offset: target.offset, imageLength: image.byteLength },
      firmware: { version: selected.entry.version, sha256: expectedSha256, md5: expectedMd5 },
      deviceMd5: { beforeRead: md5Before, afterRead: md5After, stable: md5Before === md5After, matchesExpected: md5Before === expectedMd5 && md5After === expectedMd5 },
      physicalReadback: { sha256: actualSha256, matchesExpected: actualSha256 === expectedSha256, bytesRead: readback.byteLength }, byteComparison };
  } finally {
    options.progress?.stage('Returning gateway to normal boot');
    await disconnectAndReport(transport, options.progress);
  }
}

/** Read-only eFuse inspection; connection may reset the gateway and enter the ROM loader. */
export async function readDeviceSecurity(options: DeviceOptions): Promise<SecureBootDeviceState> {
  const trace = options.traceSerial ? (message: string) => diagnostic(options.progress, `[serial] ${message}`) : undefined;
  const port = new NodeSerialPort(options.portPath, trace, undefined, false, serialLifecycle(options), Boolean(options.verbose || options.traceSerial));
  const { Wg1200Transport } = await import('./upstream/flasher/transport.js');
  const transport = new Wg1200Transport(transportLogger(options), Boolean(options.verbose || options.traceSerial));
  try {
    options.progress?.stage('Connecting to ROM for read-only eFuse inspection');
    await transport.connect(port, options.baudRate ?? WG1200_CONSTANTS.BAUDRATE_ROM, 'rom-read-only');
    options.progress?.finish('complete', 'ROM connection established');
    options.progress?.stage('Reading Secure Boot and flash-encryption eFuse state');
    const result = await transport.readSecureBootConfiguration();
    options.progress?.finish('complete');
    return result;
  } finally {
    options.progress?.stage('Returning gateway to normal boot');
    await disconnectAndReport(transport, options.progress);
  }
}

/** Verifies catalog/image authenticity and compares it with actual read-only device evidence. */
export async function checkFirmwareSecurity(options: DeviceOptions & { firmwareKey: string; firmwareVersion?: string; manifestUrl: string }): Promise<FirmwareSecurityCheckResult> {
  const selected = await loadSelectedFirmware(options.firmwareKey, options.manifestUrl, { progress: (event) => options.progress?.event(event), version: options.firmwareVersion, offline: options.offline, cacheDirectory: options.cacheDirectory });
  const image = verifySecureBootV2Image(selected.verified.data);
  image.secureVersion = selected.descriptor.secureVersion;
  const device = await readDeviceSecurity(options);
  const trust = compareSecureBootTrust(image, device);
  return {
    result: trust.result,
    firmware: { key: options.firmwareKey, version: selected.descriptor.version,
      manifestSha256: selected.verified.sha256, descriptorSecureVersion: selected.descriptor.secureVersion },
    image, device, trust, applicationBootAndRollbackEstablished: false,
    installation: { readiness: 'BLOCKED', reason: 'Installed bootloader OTA selection, rollback, and recovery behavior remains unverified; firmware writing remains disabled.' },
    explanation: `${trust.explanation} This trust result does not establish application boot health or rollback behavior; firmware writing remains blocked.`,
  };
}
export interface FirmwareCheckResult {
  device: { model: 'WG1200'; identity: string | null; identityValid: boolean; chip: string; flashBytes: number };
  otaState: { ambiguous: boolean; explanation: string };
  installedFirmware: FirmwareComparison['installed'];
  availableFirmware: FirmwareComparison['selected'];
  firmwareImageSha256: string;
  comparison: FirmwareComparison['kind'];
  updateAvailable: boolean;
  flashingPermitted: boolean;
  approvalRequired: boolean;
  status: 'up-to-date' | 'update-available' | 'downgrade-blocked' | 'approval-required' | 'incompatible-firmware' | 'security-blocked';
  securityEvidence: 'unverified';
  explanation: string;
  ota?: { activeSlot: string | null; inactiveSlot: string | null; nextTargetSlot: string | null; nextTargetOffset: number | null; activeSeq: number | null; nextSeq: number | null; ambiguous: boolean; state?: string };
  firmwareSlots?: Record<string, { active: boolean; version: string | null; firmwareType: string | null; build: string | null; descriptorStatus: 'valid' | 'invalid' | 'unknown' }>;
  inactiveMatch?: boolean;
}

function descriptorSlot(desc: Wg1200Inspection['currentFirmware'], active: boolean) {
  if (!desc) return { active, version: null, firmwareType: null, build: null, descriptorStatus: 'unknown' as const };
  const valid = isValidAppDescriptor(desc);
  return { active, version: valid ? desc.version : null, firmwareType: valid ? desc.firmwareType : null,
    build: valid ? desc.appElfSha256 : null, descriptorStatus: valid ? 'valid' as const : 'invalid' as const };
}

export function firmwareSlotSummary(inspection: Wg1200Inspection) {
  const activeSlot = inspection.otadata.isAmbiguous || !['ota_0', 'ota_1'].includes(inspection.otadata.activeSlot)
    ? null : inspection.otadata.activeSlot;
  const inactiveSlot = activeSlot === 'ota_0' ? 'ota_1' : activeSlot === 'ota_1' ? 'ota_0' : null;
  return {
    ota: { activeSlot, inactiveSlot, nextTargetSlot: inspection.otadata.isAmbiguous ? null : inspection.otadata.targetSlot,
      nextTargetOffset: inspection.otadata.isAmbiguous ? null : inspection.otadata.targetOffset,
      activeSeq: inspection.otadata.activeSeq || null, nextSeq: inspection.otadata.isAmbiguous ? null : inspection.otadata.nextSeq,
      ambiguous: inspection.otadata.isAmbiguous, state: inspection.otadata.isAmbiguous ? 'AMBIGUOUS' : 'VALID' },
    firmwareSlots: {
      ota_0: descriptorSlot(activeSlot === 'ota_0' ? inspection.currentFirmware : activeSlot === 'ota_1' ? inspection.inactiveFirmware : null, activeSlot === 'ota_0'),
      ota_1: descriptorSlot(activeSlot === 'ota_1' ? inspection.currentFirmware : activeSlot === 'ota_0' ? inspection.inactiveFirmware : null, activeSlot === 'ota_1'),
    },
  };
}

export async function loadSelectedFirmware(firmwareKey: string, manifestUrl: string, options: {
  progress?: FirmwareProgress; version?: string; offline?: boolean; cacheDirectory?: string; fetcher?: typeof fetch;
} = {}): Promise<SelectedFirmware & { cachePath: string; reused: boolean }> {
  const selected = await getOfficialFirmware({ key: firmwareKey, manifestUrl, ...options });
  return { entry: selected.entry, verified: selected.verified, descriptor: selected.descriptor,
    cachePath: selected.cachePath, reused: selected.reused };
}

export async function createLocalStageOnlyFirmware(data: Uint8Array, path: string): Promise<SelectedFirmware & { cachePath: string; reused: boolean }> {
  const evidence = inspectFirmwareImage(data, path);
  if (!evidence.descriptor || evidence.descriptor.firmwareType !== 'weatherxm' || data.byteLength === 0 ||
      data.byteLength > WG1200_CONSTANTS.MAX_APP_SIZE_BYTES || evidence.chipId !== 9 || !evidence.imageFormatValid || !evidence.imageDigestValid || !evidence.signatureValid) {
    throw new Error('STAGING BLOCKED — FIRMWARE INVALID: local image must be a complete, signed WeatherXM application within the WG1200 OTA partition size');
  }
  const entry: FirmwareEntry = { name: 'WeatherXM local image', version: evidence.descriptor.version, file: path,
    bytes: data.byteLength, sha256: evidence.sha256, category: 'weatherxm', secure_boot_v2: true };
  return { entry, descriptor: evidence.descriptor, verified: { entry, data, sha256: evidence.sha256 }, cachePath: path, reused: true };
}

export async function selectStageOnlyFirmware(options: {
  version?: string; offline?: boolean; cacheDirectory?: string; progress?: FirmwareProgress;
  manifestUrl?: string; fetcher?: typeof fetch;
} = {}): Promise<SelectedFirmware & { cachePath: string; reused: boolean }> {
  return loadSelectedFirmware('weatherxm', options.manifestUrl ?? DEFAULT_MANIFEST_URL, { ...options, version: options.version ?? '0.8.34' });
}

export async function checkFirmware(options: DeviceOptions & { firmwareKey: string; firmwareVersion?: string; manifestUrl: string }): Promise<FirmwareCheckResult> {
  options.progress?.stage('Retrieving and verifying official firmware');
  const selected = await loadSelectedFirmware(options.firmwareKey, options.manifestUrl, {
    progress: (event) => options.progress?.event(event), version: options.firmwareVersion, offline: options.offline, cacheDirectory: options.cacheDirectory,
  });
  options.progress?.finish('complete', selected.reused ? 'verified local cache reused' : 'official image verified');
  options.progress?.stage('Inspecting gateway and partition metadata');
  const inspection = await inspectDevice(options);
  options.progress?.finish('complete');
  const comparison = compareFirmware(inspection.currentFirmware, selected.descriptor);
  const slots = firmwareSlotSummary(inspection);
  const installPolicy = firmwareInstallPolicy(comparison);
  const status = comparison.kind === 'identical' ? 'up-to-date'
    : comparison.kind === 'newer' ? 'update-available'
      : comparison.kind === 'older' ? 'downgrade-blocked'
        : comparison.kind === 'different-type' ? 'incompatible-firmware' : 'approval-required';
  const approvalRequired = installPolicy.approvalRequired || inspection.otadata.isAmbiguous;
  const finalStatus = !firmwareSecurityReady() && comparison.kind !== 'identical' ? 'security-blocked'
    : status === 'update-available' && inspection.otadata.isAmbiguous ? 'approval-required' : status;
  const explanation = inspection.otadata.isAmbiguous
    ? `${comparison.message} OTA metadata is ambiguous: ${inspection.otadata.description}`
    : comparison.message;
  return {
    device: { model: 'WG1200', identity: inspection.deviceName ?? inspection.macAddress ?? null,
      identityValid: inspection.secureCert.valid, chip: inspection.chipName, flashBytes: inspection.flashSizeBytes },
    otaState: { ambiguous: inspection.otadata.isAmbiguous, explanation: inspection.otadata.description },
    installedFirmware: comparison.installed, availableFirmware: comparison.selected,
    firmwareImageSha256: selected.verified.sha256, comparison: comparison.kind,
    updateAvailable: comparison.kind === 'newer',
    flashingPermitted: firmwareSecurityReady() && installPolicy.flashingPermitted && !inspection.otadata.isAmbiguous,
    approvalRequired, status: finalStatus,
    securityEvidence: 'unverified',
    explanation: `${explanation} ${FIRMWARE_SECURITY_BLOCK_REASON}`,
    ...slots,
    inactiveMatch: Boolean(inspection.inactiveFirmware && isValidAppDescriptor(inspection.inactiveFirmware) &&
      inspection.inactiveFirmware.version === selected.descriptor.version && inspection.inactiveFirmware.appElfSha256 === selected.descriptor.appElfSha256 &&
      inspection.inactiveFirmware.firmwareType === selected.descriptor.firmwareType),
  };
}

export function checkExitCode(_result: FirmwareCheckResult): 0 { return 0; }
export function serializeFirmwareCheckResult(result: FirmwareCheckResult): string {
  return `${JSON.stringify(result, null, 2)}\n`;
}
export function summarizeBootLog(lines: string[]) {
  const analysis = analyzeBootLogs(lines);
  const versionLine = lines.find((line) => /App version:\s*/i.test(line));
  return {
    bootVersion: versionLine?.match(/App version:\s*(.+)/i)?.[1]?.trim(),
    secureBootVerified: analysis.secureBootVerified,
    calibrationUpdated: lines.some((line) => /phy_init: Saving new calibration data/i.test(line)),
  };
}
export interface OtaWriteOperations {
  readOtadataSnapshot(): Promise<Uint8Array>;
  installApplication(offset: number, bytes: Uint8Array, onProgress?: (completed: number, total: number) => void): Promise<void>;
  verifyApplicationFlash(offset: number, expectedMd5: string, length: number): Promise<boolean>;
  verifyApplicationSha256(offset: number, expectedSha256: string, length: number): Promise<boolean>;
  writeOtaSelectSector(address: number, bytes: Uint8Array, expectedSeq: number, beforeOtadata: Uint8Array): Promise<void>;
  verifyProtectedRegions(snapshots: Awaited<ReturnType<Wg1200Transport['snapshotProtectedRegions']>>, preservedOtaSlot: 'ota_0' | 'ota_1'): Promise<{ valid: boolean; mismatches: string[] }>;
  hardReset(): Promise<void | boolean>;
}

export async function runOtaWriteTransaction(transport: OtaWriteOperations, input: {
  targetOffset: number; firmwareBytes: Uint8Array; expectedSha256?: string; nextSeq: number; targetSector: 0 | 1;
  preservedOtaSlot: 'ota_0' | 'ota_1'; recovery?: boolean;
  snapshots: Awaited<ReturnType<Wg1200Transport['snapshotProtectedRegions']>>;
  otadataBefore: Uint8Array;
}, onProgress?: (completed: number, total: number) => void): Promise<{ flashVerified: true; otaMetadataVerified: true; protectedPartitionsVerified: true; deviceReleased: boolean }> {
  if (!Number.isSafeInteger(input.nextSeq) || input.nextSeq <= 0 || input.nextSeq >= 0xffffffff) {
    throw new Error('OTA sequence is outside the safely supported range; OTA activation was not attempted');
  }
  assertCompleteProtectedRegionSnapshots(input.snapshots, input.preservedOtaSlot);
  assertAllowedApplicationWrite(input.targetOffset, input.firmwareBytes.byteLength);
  if (input.otadataBefore.byteLength !== WG1200_CONSTANTS.OTADATA.size) throw new Error('OTA metadata snapshot has an invalid length; application write was not attempted');
  const parsedBefore = determineActiveBootSlot(input.otadataBefore);
  if (parsedBefore.isAmbiguous && !input.recovery) throw new Error('OTA metadata is ambiguous; application write was not attempted');
  const expectedTarget = input.preservedOtaSlot === 'ota_0' ? WG1200_CONSTANTS.APP_OTA_1 : WG1200_CONSTANTS.APP_OTA_0;
  if (input.targetOffset !== expectedTarget.offset || parsedBefore.targetOffset !== input.targetOffset ||
      parsedBefore.targetSector !== input.targetSector || parsedBefore.nextSeq !== input.nextSeq) {
    throw new Error('OTA target no longer matches the validated inactive slot; application write was not attempted');
  }
  const currentOtadata = await transport.readOtadataSnapshot();
  if (currentOtadata.byteLength !== WG1200_CONSTANTS.OTADATA.size || currentOtadata.byteLength !== input.otadataBefore.byteLength ||
      !Buffer.from(currentOtadata).equals(Buffer.from(input.otadataBefore))) {
    throw new Error('OTA metadata changed before application write; application write was not attempted');
  }
  await transport.installApplication(input.targetOffset, input.firmwareBytes, onProgress);
  const expectedMd5 = md5Hex(input.firmwareBytes);
  if (!(await transport.verifyApplicationFlash(input.targetOffset, expectedMd5, input.firmwareBytes.byteLength))) {
    throw new Error('On-chip flash MD5 mismatch; OTA activation was not attempted');
  }
  const expectedSha256 = createHash('sha256').update(input.firmwareBytes).digest('hex');
  if (input.expectedSha256 !== undefined && input.expectedSha256 !== expectedSha256) throw new Error('Selected firmware SHA-256 does not match the transaction bytes; OTA activation was not attempted');
  if (!(await transport.verifyApplicationSha256(input.targetOffset, expectedSha256, input.firmwareBytes.byteLength))) {
    throw new Error('Application flash SHA-256 readback mismatch; OTA activation was not attempted');
  }
  // Do not make the new slot bootable until all protected-region checks pass.
  const protectedResult = await transport.verifyProtectedRegions(input.snapshots, input.preservedOtaSlot);
  if (!protectedResult.valid) throw new Error(`Protected flash data changed: ${protectedResult.mismatches.join('; ')}; OTA activation was not attempted`);
  const { targetAddress, sectorData } = buildTransactionalOtadataSector(input.nextSeq, input.targetSector);
  await transport.writeOtaSelectSector(targetAddress, sectorData, input.nextSeq, input.otadataBefore);
  const resetResult = await transport.hardReset();
  return { flashVerified: true, otaMetadataVerified: true, protectedPartitionsVerified: true, deviceReleased: resetResult !== false };
}

export function assertSafeInspection(result: Wg1200Inspection, exactErrors: string[]) {
  const errors = [
    ...(!result.isEsp32S3 ? [`chip is ${result.chipName}, expected ESP32-S3`] : []),
    ...(!result.is16Mb ? [`flash is ${result.flashSizeMb} MiB, expected 16 MiB`] : []),
    ...result.partitionErrors,
    ...exactErrors,
    ...result.secureCert.errors,
  ];
  if (!result.isValidWg1200 || errors.length) throw new Error(`Device validation failed: ${errors.join('; ')}`);
}

export async function exactLayoutErrors(transport: Wg1200Transport): Promise<string[]> {
  const tableBytes = await transport.readRegion(WG1200_CONSTANTS.PARTITION_TABLE.offset, WG1200_CONSTANTS.PARTITION_TABLE.size);
  return validateExactPartitionLayout(parsePartitionTableWithMetadata(tableBytes), tableBytes);
}

export function validateExactPartitionLayout(parsed: ReturnType<typeof parsePartitionTableWithMetadata>, rawBytes?: Uint8Array): string[] {
  const errors: string[] = [];
  const expectedNames = Object.keys(EXPECTED_WG1200_PARTITIONS).sort();
  const actualNames = Object.keys(parsed.partitions).sort();
  if (parsed.md5Valid !== true) errors.push(`partition table MD5 must be present and valid (result: ${parsed.md5Valid})`);
  if (parsed.duplicateLabels.length) errors.push(`duplicate labels: ${parsed.duplicateLabels.join(', ')}`);
  if (rawBytes) errors.push(...validateRawPartitionTable(rawBytes));
  const unexpected = actualNames.filter((name) => !expectedNames.includes(name));
  const missing = expectedNames.filter((name) => !actualNames.includes(name));
  if (unexpected.length) errors.push(`unexpected partition labels: ${unexpected.join(', ')}`);
  if (missing.length) errors.push(`missing partition labels: ${missing.join(', ')}`);
  for (const [name, expected] of Object.entries(EXPECTED_WG1200_PARTITIONS)) {
    const found = parsed.partitions[name];
    if (!found) continue;
    const end = found.offset + found.size;
    if (!Number.isSafeInteger(end) || found.offset < 0 || found.size <= 0 || end > WG1200_CONSTANTS.FLASH_SIZE_BYTES) {
      errors.push(`partition '${name}' has an invalid flash range`);
    }
    for (const field of ['offset', 'size', 'type', 'subtype'] as const) {
      const target = expected[field];
      if (target !== undefined && found[field] !== target) errors.push(`partition '${name}' ${field} mismatch`);
    }
  }
  const ordered = Object.values(parsed.partitions).sort((a, b) => a.offset - b.offset);
  for (let i = 1; i < ordered.length; i++) {
    if (ordered[i].offset < ordered[i - 1].offset + ordered[i - 1].size) {
      errors.push(`partitions '${ordered[i - 1].label}' and '${ordered[i].label}' overlap`);
    }
  }
  return [...new Set(errors)];
}

function validateRawPartitionTable(bytes: Uint8Array): string[] {
  const errors: string[] = [];
  if (bytes.byteLength !== WG1200_CONSTANTS.PARTITION_TABLE.size) return ['partition table read has an unexpected size'];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let entries = 0;
  let foundMd5 = false;
  let md5End = bytes.byteLength;
  for (let offset = 0; offset + 32 <= bytes.byteLength; offset += 32) {
    const magic = view.getUint16(offset, true);
    if (magic === 0xebeb) { foundMd5 = true; md5End = offset + 32; break; }
    if (magic === 0xffff) break;
    if (magic !== WG1200_CONSTANTS.PARTITION_TABLE_MAGIC) {
      errors.push(`unexpected record magic 0x${magic.toString(16)} at 0x${offset.toString(16)}`);
      break;
    }
    entries++;
    let labelLength = 0;
    while (labelLength < 16 && bytes[offset + 12 + labelLength] !== 0) labelLength++;
    if (labelLength === 0) errors.push(`partition entry ${entries} has an empty label`);
    if (view.getUint32(offset + 28, true) !== 0) errors.push(`partition entry ${entries} has unexpected flags`);
  }
  if (!foundMd5) errors.push('partition table MD5 record is missing');
  if (entries !== Object.keys(EXPECTED_WG1200_PARTITIONS).length) errors.push(`partition table has ${entries} entries; expected ${Object.keys(EXPECTED_WG1200_PARTITIONS).length}`);
  for (let i = md5End; i < bytes.length; i++) if (bytes[i] !== 0xff) {
    errors.push('partition table contains unexpected data after its MD5 record');
    break;
  }
  return errors;
}

/** Read-only inspection adapter. This class intentionally exposes no write operations. */
export async function inspectDevice(options: DeviceOptions): Promise<Wg1200Inspection> {
  const trace = options.traceSerial ? (message: string) => diagnostic(options.progress, `[serial] ${message}`) : undefined;
  const port = new NodeSerialPort(options.portPath, trace, undefined, false, serialLifecycle(options), Boolean(options.verbose || options.traceSerial));
  const { Wg1200Transport } = await import('./upstream/flasher/transport.js');
  const transport = new Wg1200Transport(transportLogger(options), Boolean(options.verbose || options.traceSerial));
  try {
    options.progress?.stage('Connecting to ROM and reading device metadata');
    const result = await transport.connect(port, options.baudRate ?? WG1200_CONSTANTS.BAUDRATE_FLASH);
    options.progress?.finish('complete');
    assertSafeInspection(result, await exactLayoutErrors(transport));
    return result;
  } catch (error) {
    options.progress?.finish('failed');
    throw error;
  } finally {
    await disconnectAndReport(transport, options.progress);
  }
}

/** Performs the reviewed OTA-slot update flow. The caller must obtain explicit confirmation. */
export async function flashDevice(options: DeviceOptions & {
  firmwareKey: string; manifestUrl: string; recovery?: boolean; force?: boolean; dryRun?: boolean;
  bootLogSeconds?: number; onBootLine?: (line: string) => void;
  confirm: (summary: FlashConfirmation) => Promise<boolean>;
  approveComparisonException?: (comparison: FirmwareComparison) => Promise<boolean>;
}): Promise<{ deviceName: string; firmwareKey: string; targetSlot: string; targetOffset: number; sha256: string; firmwareSlots?: ReturnType<typeof firmwareSlotSummary>['firmwareSlots']; ota?: ReturnType<typeof firmwareSlotSummary>['ota']; inactiveMatch?: boolean; bootSignature?: string; bootVersion?: string; secureBootVerified?: boolean; calibrationUpdated?: boolean; dryRun?: boolean; writeBlockedReason?: string; alreadyInstalled?: boolean; comparison: FirmwareComparison; flashVerified?: boolean; otaMetadataVerified?: boolean; protectedPartitionsVerified?: boolean; bootObserved?: boolean; expectedSlotObserved?: boolean | null; expectedFirmwareObserved?: boolean | null; applicationStarted?: boolean; applicationHealthy?: 'not-checked'; bootFailureObserved?: boolean; bootFailureLines?: string[]; bootLines?: string[]; bootHealth?: ReturnType<typeof analyzeBootLogs>['health']; bootHealthDetails?: ReturnType<typeof analyzeBootLogs>['healthDetails'] }> {
  options.progress?.stage('Retrieving and verifying official firmware');
  const { entry, verified, descriptor: selectedDescriptor } = await loadSelectedFirmware(options.firmwareKey, options.manifestUrl, {
    progress: (event) => options.progress?.event(event), offline: options.offline, cacheDirectory: options.cacheDirectory,
  });
  options.progress?.finish('complete', 'verified image loaded into an immutable memory snapshot before device access');

  const trace = options.traceSerial ? (message: string) => diagnostic(options.progress, `[serial] ${message}`) : undefined;
  const port = new NodeSerialPort(options.portPath, trace, undefined, false, serialLifecycle(options), Boolean(options.verbose || options.traceSerial));
  const { Wg1200Transport } = await import('./upstream/flasher/transport.js');
  const transport = new Wg1200Transport(transportLogger(options), Boolean(options.verbose || options.traceSerial));
  let completed: { deviceName: string; firmwareKey: string; targetSlot: string; targetOffset: number; sha256: string; flashVerified: boolean; otaMetadataVerified: boolean; protectedPartitionsVerified: boolean } | undefined;
  let flashComparison: FirmwareComparison | undefined;
  let firmwareReleased = false;
  try {
    options.progress?.stage('Connecting to ROM and inspecting live partitions');
    const before = await transport.connect(port, options.baudRate ?? WG1200_CONSTANTS.BAUDRATE_FLASH);
    options.progress?.finish('complete');
    assertSafeInspection(before, await exactLayoutErrors(transport));
    if (before.otadata.isAmbiguous && !options.recovery) {
      throw new Error(`OTA state is ambiguous: ${before.otadata.description}. Use --recover to authorize the official targeted recovery flow.`);
    }
    const comparison = compareFirmware(before.currentFirmware, selectedDescriptor);
    const slotSummary = firmwareSlotSummary(before);
    const inactiveMatch = Boolean(before.inactiveFirmware && isValidAppDescriptor(before.inactiveFirmware) &&
      before.inactiveFirmware.version === selectedDescriptor.version && before.inactiveFirmware.appElfSha256 === selectedDescriptor.appElfSha256 &&
      before.inactiveFirmware.firmwareType === selectedDescriptor.firmwareType);
    const installPolicy = firmwareInstallPolicy(comparison, options.force);
    flashComparison = comparison;
    if (installPolicy.downgradeBlocked && !options.dryRun) throw new Error(comparison.message);
    const summary: FlashConfirmation = {
      deviceName: before.deviceName ?? 'WeatherXM WG1200', firmwareKey: options.firmwareKey,
      firmwareLabel: `${entry.name} v${entry.version}`, activeSlot: before.otadata.activeSlot, targetSlot: before.otadata.targetSlot,
      targetOffset: before.otadata.targetOffset, bytes: verified.data.byteLength, sha256: verified.sha256,
      recovery: before.otadata.isAmbiguous,
      comparison,
    };
    if (options.dryRun) return { deviceName: summary.deviceName, firmwareKey: options.firmwareKey,
      targetSlot: summary.targetSlot, targetOffset: summary.targetOffset, sha256: verified.sha256, dryRun: true, comparison,
      ...slotSummary, inactiveMatch, writeBlockedReason: FIRMWARE_SECURITY_BLOCK_REASON };
    if (installPolicy.alreadyInstalled) {
      return { deviceName: before.deviceName ?? 'WeatherXM WG1200', firmwareKey: options.firmwareKey,
        targetSlot: before.otadata.targetSlot, targetOffset: before.otadata.targetOffset,
        sha256: verified.sha256, alreadyInstalled: true, comparison };
    }
    assertFirmwareSecurityReady();
    const candidateImage = verifySecureBootV2Image(verified.data);
    candidateImage.secureVersion = selectedDescriptor.secureVersion;
    assertInstallSecurityEvidence(candidateImage, await transport.readSecureBootConfiguration());
    if (installPolicy.approvalRequired) {
      if (!options.approveComparisonException || !(await options.approveComparisonException(comparison))) {
        throw new Error(`${comparison.message} Explicit interactive approval is required; --yes cannot approve this change.`);
      }
    }
    if (!(await options.confirm(summary))) throw new Error('Firmware installation cancelled before any flash write');

    // Re-inspect immediately before the first mutation and bind the confirmation to this same device/state.
    const fresh = await transport.inspect();
    assertSafeInspection(fresh, await exactLayoutErrors(transport));
    const freshFirmware = compareFirmware(before.currentFirmware, fresh.currentFirmware);
    if (freshFirmware.kind !== 'identical') {
      throw new Error('Active firmware descriptor changed after confirmation; refusing to write');
    }
    if (fresh.secureCert.sha256 !== before.secureCert.sha256 || fresh.otadata.activeSlot !== before.otadata.activeSlot ||
        fresh.otadata.activeSeq !== before.otadata.activeSeq || fresh.otadata.nextSeq !== before.otadata.nextSeq ||
        fresh.otadata.targetSector !== before.otadata.targetSector || fresh.otadata.targetSlot !== before.otadata.targetSlot ||
        fresh.otadata.targetOffset !== before.otadata.targetOffset ||
        fresh.otadata.isAmbiguous !== before.otadata.isAmbiguous || (fresh.otadata.isAmbiguous && !options.recovery)) {
      throw new Error('Device identity or OTA target changed after confirmation; refusing to write');
    }

    const otadataBefore = await transport.readOtadataSnapshot();
    const preCommitOta = determineActiveBootSlot(otadataBefore);
    if (preCommitOta.activeSlot !== fresh.otadata.activeSlot || preCommitOta.activeSeq !== fresh.otadata.activeSeq ||
        preCommitOta.nextSeq !== fresh.otadata.nextSeq || preCommitOta.targetSector !== fresh.otadata.targetSector ||
        preCommitOta.targetSlot !== fresh.otadata.targetSlot || preCommitOta.targetOffset !== fresh.otadata.targetOffset ||
        preCommitOta.isAmbiguous !== fresh.otadata.isAmbiguous) {
      throw new Error('OTA metadata changed after confirmation; refusing application write');
    }
    const preservedOtaSlot = fresh.otadata.targetSlot === 'ota_0' ? 'ota_1' : 'ota_0';
    const snapshots = await transport.snapshotProtectedRegions(preservedOtaSlot);
    options.progress?.stage('Erasing and writing inactive OTA application', verified.data.byteLength);
    const transactionResult = await runOtaWriteTransaction(transport, {
      targetOffset: fresh.otadata.targetOffset, firmwareBytes: verified.data, expectedSha256: verified.sha256,
      nextSeq: fresh.otadata.nextSeq, targetSector: fresh.otadata.targetSector, snapshots, otadataBefore,
      preservedOtaSlot, recovery: options.recovery,
    }, (completedBytes, totalBytes) => {
      options.progress?.bytes(completedBytes, totalBytes);
    });
    options.progress?.finish('complete');
    firmwareReleased = transactionResult.deviceReleased;
    completed = { deviceName: summary.deviceName, firmwareKey: options.firmwareKey, targetSlot: summary.targetSlot, targetOffset: summary.targetOffset, sha256: verified.sha256, ...transactionResult };
  } finally {
    await disconnectAndReport(transport, options.progress, !firmwareReleased);
  }
  if (!completed) throw new Error('Firmware write completed without a result');
  const bootSeconds = options.bootLogSeconds ?? 15;
  const bootPort = bootSeconds > 0 ? new NodeSerialPort(options.portPath, trace, undefined, true, serialLifecycle(options), Boolean(options.verbose || options.traceSerial)) : undefined;
  options.progress?.stage('Capturing restart and normal boot output');
  const boot = bootPort
    ? await captureBootLogs(bootPort, bootSeconds * 1000, options.onBootLine, { slotOffset: completed.targetOffset, firmwareVersion: selectedDescriptor.version }, undefined, undefined, Boolean(options.redact))
    : analyzeBootLogs([], { slotOffset: completed.targetOffset, firmwareVersion: selectedDescriptor.version });
  options.progress?.finish('complete', boot.bootObserved ? 'boot output captured' : 'no boot output observed');
  if (!flashComparison) throw new Error('Firmware comparison was not completed');
  return {
    ...completed, bootSignature: boot.detectedSign, bootVersion: boot.bootVersion,
    secureBootVerified: boot.secureBootVerified,
    calibrationUpdated: boot.lines.some((line) => /phy_init: Saving new calibration data/i.test(line)),
    bootObserved: boot.bootObserved, expectedSlotObserved: boot.expectedSlotObserved,
    expectedFirmwareObserved: boot.expectedFirmwareObserved, applicationStarted: boot.applicationStarted, applicationHealthy: boot.applicationHealthy,
    bootFailureObserved: boot.bootFailureObserved, bootFailureLines: boot.bootFailureLines,
    bootLines: boot.lines, bootHealth: boot.health, bootHealthDetails: boot.healthDetails, comparison: flashComparison,
  };
}

export function summarizeInspection(data: Wg1200Inspection) {
  const slots = firmwareSlotSummary(data);
  return {
    hardware: 'WG1200', chip: data.chipName, flashBytes: data.flashSizeBytes,
    macAddress: data.macAddress, deviceName: data.deviceName,
    identity: { valid: data.secureCert.valid, fingerprint: data.secureCert.fingerprint, commonName: data.secureCert.commonName },
    partitionLayout: { valid: data.isPartitionLayoutValid, partitions: data.partitions, errors: data.partitionErrors },
    ota: { ...data.otadata, ...slots.ota },
    firmwareSlots: slots.firmwareSlots,
    activeFirmware: data.currentFirmware,
    targetFirmware: data.inactiveFirmware,
  };
}
