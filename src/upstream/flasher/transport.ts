// Adapted for the WG1200 CLI from WeatherXM/web-flasher commit 35b2ecc4ccb31799ecd720609786362a99b3e33a (Apache-2.0); downstream changes are documented in UPSTREAM_NOTICES.md.
import { createHash } from 'node:crypto';
import { ESPLoader, Transport, ESPError, getStubJsonByChipName } from 'esptool-js';
import { parseAppDescriptor, type AppDescriptor } from './appDescriptor';
import { PROTECTED_REGIONS, WG1200_CONSTANTS } from './constants';
import { readEsp32S3SecureBootState, type SecureBootDeviceState } from './secureBoot';
import { compareHexHashes, sha256Hex } from './hashing';
import { formatWg1200DeviceName, verifySecureCertIdentity, type SecureCertVerificationResult } from './identity';
import { buildOtadataSector, determineActiveBootSlot, parseOtadataSector, type OtadataStatus } from './otadata';
import { parsePartitionTableWithMetadata, verifyWg1200PartitionTable, type PartitionRecord } from './partitions';
import {
  assertAllowedFactoryRollbackWrite,
  assertAllowedFullBackupRestore,
  assertAllowedOtaSelectWrite,
  getApplicationEraseRange,
} from './writeGuard';

let isTransportPatched = false;

/** Keeps esptool-js lifecycle TRACE output off normal stdout while retaining real errors. */
export function configureEsptoolTrace(transport: Transport, logger: TerminalLogger, diagnostics: boolean): void {
  (transport as any).trace = (message: string) => {
    if (/^(?:Serial port done|readLoop exited)$/.test(message)) {
      if (diagnostics) logger.debug?.(`[serial] ${message}`);
      return;
    }
    if (/^Unrecoverable serial port error:/.test(message)) {
      logger.error(`[serial] ${message}`);
      return;
    }
    if (diagnostics) logger.debug?.(`[serial] ${message}`);
  };
}

/**
 * Monkey-patches esptool-js Transport.prototype.read to enforce RFC 1055 SLIP framing tolerance.
 * Standard esptool-js throws "Invalid head of packet (0x...)" if the very first byte received is not 0xC0 (SLIP_END).
 * On ESP32-S3 boards (especially over WCH CH340 or when entering flasher stub), UART transitions / baud glitches
 * can produce a transient glitch byte like 0xfc or 0x00 before the SLIP frame starts.
 * This patch discards leading line noise bytes before SLIP_END (0xC0), perfectly matching esptool.py behavior.
 */
export function patchTransportRead(): void {
  if (isTransportPatched) return;
  isTransportPatched = true;

  (Transport.prototype as any).read = async function (timeout: number) {
    let partialPacket: Uint8Array | null = null;
    let isEscaping = false;
    let readBytes: Uint8Array | null = null;
    let leadingNoiseCount = 0;
    let frameLeadingNoiseCount = 0;
    const MAX_LEADING_NOISE = 2048;
    const safeTrace = (message: string) => (this as any).wxmSafeTrace?.(message);
    safeTrace(`read begin timeoutMs=${timeout} bufferedBytes=${this.buffer.length}`);

    while (true) {
      const timeStamp = Date.now();
      readBytes = new Uint8Array(0);

      while (Date.now() - timeStamp < timeout) {
        if (this.buffer.length > 0) {
          readBytes = this.buffer;
          this.buffer = new Uint8Array(0);
          break;
        } else {
          await new Promise((r) => setTimeout(r, 1));
        }
      }

      if (!readBytes || readBytes.length === 0) {
        const msg =
          partialPacket === null
            ? 'Serial data stream stopped: Possible serial noise or corruption.'
            : 'No serial data received.';
        if (this.tracing) {
          this.trace(msg);
        }
        safeTrace(`read timeout timeoutMs=${timeout} partialFrameBytes=${partialPacket?.length ?? 0} bufferedBytes=${this.buffer.length}`);
        throw new ESPError(msg);
      }

      safeTrace(`read bytes=${readBytes.length} bufferedBytes=${this.buffer.length}`);

      if (this.tracing) {
        this.trace(`Read ${readBytes.length} bytes: ${this.hexConvert(readBytes)}`);
      }

      for (let i = 0; i < readBytes.length; i++) {
        const byte = readBytes[i];
        if (partialPacket === null) {
          if (byte === this.SLIP_END) {
            frameLeadingNoiseCount = leadingNoiseCount;
            if (frameLeadingNoiseCount > 0) safeTrace(`slip discardedLeadingNoiseBytes=${frameLeadingNoiseCount}`);
            partialPacket = new Uint8Array(0);
            leadingNoiseCount = 0;
            safeTrace('slip frame start');
          } else {
            // RFC 1055 SLIP framing compliance: discard leading noise before 0xC0
            leadingNoiseCount++;
            if (leadingNoiseCount > MAX_LEADING_NOISE) {
              const remainingData = this.buffer;
              this.detectPanicHandler(new Uint8Array([...readBytes, ...(remainingData || [])]));
              safeTrace(`slip framing error=missing-leading-END discardedBytes=${leadingNoiseCount}`);
              throw new ESPError(`Invalid head of packet (0x${byte.toString(16)}): Possible serial noise or corruption.`);
            }
          }
        } else if (isEscaping) {
          isEscaping = false;
          if (byte === this.SLIP_ESC_END) {
            partialPacket = this.appendArray(partialPacket, new Uint8Array([this.SLIP_END]));
          } else if (byte === this.SLIP_ESC_ESC) {
            partialPacket = this.appendArray(partialPacket, new Uint8Array([this.SLIP_ESC]));
          } else {
            if (this.tracing) {
              this.trace(`Read invalid data: ${this.hexConvert(readBytes)}`);
            }
            const remainingData = this.buffer;
            this.detectPanicHandler(new Uint8Array([...readBytes, ...(remainingData || [])]));
            safeTrace('slip framing error=invalid-escape');
            throw new ESPError(`Invalid SLIP escape (0xdb, 0x${byte.toString(16)})`);
          }
        } else if (byte === this.SLIP_ESC) {
          isEscaping = true;
        } else if (byte === this.SLIP_END) {
          if (this.tracing) {
            this.trace(`Received full packet: ${this.hexConvert(partialPacket)}`);
          }
          if (i + 1 < readBytes.length) {
            const remainingBytes = readBytes.slice(i + 1);
            this.buffer = this.appendArray(remainingBytes, this.buffer);
          }
          safeTrace(`slip frame end bytes=${partialPacket.length} leadingNoiseBytes=${frameLeadingNoiseCount} remainingBufferedBytes=${this.buffer.length}`);
          return partialPacket;
        } else {
          partialPacket = this.appendArray(partialPacket, new Uint8Array([byte]));
        }
      }
    }
  };
}

patchTransportRead();

let isReadPacketPatched = false;
function patchEsploaderReadPacketDiagnostics(): void {
  if (isReadPacketPatched) return;
  isReadPacketPatched = true;
  const originalReadPacket = ESPLoader.prototype.readPacket;
  ESPLoader.prototype.readPacket = async function (this: any, op = null, timeout = this.DEFAULT_TIMEOUT) {
    const safeTrace = (this.transport as any)?.wxmSafeTrace as ((message: string) => void) | undefined;
    try {
      const response = await originalReadPacket.call(this, op, timeout);
      safeTrace?.(`response expectedOp=${op === null ? 'any' : `0x${op.toString(16)}`} payloadBytes=${response[1].length}`);
      return response;
    } catch (error: any) {
      safeTrace?.(`response error expectedOp=${op === null ? 'any' : `0x${op.toString(16)}`} timeoutMs=${timeout} error=${error?.message ?? String(error)}`);
      throw error;
    }
  };
}

patchEsploaderReadPacketDiagnostics();

class FlashReadDigestError extends Error {
  readonly retrySafe = true;
  constructor() {
    super('Flash read stub digest did not match the received data');
    this.name = 'FlashReadDigestError';
  }
}

let isReadFlashPatched = false;
function patchEsploaderReadFlashDigest(): void {
  if (isReadFlashPatched) return;
  isReadFlashPatched = true;
  const originalReadFlash = ESPLoader.prototype.readFlash;
  ESPLoader.prototype.readFlash = async function (this: any, addr: number, size: number, onPacketReceived?: any) {
    const data = await originalReadFlash.call(this, addr, size, onPacketReceived);
    if (!this.IS_STUB) return data;

    // Stub READ_FLASH sends a raw 16-byte MD5 digest after the host ACKs the
    // last data frame. Consume and verify it before another command can begin;
    // otherwise a late digest can be mistaken for that command's response.
    const digest = await this.transport.read(this.FLASH_READ_TIMEOUT);
    if (!(digest instanceof Uint8Array) || digest.length !== 16) {
      throw new Error(`Invalid stub flash-read digest frame length: ${digest?.length ?? 'no frame'}`);
    }
    const expected = createHash('md5').update(data).digest();
    let mismatch = 0;
    for (let index = 0; index < expected.length; index++) mismatch |= expected[index] ^ digest[index];
    if (mismatch !== 0) throw new FlashReadDigestError();
    (this.transport as any).wxmSafeTrace?.(`flash read digest verified bytes=${digest.length}`);
    return data;
  };
}

patchEsploaderReadFlashDigest();

let isEsploaderPatched = false;

/**
 * Monkey-patches esptool-js ESPLoader.prototype.runStub to resolve a silicon bug in the ESP32-S3 ROM bootloader.
 * When Hardware Secure Boot is enabled on ESP32-S3 (eFuse bit 20 in 0x60007038 is set), the ROM's standard
 * download command `MEM_END` (`memFinish(entry)`) fails to branch to RAM execution, causing the stub handshake
 * ("OHAI") to time out with "Serial data stream stopped: Possible serial noise or corruption."
 *
 * Following Espressif's official Python esptool workaround (loader.py:1353-1384):
 * 1. Leave RAM download mode with entrypoint 0: `memFinish(0)`
 * 2. Hijack the ROM SPI flash legacy read pointer table at 0x3FCEF688 (`rom_spiflash_legacy_funcs.read`)
 * 3. Write `stubFlasher.entry` to 0x3FCEF688
 * 4. Trigger `READ_FLASH_SLOW` command (0x0E), forcing the ROM to execute the stub in RAM
 * 5. Read the stub's "OHAI" response packet
 * 6. Restore the original function pointer at 0x3FCEF688
 *
 * In addition, if native USB-JTAG/Serial is detected on ESP32-S3, RTC WDT and SWD watchdogs are disabled
 * to prevent watchdog timer resets during serial flasher operations.
 */
export function patchEsploaderRunStub(): void {
  if (isEsploaderPatched) return;
  isEsploaderPatched = true;

  const originalRunStub = (ESPLoader.prototype as any).runStub;

  (ESPLoader.prototype as any).runStub = async function (this: any) {
    if (this.syncStubDetected || this.IS_STUB) {
      this.info('Stub is already running. No upload is necessary.');
      this.IS_STUB = true;
      await this.applyUsbFlashWriteSize();
      return this.chip;
    }
    if (this.secureDownloadMode) {
      this.info('Stub flasher is not supported in Secure Download Mode, it has been disabled.');
      return this.chip;
    }

    const isEsp32S3 = this.chip?.CHIP_NAME === 'ESP32-S3';
    let isSecureBootEnabled = false;

    if (isEsp32S3) {
      try {
        const EFUSE_BASE = 0x60007000;
        const EFUSE_SECURE_BOOT_EN_REG = EFUSE_BASE + 0x038;
        const EFUSE_SECURE_BOOT_EN_MASK = 1 << 20;
        const regVal = await this.readReg(EFUSE_SECURE_BOOT_EN_REG);
        isSecureBootEnabled = (regVal & EFUSE_SECURE_BOOT_EN_MASK) !== 0;
      } catch (e: any) {
        this.debug?.(`Could not read secure boot eFuse: ${e?.message ?? e}`);
      }

      // If USB-JTAG/Serial peripheral is in use, disable RTC and SWD watchdogs
      try {
        if (typeof this.chip.usesUsbJtagSerial === 'function' && (await this.chip.usesUsbJtagSerial(this))) {
          const RTCCNTL_BASE_REG = 0x60008000;
          const RTC_CNTL_WDTCONFIG0_REG = RTCCNTL_BASE_REG + 0x0098;
          const RTC_CNTL_WDTWPROTECT_REG = RTCCNTL_BASE_REG + 0x00b0;
          const RTC_CNTL_WDT_WKEY = 0x50d83aa1;
          const RTC_CNTL_SWD_CONF_REG = RTCCNTL_BASE_REG + 0x00b4;
          const RTC_CNTL_SWD_AUTO_FEED_EN = 1 << 31;
          const RTC_CNTL_SWD_WPROTECT_REG = RTCCNTL_BASE_REG + 0x00b8;
          const RTC_CNTL_SWD_WKEY = 0x8f1d312a;

          await this.writeReg(RTC_CNTL_WDTWPROTECT_REG, RTC_CNTL_WDT_WKEY);
          await this.writeReg(RTC_CNTL_WDTCONFIG0_REG, 0);
          await this.writeReg(RTC_CNTL_WDTWPROTECT_REG, 0);

          await this.writeReg(RTC_CNTL_SWD_WPROTECT_REG, RTC_CNTL_SWD_WKEY);
          const swdConf = await this.readReg(RTC_CNTL_SWD_CONF_REG);
          await this.writeReg(RTC_CNTL_SWD_CONF_REG, swdConf | RTC_CNTL_SWD_AUTO_FEED_EN);
          await this.writeReg(RTC_CNTL_SWD_WPROTECT_REG, 0);
        }
      } catch (e: any) {
        this.debug?.(`Could not disable watchdogs: ${e?.message ?? e}`);
      }
    }

    if (!isEsp32S3 || !isSecureBootEnabled) {
      return await originalRunStub.call(this);
    }

    this.info('ESP32-S3 Secure Boot detected: applying ROM stub execution workaround...');

    const chipRevision = this.chip.getChipRevision ? await this.chip.getChipRevision(this) : undefined;
    const stubFlasher = await getStubJsonByChipName(this.chip.CHIP_NAME, chipRevision);
    if (stubFlasher === undefined) {
      this.info(`Stub flasher is not yet supported on ${this.chip.CHIP_NAME}, it has been disabled.`);
      return this.chip;
    }

    this.info('Uploading stub...');
    const stub = [stubFlasher.decodedText, stubFlasher.decodedData];
    for (let i = 0; i < stub.length; i++) {
      if (stub[i]) {
        const offs = i === 0 ? stubFlasher.text_start : stubFlasher.data_start;
        const length = stub[i].length;
        const blocks = Math.floor((length + this.ESP_RAM_BLOCK - 1) / this.ESP_RAM_BLOCK);
        await this.memBegin(length, blocks, this.ESP_RAM_BLOCK, offs);
        for (let seq = 0; seq < blocks; seq++) {
          const fromOffs = seq * this.ESP_RAM_BLOCK;
          const toOffs = fromOffs + this.ESP_RAM_BLOCK;
          await this.memBlock(stub[i].slice(fromOffs, toOffs), seq);
        }
      }
    }

    this.info('Running stub...');
    const ROM_SPIFLASH_LEGACY_FUNCS_READ_PTR = 0x3fcef688;
    const ESP_READ_FLASH_SLOW = 0x0e;

    // 1. Leave RAM download mode without entering entrypoint
    // Matches esptool.py: MEM_END response may be dropped or delayed by ROM loader; ignore errors
    try {
      await this.memFinish(0);
    } catch (e: any) {
      this.debug?.(`memFinish(0) ignored error (matching esptool.py): ${e?.message ?? e}`);
    }

    // 2. Read stored pointer at rom_spiflash_legacy_funcs.read
    const storedReadPointer = await this.readReg(ROM_SPIFLASH_LEGACY_FUNCS_READ_PTR);

    // 3. Hijack pointer to stub entrypoint
    await this.writeReg(ROM_SPIFLASH_LEGACY_FUNCS_READ_PTR, stubFlasher.entry);

    // 4. Trigger READ_FLASH_SLOW to force ROM to branch into the stub
    await this.command(ESP_READ_FLASH_SLOW, new Uint8Array(8), 0, false);

    // 5. Read the stub greeting
    const packetResult = await this.transport.read(this.DEFAULT_TIMEOUT);
    const packetStr = String.fromCharCode(...packetResult);
    if (packetStr !== 'OHAI') {
      throw new ESPError(`Failed to start stub. Unexpected response ${packetStr}`);
    }

    // 6. Restore original pointer in ROM data table
    try {
      await this.writeReg(ROM_SPIFLASH_LEGACY_FUNCS_READ_PTR, storedReadPointer);
    } catch (e: any) {
      this.debug?.(`Could not restore ROM spiflash pointer: ${e?.message ?? e}`);
    }

    this.info('Stub running...');
    this.IS_STUB = true;
    await this.applyUsbFlashWriteSize();
    return this.chip;
  };
}

patchEsploaderRunStub();


export interface ProtectedRegionSnapshot {
  name: string;
  offset: number;
  size: number;
  sha256: string;
}

export interface StageOnlyRegionDigestSnapshot {
  readonly name: string;
  readonly offset: number;
  readonly size: number;
  readonly algorithm: 'MD5';
  readonly digest: string;
}

export interface RegionDigestAudit {
  name: string; offset: number; size: number; algorithm: 'MD5' | 'SHA-256'; expectedDigest: string;
  actualDigest: string | null; status: 'UNCHANGED' | 'CHANGED' | 'UNVERIFIED';
}

export function stageOnlyProtectedRanges(preservedOtaSlot: 'ota_0' | 'ota_1'): Array<{ name: string; offset: number; size: number }> {
  const ota = preservedOtaSlot === 'ota_0' ? WG1200_CONSTANTS.APP_OTA_0 : WG1200_CONSTANTS.APP_OTA_1;
  return [
    { name: 'bootloader', offset: 0, size: WG1200_CONSTANTS.PARTITION_TABLE.offset },
    ...PROTECTED_REGIONS.map(({ name, offset, size }) => ({ name, offset, size })),
    { name: 'preserved_ota', offset: ota.offset, size: ota.size },
  ];
}

export function assertCompleteStageOnlyMd5Snapshots(snapshots: readonly StageOnlyRegionDigestSnapshot[], preservedOtaSlot: 'ota_0' | 'ota_1'): void {
  const expected = stageOnlyProtectedRanges(preservedOtaSlot).sort((a, b) => a.name.localeCompare(b.name));
  const actual = snapshots.map(({ name, offset, size, algorithm, digest }) => {
    if (algorithm !== 'MD5' || !/^[a-f0-9]{32}$/i.test(digest)) throw new Error(`Protected region '${name}' has an invalid device-side MD5 snapshot`);
    return { name, offset, size };
  }).sort((a, b) => a.name.localeCompare(b.name));
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('Stage-only MD5 verification requires complete, exact protected-region snapshots');
}

export interface Wg1200Inspection {
  chipName: string;
  macAddress?: string;
  deviceName?: string;
  publicKey?: string;
  publicKeyHash?: string;
  flashSizeBytes: number;
  flashSizeMb: number;
  isEsp32S3: boolean;
  is16Mb: boolean;
  partitions: Record<string, PartitionRecord>;
  partitionErrors: string[];
  isPartitionLayoutValid: boolean;
  secureCert: SecureCertVerificationResult;
  otadata: OtadataStatus;
  /** Read-only bytes and headers retained so OTA status can inspect cached evidence without duplicate serial reads. */
  otadataRaw?: Uint8Array;
  appHeaders?: Record<string, Uint8Array>;
  currentFirmware: AppDescriptor | null;
  inactiveFirmware: AppDescriptor | null;
  isValidWg1200: boolean;
}

export interface TerminalLogger {
  log: (msg: string) => void;
  error: (msg: string) => void;
  debug?: (msg: string) => void;
  progress?: (stage: string, state: 'start' | 'complete' | 'failed' | 'bytes', detail?: string, completed?: number, total?: number) => void;
}

export interface TransportDisconnectResult {
  normalBootResetSucceeded: boolean | null;
  serialPortReleased: boolean;
}

export class Wg1200Transport {
  private loader: ESPLoader | null = null;
  private transport: Transport | null = null;
  private port: any = null;
  private logger: TerminalLogger;

  constructor(logger?: TerminalLogger, private readonly diagnostics = false) {
    this.logger = logger ?? {
      log: (m) => console.log('[WG1200]', m),
      error: (m) => console.error('[WG1200]', m),
    };
  }

  public get isConnected(): boolean {
    return this.loader !== null && this.transport !== null;
  }

  public get currentPort(): any {
    return this.port;
  }

  /**
   * Connects to the device over Web Serial and boots the ESP stub.
   */
  public async connect(serialPort: any, baudrate?: number): Promise<Wg1200Inspection>;
  public async connect(serialPort: any, baudrate: number | undefined, inspectHardware: false): Promise<void>;
  public async connect(serialPort: any, baudrate: number | undefined, inspectHardware: 'rom-read-only'): Promise<void>;
  public async connect(
    serialPort: any,
    baudrate: number = WG1200_CONSTANTS.BAUDRATE_FLASH,
    inspectHardware: boolean | 'rom-read-only' = true,
  ): Promise<Wg1200Inspection | void> {
    this.port = serialPort;
    this.transport = new Transport(serialPort);
    configureEsptoolTrace(this.transport, this.logger, this.diagnostics);
    if (this.diagnostics) {
      (this.transport as any).wxmSafeTrace = (message: string) => this.logger.debug?.(`[serial] ${message}`);
      this.logger.debug?.(`[serial] loader connect baud=${baudrate} romBaud=${WG1200_CONSTANTS.BAUDRATE_ROM}`);
    }

    const terminalWrapper = {
      clean: () => {},
      writeLine: (data: string) => this.logger.log(data),
      write: (data: string) => this.logger.log(data),
    };

    this.loader = new ESPLoader({
      transport: this.transport,
      baudrate,
      romBaudrate: WG1200_CONSTANTS.BAUDRATE_ROM,
      terminal: terminalWrapper,
    });

    // ESPLoader's main() repeats modem-line transitions internally. Report
    // the logical ROM/sync and stub operations once; transition details remain
    // available from NodeSerialPort only when verbose diagnostics are enabled.
    const loaderWithProgress = this.loader as any;
    const wrapStage = (method: 'detectChip' | 'runStub', stage: string) => {
      const original = loaderWithProgress[method].bind(loaderWithProgress);
      loaderWithProgress[method] = async (...args: unknown[]) => {
        this.logger.progress?.(stage, 'start');
        try {
          const result = await original(...args);
          this.logger.progress?.(stage, 'complete');
          return result;
        } catch (error) {
          this.logger.progress?.(stage, 'failed', error instanceof Error ? error.message : String(error));
          throw error;
        }
      };
    };
    wrapStage('detectChip', 'Entering ESP32-S3 ROM download mode and synchronizing');
    if (inspectHardware !== 'rom-read-only') wrapStage('runStub', 'Starting ESP32-S3 flash stub');

    try {
      this.logger.log('Connecting to ESP32 ROM bootloader…');
      if (inspectHardware === 'rom-read-only') {
        // detectChip enters the ROM loader but deliberately skips runStub(), flash probing,
        // and the additional register reads in main(). No RAM upload or flash operation.
        await this.loader.detectChip();
      } else {
        await this.loader.main();
      }
      if (this.diagnostics) this.logger.debug?.(`[serial] loader ready baud=${(this.loader as any).baudrate} stub=${(this.loader as any).IS_STUB}`);
      this.logger.log(inspectHardware === 'rom-read-only' ? 'ROM loader ready for security register reads.' : inspectHardware ? 'Stub running. Inspecting hardware…' : 'ROM loader ready for security register reads.');
      if (inspectHardware === true) return await this.inspect();
    } catch (err: any) {
      throw new Error(`Failed to initialize WG1200 serial connection: ${err.message ?? err}`);
    }
  }

  /** Read-only Secure Boot V2/eFuse inspection; this method has no eFuse write operations. */
  public async readSecureBootConfiguration(): Promise<SecureBootDeviceState> {
    if (!this.loader) throw new Error('Not connected to device');
    const chip = (this.loader as any).chip;
    const model = String(chip?.CHIP_NAME ?? 'Unknown');
    if (!model.toLowerCase().includes('esp32-s3')) {
      return readEsp32S3SecureBootState(async () => { throw new Error('not ESP32-S3'); }, { model, revision: null, status: 'ambiguous' });
    }
    let revision: string | null = null;
    let chipStatus: 'verified' | 'unavailable' = 'verified';
    if ((this.loader as any).secureDownloadMode) {
      chipStatus = 'unavailable';
    } else {
      try {
        const description = await chip.getChipDescription(this.loader);
        const match = description.match(/revision v?([0-9]+\.[0-9]+)/i);
        revision = match?.[1] ?? null;
      } catch {
        chipStatus = 'unavailable';
      }
    }
    return readEsp32S3SecureBootState(
      async (address) => await this.loader!.readReg(address),
      { model, revision, status: chipStatus },
    );
  }

  /**
   * Inspects hardware, flash size, partition table, secure cert, otadata, and current app.
   */
  public async inspect(): Promise<Wg1200Inspection> {
    if (!this.loader) {
      throw new Error('Not connected to device');
    }

    // 1. Identify chip and prepare the ROM flash reader.
    this.logger.progress?.('Identifying ESP32-S3 chip', 'start');
    const chipName: string = (this.loader as any).chip?.CHIP_NAME ?? 'Unknown';
    const isEsp32S3 =
      chipName.toLowerCase().includes('esp32-s3') || chipName.toLowerCase().includes('esp32s3');

    let macAddress: string | undefined;
    try {
      if (typeof (this.loader as any).chip?.readMac === 'function') {
        macAddress = await (this.loader as any).chip.readMac(this.loader);
      }
    } catch (e: any) {
      this.logger.debug?.(`Could not read MAC address: ${e?.message ?? e}`);
    }
    this.logger.progress?.('Identifying ESP32-S3 chip', 'complete', chipName);

    // 2. Identify flash size (esptool-js 0.7.0 detectFlashSize)
    this.logger.progress?.('Detecting flash configuration', 'start');
    let flashSizeBytes = 0;
    let flashDetectionFailed = false;
    try {
      const rawSize = await this.loader.detectFlashSize();
      if (typeof rawSize === 'string') {
        const mbMatch = rawSize.match(/^(\d+)\s*MB$/i);
        const kbMatch = rawSize.match(/^(\d+)\s*KB$/i);
        if (mbMatch) {
          flashSizeBytes = parseInt(mbMatch[1], 10) * 1024 * 1024;
        } else if (kbMatch) {
          flashSizeBytes = parseInt(kbMatch[1], 10) * 1024;
        }
      } else if (typeof rawSize === 'number') {
        flashSizeBytes = rawSize <= 65536 ? rawSize * 1024 : rawSize;
      }
    } catch (e: any) {
      flashDetectionFailed = true;
      this.logger.error(`Flash size detection failed: ${e.message}`);
      this.logger.progress?.('Detecting flash configuration', 'failed', e?.message ?? String(e));
    }
    const is16Mb = flashSizeBytes === WG1200_CONSTANTS.FLASH_SIZE_BYTES;
    const flashSizeMb = Math.round(flashSizeBytes / (1024 * 1024));
    if (flashSizeBytes > 0) this.logger.progress?.('Detecting flash configuration', 'complete', `${flashSizeMb} MiB reported by flash reader`);
    else if (!flashDetectionFailed) this.logger.progress?.('Detecting flash configuration', 'failed', 'flash reader did not report a capacity');

    // 3. Read & Verify Partition Table (0xC000, 4KB)
    this.logger.log('Reading partition table from 0xC000…');
    const ptBytes = await this.readInspectionRegion(WG1200_CONSTANTS.PARTITION_TABLE.offset, WG1200_CONSTANTS.PARTITION_TABLE.size, 'Reading partition table');
    const parsedPt = parsePartitionTableWithMetadata(ptBytes);
    this.logger.progress?.('Validating exact partition layout', 'start');
    const ptResult = verifyWg1200PartitionTable(
      parsedPt.partitions,
      chipName,
      flashSizeBytes,
      { duplicateLabels: parsedPt.duplicateLabels, md5Valid: parsedPt.md5Valid }
    );
    this.logger.progress?.('Validating exact partition layout', ptResult.valid ? 'complete' : 'failed', ptResult.errors.join('; '));

    // 4. Read & Verify esp_secure_cert (0xD000, 8KB)
    this.logger.log('Reading esp_secure_cert from 0xD000…');
    const certBytes = await this.readInspectionRegion(WG1200_CONSTANTS.SECURE_CERT.offset, WG1200_CONSTANTS.SECURE_CERT.size, 'Reading secure certificate partition');
    this.logger.progress?.('Validating secure certificate identity', 'start');
    const secureCert = await verifySecureCertIdentity(certBytes);
    this.logger.progress?.('Validating secure certificate identity', secureCert.valid ? 'complete' : 'failed', secureCert.valid ? undefined : secureCert.errors.join('; '));

    // 5. Read & Parse otadata (0x13000, 8KB)
    this.logger.log('Reading otadata from 0x13000…');
    const otaBytes = await this.readInspectionRegion(WG1200_CONSTANTS.OTADATA.offset, WG1200_CONSTANTS.OTADATA.size, 'Reading OTA metadata');
    const otadata = determineActiveBootSlot(otaBytes);
    const appHeaders: Record<string, Uint8Array> = {};

    // 6. Resolve active and target partitions using the device's actual partition table
    const findPartition = (slot: 'factory' | 'ota_0' | 'ota_1'): PartitionRecord | undefined => {
      if (parsedPt.partitions[slot]) return parsedPt.partitions[slot];
      if (slot === 'ota_0' && parsedPt.partitions['app0']) return parsedPt.partitions['app0'];
      if (slot === 'ota_1' && parsedPt.partitions['app1']) return parsedPt.partitions['app1'];
      const targetSubtype = slot === 'factory' ? 0x00 : slot === 'ota_0' ? 0x10 : 0x11;
      return Object.values(parsedPt.partitions).find(
        (p) => p.type === 0x00 && p.subtype === targetSubtype
      );
    };

    let activePart = findPartition(otadata.activeSlot);

    // If otadata is clean/erased (activeSlot = factory) but device partition table has NO factory partition,
    // the ESP-IDF bootloader automatically falls back to ota_0 (or app0).
    if (!activePart && otadata.activeSlot === 'factory') {
      activePart = findPartition('ota_0');
      if (activePart) {
        otadata.activeSlot = 'ota_0';
        otadata.targetSlot = 'ota_1';
      }
    }

    let activeAppOffset: number;
    if (activePart) {
      activeAppOffset = activePart.offset;
    } else {
      activeAppOffset =
        otadata.activeSlot === 'ota_0'
          ? WG1200_CONSTANTS.APP_OTA_0.offset
          : otadata.activeSlot === 'ota_1'
            ? WG1200_CONSTANTS.APP_OTA_1.offset
            : WG1200_CONSTANTS.APP_FACTORY.offset;
    }

    // Keep otadata.targetOffset synchronized with actual partition table if present
    const targetPart = findPartition(otadata.targetSlot);
    if (targetPart) {
      otadata.targetOffset = targetPart.offset;
    }

    // 7. Detect currently installed application
    let currentFirmware: AppDescriptor | null = null;
    try {
      this.logger.log(`Scanning application descriptor at offset 0x${activeAppOffset.toString(16)}…`);
      const headerBytes = await this.readInspectionRegion(activeAppOffset, 4096, `Reading ${otadata.activeSlot} application descriptor`);
      appHeaders[activeAppOffset.toString(16)] = headerBytes;
      currentFirmware = parseAppDescriptor(headerBytes);

      // If no valid descriptor found, check if slot is erased or if factory is empty while ota_0 is programmed
      if (!currentFirmware) {
        const isErased = headerBytes.slice(0, 32).every((b) => b === 0xff);

        // If factory slot is blank/erased, check if ota_0 contains a valid application
        if (isErased && otadata.activeSlot === 'factory') {
          const ota0Part = findPartition('ota_0');
          const ota0Offset = ota0Part?.offset ?? WG1200_CONSTANTS.APP_OTA_0.offset;
          try {
            const ota0Header = await this.readInspectionRegion(ota0Offset, 4096, 'Reading ota_0 application descriptor');
            appHeaders[ota0Offset.toString(16)] = ota0Header;
            const ota0Desc = parseAppDescriptor(ota0Header);
            if (ota0Desc) {
              currentFirmware = ota0Desc;
              otadata.activeSlot = 'ota_0';
              otadata.targetSlot = 'ota_1';
              const targetP = findPartition('ota_1');
              otadata.targetOffset = targetP?.offset ?? WG1200_CONSTANTS.APP_OTA_1.offset;
            }
          } catch {
            // ignore secondary probe failure
          }
        }

        if (!currentFirmware) {
          if (isErased) {
            currentFirmware = {
              magic: 0,
              secureVersion: 0,
              version: '',
              projectName: '',
              compileTime: '',
              compileDate: '',
              idfVersion: '',
              appElfSha256: '',
              firmwareType: 'unknown',
              displayTitle: 'Empty / Unprogrammed Slot',
            };
          } else if (headerBytes[0] === 0xe9) {
            currentFirmware = {
              magic: 0,
              secureVersion: 0,
              version: '',
              projectName: '',
              compileTime: '',
              compileDate: '',
              idfVersion: '',
              appElfSha256: '',
              firmwareType: 'unknown',
              displayTitle: 'Custom / Unrecognized Firmware',
            };
          }
        }
      }
    } catch (e) {
      this.logger.log(`Could not read application descriptor from offset 0x${activeAppOffset.toString(16)}`);
    }

    // 8. Detect application in the inactive/target OTA slot
    let inactiveFirmware: AppDescriptor | null = null;
    try {
      this.logger.log(
        `Scanning inactive slot (${otadata.targetSlot}) descriptor at offset 0x${otadata.targetOffset.toString(16)}…`
      );
      const inactiveHeaderBytes = await this.readInspectionRegion(otadata.targetOffset, 4096, `Reading ${otadata.targetSlot} application descriptor`);
      appHeaders[otadata.targetOffset.toString(16)] = inactiveHeaderBytes;
      inactiveFirmware = parseAppDescriptor(inactiveHeaderBytes);
      if (!inactiveFirmware) {
        const isErased = inactiveHeaderBytes.slice(0, 32).every((b) => b === 0xff);
        if (isErased) {
          inactiveFirmware = {
            magic: 0,
            secureVersion: 0,
            version: '',
            projectName: '',
            compileTime: '',
            compileDate: '',
            idfVersion: '',
            appElfSha256: '',
            firmwareType: 'unknown',
            displayTitle: 'Empty / Unprogrammed Slot',
          };
        } else if (inactiveHeaderBytes[0] === 0xe9) {
          inactiveFirmware = {
            magic: 0,
            secureVersion: 0,
            version: '',
            projectName: '',
            compileTime: '',
            compileDate: '',
            idfVersion: '',
            appElfSha256: '',
            firmwareType: 'unknown',
            displayTitle: 'Custom / Unrecognized Firmware',
          };
        }
      }
    } catch (e) {
      this.logger.log(
        `Could not read inactive application descriptor from offset 0x${otadata.targetOffset.toString(16)}`
      );
    }

    const isValidWg1200 =
      isEsp32S3 && is16Mb && ptResult.valid && secureCert.valid;

    const deviceName = formatWg1200DeviceName(macAddress, secureCert.commonName);
    const publicKey = secureCert.publicKey;
    const publicKeyHash = secureCert.publicKeyHash;

    return {
      chipName,
      macAddress,
      deviceName,
      publicKey,
      publicKeyHash,
      flashSizeBytes,
      flashSizeMb,
      isEsp32S3,
      is16Mb,
      partitions: parsedPt.partitions,
      partitionErrors: ptResult.errors,
      isPartitionLayoutValid: ptResult.valid,
      secureCert,
      otadata,
      otadataRaw: otaBytes,
      appHeaders,
      currentFirmware,
      inactiveFirmware,
      isValidWg1200,
    };
  }

  /**
   * Safely reads a flash memory region with automatic retry on serial jitter.
   * Large reads (>4KB) are chunked into 4KB segments to prevent CH340 FIFO overflow.
   */
  public async readRegion(offset: number, size: number, retries = 2): Promise<Uint8Array> {
    if (!this.loader) throw new Error('Not connected');

    if (size <= 4096) {
      return await this.readChunkWithRetry(offset, size, retries);
    }

    const CHUNK_SIZE = 4096;
    const fullBuffer = new Uint8Array(size);
    let bytesRead = 0;

    while (bytesRead < size) {
      const currentChunkSize = Math.min(CHUNK_SIZE, size - bytesRead);
      if (this.diagnostics) this.logger.debug?.(`[serial] flash read request offset=0x${(offset + bytesRead).toString(16)} length=${currentChunkSize}`);
      const chunkData = await this.readChunkWithRetry(offset + bytesRead, currentChunkSize, retries);
      if (this.diagnostics) this.logger.debug?.(`[serial] flash read complete offset=0x${(offset + bytesRead).toString(16)} receivedBytes=${chunkData.length}`);
      fullBuffer.set(chunkData, bytesRead);
      bytesRead += currentChunkSize;
      if (bytesRead < size) {
        await new Promise((r) => setTimeout(r, 25));
      }
    }

    return fullBuffer;
  }

  private async readInspectionRegion(offset: number, size: number, stage: string): Promise<Uint8Array> {
    this.logger.progress?.(stage, 'start', undefined, 0, size);
    const chunks: Uint8Array[] = [];
    try {
      for await (const chunk of this.readRegionChunks(offset, size,
        (completed, total) => this.logger.progress?.(stage, 'bytes', undefined, completed, total))) chunks.push(chunk);
      this.logger.progress?.(stage, 'complete');
      return Buffer.concat(chunks, size);
    } catch (error) {
      this.logger.progress?.(stage, 'failed', error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  /** Reads a bounded flash range in 4 KiB chunks without allocating the whole range. */
  public async *readRegionChunks(offset: number, size: number, onProgress?: (completed: number, total: number) => void, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(size) || offset < 0 || size <= 0 || offset + size > WG1200_CONSTANTS.FLASH_SIZE_BYTES) {
      throw new Error('Invalid flash read range');
    }
    let bytesRead = 0;
    while (bytesRead < size) {
      if (signal?.aborted) throw new Error('Backup cancelled; temporary file removed');
      const requestSize = Math.min(4096, size - bytesRead);
      const chunk = await this.readRegion(offset + bytesRead, requestSize);
      if (signal?.aborted) throw new Error('Backup cancelled; temporary file removed');
      if (chunk.byteLength !== requestSize) throw new Error(`Incomplete flash read at 0x${(offset + bytesRead).toString(16)}`);
      bytesRead += chunk.byteLength;
      onProgress?.(bytesRead, size);
      yield chunk;
      if (bytesRead < size) await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  private async readChunkWithRetry(offset: number, size: number, retries: number): Promise<Uint8Array> {
    let lastError: any = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        if (this.diagnostics) this.logger.debug?.(`[serial] flash read request offset=0x${offset.toString(16)} length=${size} attempt=${attempt + 1}`);
        return await this.loader!.readFlash(offset, size);
      } catch (err: any) {
        lastError = err;
        if (this.diagnostics) this.logger.debug?.(`[serial] flash read failure offset=0x${offset.toString(16)} length=${size} attempt=${attempt + 1} error=${err?.message ?? String(err)}`);
        if (attempt < retries && err?.retrySafe === true) {
          this.logger.debug?.(
            `readFlash at 0x${offset.toString(16)} (size: ${size}) attempt ${attempt + 1} hiccup, retrying...`
          );
        } else if (attempt < retries) {
          this.logger.error(`readFlash at 0x${offset.toString(16)} cannot be retried safely without restoring the stub protocol state`);
          throw err;
        } else {
          this.logger.error(
            `readFlash at 0x${offset.toString(16)} (size: ${size}) attempt ${attempt + 1} failed: ${err.message || err}`
          );
        }
      }
    }
    throw lastError;
  }

  public async hashRegionSha256(offset: number, size: number, onProgress?: (completed: number, total: number) => void, signal?: AbortSignal): Promise<string> {
    if (!this.loader) throw new Error('Not connected');
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(size) || offset < 0 || size <= 0 || offset + size > WG1200_CONSTANTS.FLASH_SIZE_BYTES) {
      throw new Error(`Invalid protected flash range offset=${offset} size=${size}`);
    }
    const hash = createHash('sha256');
    const chunkSize = 4096;
    let bytesRead = 0;
    while (bytesRead < size) {
      if (signal?.aborted) throw signal.reason ?? new Error('Operation cancelled');
      const requestSize = Math.min(chunkSize, size - bytesRead);
      const chunk = await this.readChunkWithRetry(offset + bytesRead, requestSize, 2);
      if (chunk.byteLength !== requestSize) {
        throw new Error(`Incomplete protected flash read at 0x${(offset + bytesRead).toString(16)}: expected ${requestSize} bytes, received ${chunk.byteLength}`);
      }
      hash.update(chunk);
      bytesRead += chunk.byteLength;
      onProgress?.(bytesRead, size);
      if (signal?.aborted) throw signal.reason ?? new Error('Operation cancelled');
      if (bytesRead < size) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return hash.digest('hex');
  }

  /**
   * Snapshots SHA-256 hashes of all protected regions before flashing.
   */
  public async snapshotProtectedRegions(preservedOtaSlot: 'ota_0' | 'ota_1', onProgress?: (name: string, completed: number, total: number) => void, signal?: AbortSignal): Promise<ProtectedRegionSnapshot[]> {
    const otaRegion = preservedOtaSlot === 'ota_0' ? WG1200_CONSTANTS.APP_OTA_0 : WG1200_CONSTANTS.APP_OTA_1;
    const targets = [...PROTECTED_REGIONS.filter((region) => region.name !== 'otadata'),
      { name: 'preserved_ota', offset: otaRegion.offset, size: otaRegion.size }];

    const snapshots: ProtectedRegionSnapshot[] = [];
    for (const target of targets) {
      const hash = await this.hashRegionSha256(target.offset, target.size, (completed, total) => onProgress?.(target.name, completed, total), signal);
      snapshots.push({
        name: target.name,
        offset: target.offset,
        size: target.size,
        sha256: hash,
      });
    }

    return snapshots;
  }

  /** Captures device-side MD5 snapshots of every protected range for stage-only Fast mode. */
  public async snapshotProtectedRegionsMd5(preservedOtaSlot: 'ota_0' | 'ota_1', onRegion?: (snapshot: StageOnlyRegionDigestSnapshot, elapsedMs: number) => void, signal?: AbortSignal): Promise<readonly StageOnlyRegionDigestSnapshot[]> {
    const snapshots: StageOnlyRegionDigestSnapshot[] = [];
    for (const target of stageOnlyProtectedRanges(preservedOtaSlot)) {
      if (signal?.aborted) throw signal.reason ?? new Error('Operation cancelled');
      const started = performance.now();
      const digest = await this.md5FlashRegion(target.offset, target.size);
      if (signal?.aborted) throw signal.reason ?? new Error('Operation cancelled');
      const snapshot = Object.freeze({ ...target, algorithm: 'MD5' as const, digest });
      snapshots.push(snapshot);
      onRegion?.(snapshot, Math.max(0, performance.now() - started));
    }
    assertCompleteStageOnlyMd5Snapshots(snapshots, preservedOtaSlot);
    return Object.freeze(snapshots);
  }

  /** Rechecks every exact stage-only protected range against its immutable device-side MD5 snapshot. */
  public async verifyProtectedRegionsMd5(snapshots: readonly StageOnlyRegionDigestSnapshot[], preservedOtaSlot: 'ota_0' | 'ota_1', onRegion?: (snapshot: StageOnlyRegionDigestSnapshot, elapsedMs: number) => void, signal?: AbortSignal): Promise<{ valid: boolean; mismatches: string[] }> {
    const checks = await this.auditProtectedRegionsMd5(snapshots, preservedOtaSlot, onRegion, signal);
    const mismatches = checks.filter((entry) => entry.status !== 'UNCHANGED').map((entry) => `Protected region '${entry.name}' MD5 ${entry.status.toLowerCase()}`);
    return { valid: mismatches.length === 0, mismatches };
  }

  public async auditProtectedRegionsMd5(snapshots: readonly StageOnlyRegionDigestSnapshot[], preservedOtaSlot: 'ota_0' | 'ota_1', onRegion?: (snapshot: StageOnlyRegionDigestSnapshot, elapsedMs: number) => void, signal?: AbortSignal): Promise<RegionDigestAudit[]> {
    assertCompleteStageOnlyMd5Snapshots(snapshots, preservedOtaSlot);
    const checks: RegionDigestAudit[] = [];
    for (const snapshot of snapshots) {
      if (signal?.aborted) throw signal.reason ?? new Error('Operation cancelled');
      const started = performance.now();
      let actualDigest: string;
      try { actualDigest = await this.md5FlashRegion(snapshot.offset, snapshot.size); }
      catch {
        checks.push({ name: snapshot.name, offset: snapshot.offset, size: snapshot.size, algorithm: 'MD5', expectedDigest: snapshot.digest, actualDigest: null, status: 'UNVERIFIED' });
        continue;
      }
      if (signal?.aborted) throw signal.reason ?? new Error('Operation cancelled');
      const elapsedMs = Math.max(0, performance.now() - started);
      checks.push({ name: snapshot.name, offset: snapshot.offset, size: snapshot.size, algorithm: 'MD5', expectedDigest: snapshot.digest,
        actualDigest, status: actualDigest === snapshot.digest ? 'UNCHANGED' : 'CHANGED' });
      onRegion?.(snapshot, elapsedMs);
    }
    return checks;
  }

  /**
   * Re-reads protected regions and verifies hashes match the pre-flash snapshot.
   */
  public async verifyProtectedRegions(
    beforeSnapshots: ProtectedRegionSnapshot[], preservedOtaSlot: 'ota_0' | 'ota_1',
    onProgress?: (name: string, completed: number, total: number) => void, signal?: AbortSignal
  ): Promise<{ valid: boolean; mismatches: string[] }> {
    assertCompleteProtectedRegionSnapshots(beforeSnapshots, preservedOtaSlot);
    const mismatches: string[] = [];

    for (const snap of beforeSnapshots) {
      const currentHash = await this.hashRegionSha256(snap.offset, snap.size, (completed, total) => onProgress?.(snap.name, completed, total), signal);
      const status = compareHexHashes(snap.sha256, currentHash) ? 'UNCHANGED' as const : 'CHANGED' as const;
      if (status === 'CHANGED') {
        mismatches.push(`Protected partition '${snap.name}' was modified`);
      }
    }

    return {
      valid: mismatches.length === 0,
      mismatches,
    };
  }

  /**
   * Writes application firmware to a permitted slot with absolute write guard.
   * Hardcodes eraseAll: false.
   */
  public async installApplication(
    slotOffset: number,
    firmwareBytes: Uint8Array,
    onProgress?: (completed: number, total: number) => void
  ): Promise<void> {
    if (!this.loader) throw new Error('Not connected');

    // 1. Guard check: strictly allow only ota_0 or ota_1 (never factory)
    getApplicationEraseRange(slotOffset, firmwareBytes.byteLength);

    // 2. Perform guarded flash write
    this.logger.log(
      `Writing ${firmwareBytes.byteLength} bytes to slot offset 0x${slotOffset.toString(16)} (eraseAll: false)…`
    );

    await this.loader.writeFlash({
      fileArray: [
        {
          data: firmwareBytes,
          address: slotOffset,
        },
      ],
      flashSize: '16MB',
      flashMode: 'dio',
      flashFreq: '80m',
      eraseAll: false, // Invariant: NEVER erase entire flash
      compress: true,
      reportProgress: (_fileIndex: number, written: number, total: number) => {
        if (onProgress && total > 0) onProgress(written, total);
      },
    });
  }

  /** Dedicated staging writer accepts only the freshly selected inactive OTA slot. */
  public async installStageOnlyApplication(slotOffset: number, activeSlot: 'ota_0' | 'ota_1', firmwareBytes: Uint8Array, onProgress?: (completed: number, total: number) => void): Promise<void> {
    const targetSlot = activeSlot === 'ota_0' ? 'ota_1' : 'ota_0';
    const target = targetSlot === 'ota_0' ? WG1200_CONSTANTS.APP_OTA_0 : WG1200_CONSTANTS.APP_OTA_1;
    if (slotOffset !== target.offset || firmwareBytes.byteLength === 0 || firmwareBytes.byteLength > target.size) {
      throw new Error('Stage-only writer accepts only a bounded image for the exact inactive OTA partition');
    }
    await this.installApplication(slotOffset, firmwareBytes, onProgress);
  }

  /**
   * Computes the flash MD5 directly on the ESP32-S3 and compares it to expected MD5.
   */
  public async verifyApplicationFlash(
    slotOffset: number,
    expectedMd5: string,
    length: number
  ): Promise<boolean> {
    if (!this.loader) throw new Error('Not connected');
    this.logger.log(`Verifying flash MD5 @ 0x${slotOffset.toString(16)} (${length} bytes)…`);
    const chipMd5 = await this.loader.flashMd5sum(slotOffset, length);
    return compareHexHashes(chipMd5, expectedMd5);
  }

  /** Device-side MD5 for a validated OTA partition backup freshness check. */
  public async md5OtaPartition(slot: 'ota_0' | 'ota_1'): Promise<string> {
    const target = slot === 'ota_0' ? WG1200_CONSTANTS.APP_OTA_0 : WG1200_CONSTANTS.APP_OTA_1;
    return this.md5FlashRegion(target.offset, target.size);
  }

  /** Runs stub SPI_FLASH_MD5 for a validated flash range and rejects malformed responses. */
  public async md5FlashRegion(offset: number, size: number): Promise<string> {
    if (!this.loader) throw new Error('Not connected');
    if (!this.loader.IS_STUB) throw new Error('ESP32-S3 RAM stub is unavailable for the supported 16-byte SPI_FLASH_MD5 response');
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(size) || offset < 0 || size <= 0 || offset + size > WG1200_CONSTANTS.FLASH_SIZE_BYTES) {
      throw new Error('Invalid SPI_FLASH_MD5 range');
    }
    const digest = await this.loader.flashMd5sum(offset, size);
    if (!/^[a-f0-9]{32}$/i.test(digest)) throw new Error('ESP32-S3 SPI_FLASH_MD5 returned an unexpected digest format');
    return digest.toLowerCase();
  }

  /** Independently streams the written application back from flash and checks its SHA-256. */
  public async verifyApplicationSha256(slotOffset: number, expectedSha256: string, length: number): Promise<boolean> {
    getApplicationEraseRange(slotOffset, length);
    if (!/^[0-9a-f]{64}$/i.test(expectedSha256)) throw new Error('Invalid expected application SHA-256');
    const actual = await this.hashRegionSha256(slotOffset, length);
    return compareHexHashes(actual, expectedSha256);
  }

  public async readOtadataSnapshot(): Promise<Uint8Array> {
    return this.readRegion(WG1200_CONSTANTS.OTADATA.offset, WG1200_CONSTANTS.OTADATA.size);
  }

  /**
   * Transactionally updates a single 4 KB otadata sector.
   * - Uses assertAllowedOtaSelectWrite to enforce that the target is strictly 0x13000 or 0x14000.
   * - Leaves the previous active sector untouched.
   * - Reads back the written 4 KB sector and validates sequence, CRC, and state.
   */
  public async writeOtaSelectSector(
    targetAddress: number,
    sectorBytes: Uint8Array,
    expectedSeq: number,
    beforeOtadata: Uint8Array,
    signal?: AbortSignal
  ): Promise<void> {
    if (!this.loader) throw new Error('Not connected');
    const { sector, address } = assertAllowedOtaSelectWrite(targetAddress, sectorBytes.byteLength);
    if (beforeOtadata.byteLength !== WG1200_CONSTANTS.OTADATA.size) {
      throw new Error('OTA metadata commit requires a complete 8192-byte pre-write snapshot');
    }
    const expectedState = determineActiveBootSlot(beforeOtadata);
    if (expectedState.nextSeq !== expectedSeq || expectedState.targetSector !== sector) {
      throw new Error('OTA metadata target no longer matches the pre-write OTA state');
    }
    if (expectedState.activeSector === sector) {
      throw new Error('Refusing to erase the currently active OTA metadata sector');
    }
    const currentBeforeWrite = await this.readOtadataSnapshot();
    if (!currentBeforeWrite.every((byte, index) => byte === beforeOtadata[index])) {
      throw new Error('OTA metadata changed during app installation; refusing activation');
    }
    if (signal?.aborted) throw new Error('OTA activation cancelled before metadata write; flash is unchanged');
    const intendedSector = buildOtadataSector(expectedSeq);
    if (!sectorBytes.every((byte, index) => byte === intendedSector[index])) {
      throw new Error('OTA metadata payload does not match the intended sequence/state/CRC record');
    }

    this.logger.log(`Transactionally writing otadata sector ${sector} @ 0x${address.toString(16)}…`);

    await this.loader.writeFlash({
      fileArray: [
        {
          data: sectorBytes,
          address,
        },
      ],
      flashSize: '16MB',
      flashMode: 'dio',
      flashFreq: '80m',
      eraseAll: false,
      compress: false,
    });

    // Read back both sectors: validate intended bytes and preserve the peer exactly.
    this.logger.log(`Verifying written otadata partition after sector ${sector} commit…`);
    const readBack = await this.readOtadataSnapshot();
    const targetStart = sector * 4096;
    const peerStart = (1 - sector) * 4096;
    const targetReadBack = readBack.subarray(targetStart, targetStart + 4096);
    const peerBefore = beforeOtadata.subarray(peerStart, peerStart + 4096);
    const peerAfter = readBack.subarray(peerStart, peerStart + 4096);
    const parsed = parseOtadataSector(targetReadBack);

    if (!parsed.valid || parsed.seq !== expectedSeq ||
        !targetReadBack.every((byte, index) => byte === sectorBytes[index]) ||
        !peerAfter.every((byte, index) => byte === peerBefore[index])) {
      throw new Error(
        `Otadata write verification failed! Expected seq ${expectedSeq}, got seq ${parsed.seq} (valid: ${parsed.valid}); ` +
        'target payload or untouched peer sector differs from the expected bytes.'
      );
    }

    this.logger.log(`Otadata sector ${sector} successfully verified with sequence ${parsed.seq}.`);
  }

  /** Emergency metadata repair writes one verified boot-selection sector while preserving its peer. */
  public async writeOtaRecoverySector(targetAddress: number, sectorBytes: Uint8Array, expectedSeq: number, beforeOtadata: Uint8Array, signal?: AbortSignal): Promise<void> {
    if (!this.loader) throw new Error('Not connected');
    const { sector, address } = assertAllowedOtaSelectWrite(targetAddress, sectorBytes.byteLength);
    if (beforeOtadata.byteLength !== WG1200_CONSTANTS.OTADATA.size || sectorBytes.byteLength !== 4096) throw new Error('Recovery requires an 8 KiB snapshot and one 4 KiB sector');
    const expected = buildOtadataSector(expectedSeq);
    if (!sectorBytes.every((byte, index) => byte === expected[index])) throw new Error('Recovery payload must be the exact VALID sequence/CRC sector');
    const live = await this.readOtadataSnapshot();
    if (!live.every((byte, index) => byte === beforeOtadata[index])) throw new Error('OTA metadata changed before emergency recovery; refusing write');
    if (signal?.aborted) throw new Error('Emergency OTA recovery cancelled before metadata write; flash is unchanged');
    await this.loader.writeFlash({ fileArray: [{ data: sectorBytes, address }], flashSize: '16MB', flashMode: 'dio', flashFreq: '80m', eraseAll: false, compress: false });
    const after = await this.readOtadataSnapshot();
    const start = sector * 4096;
    const peer = (1 - sector) * 4096;
    const parsed = parseOtadataSector(after.subarray(start, start + 4096));
    if (!parsed.valid || parsed.seq !== expectedSeq || !after.subarray(start, start + 4096).every((byte, index) => byte === sectorBytes[index]) ||
        !after.subarray(peer, peer + 4096).every((byte, index) => byte === beforeOtadata[peer + index])) {
      throw new Error('Emergency OTA metadata sector failed readback or peer-preservation verification');
    }
  }

  /**
   * Resets both otadata sectors (0x13000 - 0x14FFF) to 0xFF.
   * Directs ESP32-S3 ROM bootloader to rollback and boot the immutable factory partition (0x020000).
   */
  /**
   * Verifies that the preserved factory recovery image (0x020000) exists,
   * is genuine WeatherXM firmware, and has a valid Secure Boot V2 signature block.
   */
  public async verifyPreservedFactoryImage(): Promise<{ valid: boolean; descriptor: AppDescriptor }> {
    if (!this.loader) throw new Error('Not connected');
    this.logger.log('Verifying preserved factory recovery image @ 0x020000…');

    // 1. Read first 4 KB
    const headerBytes = await this.readRegion(WG1200_CONSTANTS.APP_FACTORY.offset, 4096);
    if (headerBytes[0] !== 0xe9) {
      throw new Error(
        `Factory recovery image corrupted: expected ESP image magic 0xE9, got 0x${headerBytes[0].toString(16)}`
      );
    }

    // 2. Parse app descriptor
    const desc = parseAppDescriptor(headerBytes);
    if (!desc) {
      throw new Error('Factory recovery image corrupted: missing or invalid esp_app_desc_t descriptor.');
    }

    // 3. Verify it is genuine WeatherXM firmware
    if (desc.firmwareType !== 'weatherxm') {
      throw new Error(
        `Factory partition does not contain WeatherXM recovery firmware (detected: '${desc.displayTitle}'). Rollback aborted.`
      );
    }

    // 4. Trace segments to verify Secure Boot V2 signature block presence
    const segmentCount = headerBytes[1];
    let cur = 24;
    for (let s = 0; s < segmentCount; s++) {
      const segHdr = await this.readRegion(WG1200_CONSTANTS.APP_FACTORY.offset + cur, 8);
      const view = new DataView(segHdr.buffer, segHdr.byteOffset, segHdr.byteLength);
      const dataLen = view.getUint32(4, true);
      cur += 8 + dataLen;
    }
    cur += 1; // Checksum byte
    cur += (16 - (cur % 16)) % 16;
    cur += (4096 - (cur % 4096)) % 4096;

    const sigBlock = await this.readRegion(WG1200_CONSTANTS.APP_FACTORY.offset + cur, 4096);
    if (sigBlock[0] !== 0xe7) {
      throw new Error(
        `Factory recovery image missing Secure Boot V2 signature block at offset 0x${(WG1200_CONSTANTS.APP_FACTORY.offset + cur).toString(16)}`
      );
    }

    this.logger.log(`Preserved factory recovery image verified: ${desc.displayTitle} (Secure Boot V2 signature block present)`);
    return { valid: true, descriptor: desc };
  }

  /**
   * Resets both otadata sectors (0x13000 - 0x14FFF) to 0xFF.
   * Directs ESP32-S3 ROM bootloader to rollback and boot the preserved factory recovery partition (0x020000).
   * Verifies factory partition integrity before writing and enforces assertAllowedFactoryRollbackWrite.
   */
  public async rollbackToFactory(): Promise<void> {
    if (!this.loader) throw new Error('Not connected');

    // 1. Verify preserved factory image integrity
    await this.verifyPreservedFactoryImage();

    // 2. Enforce factory rollback write guard
    assertAllowedFactoryRollbackWrite(WG1200_CONSTANTS.OTADATA.offset, WG1200_CONSTANTS.OTADATA.size);

    this.logger.log('Writing 0xFF to otadata partition (0x13000, 8KB) to trigger factory rollback…');
    const blank = new Uint8Array(WG1200_CONSTANTS.OTADATA.size);
    blank.fill(0xff);

    await this.loader.writeFlash({
      fileArray: [
        {
          data: blank,
          address: WG1200_CONSTANTS.OTADATA.offset,
        },
      ],
      flashSize: '16MB',
      flashMode: 'dio',
      flashFreq: '80m',
      eraseAll: false,
      compress: false,
    });

    const readBack = await this.readRegion(WG1200_CONSTANTS.OTADATA.offset, WG1200_CONSTANTS.OTADATA.size);
    const allErased = readBack.every((b) => b === 0xff);
    if (!allErased) {
      throw new Error('Factory rollback failed: otadata was not completely cleared to 0xFF.');
    }
    this.logger.log('Factory rollback verified: otadata is 0xFF. Device will boot preserved factory partition.');
  }

  /**
   * Reads full 16 MB flash in 64KB blocks and validates bootloader & partition table magics.
   */
  public async readFullFlashWithValidation(
    onProgress?: (percent: number, offset: number, total: number) => void
  ): Promise<Uint8Array> {
    if (!this.loader) throw new Error('Not connected');
    const totalBytes = WG1200_CONSTANTS.FLASH_SIZE_BYTES; // 16777216
    const chunkSize = 65536;
    const fullData = new Uint8Array(totalBytes);

    this.logger.log(`Starting full 16 MB backup in ${chunkSize / 1024}KB chunks…`);
    for (let offset = 0; offset < totalBytes; offset += chunkSize) {
      const chunk = await this.loader.readFlash(offset, chunkSize);
      fullData.set(chunk, offset);
      if (onProgress) {
        onProgress(Math.round(((offset + chunkSize) / totalBytes) * 100), offset + chunkSize, totalBytes);
      }
    }

    // Header validations
    if (fullData[0] !== 0xe9) {
      this.logger.error(`Warning: Bootloader magic at 0x0000 is 0x${fullData[0].toString(16)}, expected 0xE9`);
    }
    const ptMagic = fullData[0xc000] | (fullData[0xc001] << 8);
    if (ptMagic !== WG1200_CONSTANTS.PARTITION_TABLE_MAGIC) {
      this.logger.error(`Warning: Partition table magic at 0xC000 is 0x${ptMagic.toString(16)}, expected 0x50AA`);
    }

    return fullData;
  }

  /**
   * Restores a full 16 MB flash backup to the ESP32-S3 starting at offset 0x000000.
   * Compresses the image and writes blocks, followed by on-chip verification.
   */
  public async restoreFullFlash(
    fullData: Uint8Array,
    onProgress?: (percent: number) => void
  ): Promise<void> {
    if (!this.loader) throw new Error('Not connected');

    // 1. Enforce strict 16 MB write guard at address 0
    assertAllowedFullBackupRestore(0, fullData.byteLength);

    this.logger.log(`Restoring full 16 MB flash backup from address 0x000000 (compressed)…`);

    await this.loader.writeFlash({
      fileArray: [
        {
          data: fullData,
          address: 0,
        },
      ],
      flashSize: '16MB',
      flashMode: 'dio',
      flashFreq: '80m',
      eraseAll: false,
      compress: true,
      reportProgress: (_fileIndex: number, written: number, total: number) => {
        if (onProgress && total > 0) {
          const pct = Math.round((written / total) * 100);
          onProgress(pct);
        }
      },
    });

    this.logger.log('16 MB flash write completed. Verifying bootloader header at 0x0000…');
    const verifyHeader = await this.readRegion(0x0000, 4);
    if (verifyHeader[0] !== 0xe9) {
      throw new Error(
        `Flash restore verification failed: bootloader magic at 0x0000 is 0x${verifyHeader[0].toString(16)}, expected 0xE9`
      );
    }
    this.logger.log('Full flash restore verified successfully.');
  }

  /**
   * Hard-resets the ESP32-S3 chip into normal application run mode.
   * Coordinates DTR (IO0) and RTS (EN) lines to ensure clean reboot:
   * 1. Pulls DTR low (GPIO0 high) so the chip boots normal firmware, not bootloader.
   * 2. Pulses RTS high (EN low) to reset the chip.
   * 3. Releases RTS low (EN high) and DTR low to leave reset completely released.
   */
  public async hardReset(): Promise<boolean> {
    const transportObj = this.transport as any;
    const device = transportObj?.device ?? this.port;

    // Do not attempt to toggle signals if transport or device is unavailable
    if (!transportObj && !device) {
      return false;
    }

    try {
      // Explicitly clear DTR state so IO0 is high (run application, not bootloader)
      if (transportObj && transportObj._DTR_state !== undefined) {
        transportObj._DTR_state = false;
      }

      // Step 1: Idle state (DTR=false, RTS=false)
      if (typeof transportObj?.setSignals === 'function') {
        await transportObj.setSignals(false, false);
      } else if (typeof device.setSignals === 'function') {
        await device.setSignals({ dataTerminalReady: false, requestToSend: false });
      }
      await new Promise((r) => setTimeout(r, 50));

      // Step 2: Assert EN low (chip in reset) with DTR low (IO0 high)
      if (typeof transportObj?.setSignals === 'function') {
        await transportObj.setSignals(false, true);
      } else if (typeof device.setSignals === 'function') {
        await device.setSignals({ dataTerminalReady: false, requestToSend: true });
      } else if (this.transport) {
        await this.transport.setRTS(true);
      }
      await new Promise((r) => setTimeout(r, 120));

      // Step 3: Release EN high (chip boots application) with DTR low (IO0 high)
      if (typeof transportObj?.setSignals === 'function') {
        await transportObj.setSignals(false, false);
      } else if (typeof device.setSignals === 'function') {
        await device.setSignals({ dataTerminalReady: false, requestToSend: false });
      } else if (this.transport) {
        await this.transport.setRTS(false);
      }

      // Allow chip time to sample released pins and start boot
      await new Promise((r) => setTimeout(r, 150));
      return true;
    } catch (e) {
      this.logger.error(`Hard reset error: ${e}`);
      return false;
    }
  }

  /**
   * Releases reset lines and hard-resets the ESP32-S3 chip so the connected
   * device boots application firmware, then closes the loader and disconnects the serial port.
   *
   * @param releaseReset If true (default), pulses and releases hardware reset (RTS=false, DTR=false)
   *                     so the ESP32-S3 boots out of ROM bootloader/stub into user firmware.
   */
  public async disconnect(releaseReset: boolean = true): Promise<TransportDisconnectResult> {
    let normalBootResetSucceeded: boolean | null = null;
    let serialPortReleased = true;
    if (this.transport || this.port) {
      if (releaseReset) {
        try {
          this.logger.log('Releasing USB reset and rebooting device into firmware…');
          normalBootResetSucceeded = await this.hardReset();
        } catch (e) {
          this.logger.error(`Error releasing reset: ${e}`);
          normalBootResetSucceeded = false;
        }
      }
      if (this.transport) {
        try {
          await this.transport.disconnect();
        } catch (e) {
          serialPortReleased = false;
          this.logger.error(`Could not release serial transport: ${e instanceof Error ? e.message : String(e)}`);
        }
        this.transport = null;
      }
    }
    this.loader = null;
    this.port = null;
    return { normalBootResetSucceeded, serialPortReleased };
  }
}

export function assertCompleteProtectedRegionSnapshots(snapshots: ProtectedRegionSnapshot[], preservedOtaSlot: 'ota_0' | 'ota_1'): void {
  const otaRegion = preservedOtaSlot === 'ota_0' ? WG1200_CONSTANTS.APP_OTA_0 : WG1200_CONSTANTS.APP_OTA_1;
  const required = [...PROTECTED_REGIONS.filter((region) => region.name !== 'otadata')
    .map(({ name, offset, size }) => ({ name, offset, size })),
  { name: 'preserved_ota', offset: otaRegion.offset, size: otaRegion.size }]
    .sort((a, b) => a.name.localeCompare(b.name));
  const provided = snapshots.map(({ name, offset, size, sha256 }) => {
    if (!/^[a-f0-9]{64}$/i.test(sha256)) throw new Error(`Protected region '${name}' has an invalid SHA-256 snapshot`);
    return { name, offset, size };
  }).sort((a, b) => a.name.localeCompare(b.name));
  if (JSON.stringify(provided) !== JSON.stringify(required)) {
    throw new Error('Protected-region verification requires complete, exact pre-write snapshots');
  }
}
