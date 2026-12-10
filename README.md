# WeatherXM WG1200 CLI

Independent command-line utility for inspecting, verifying and installing compatible firmware on WeatherXM WG1200 gateways without a browser. It is not an official WeatherXM utility.

Package version: **v0.1.1**, the next stable patch after the published **v0.1.0** release. The repository also retains the historical `v0.1.1-rc.1` Alpine ARM64 musl prerelease tag. The v0.1.1 release assets remain raw executables. Starting with v0.1.2, stable and pre-release releases use the same four-platform `.tar.gz` archive format described below.

## Status

The v0.1.1 CLI includes `info`, `verify`, `status`, `check`, `monitor`, `ota`, `backup`, `firmware`, `security`, and `flash` command groups. Standard device inspection enters the ESP32-S3 ROM loader, runs a RAM stub, and resets the gateway on cleanup; `security` stays in ROM and reads eFuse registers without uploading a stub or accessing flash. The ordinary `flash <firmware>` install path is hard-blocked. The separate `flash weatherxm --stage-only` path accepts an exact version from the verified firmware inventory or a signed local WeatherXM image, then freshly identifies and targets only the inactive OTA slot. It requires a fresh verified backup and interactive confirmation and never changes OTA metadata. `ota activate` and `ota restore` remain separate metadata-writing operations. See [the hardware validation ledger](docs/hardware-validation.md), [command reference](docs/command-reference.md), and [backup/recovery guide](docs/backup-recovery.md).

`ota status` defaults to `--verify-mode fast`: it validates OTA metadata and reports application identity from 4 KiB descriptor headers without reading complete 4 MiB app partitions. Fast mode does not verify full-image SHA-256 or signatures; it reports those checks as unavailable. Use `ota status --verify-mode thorough` to read both full app partitions, calculate SHA-256, inspect image boundaries and verify Secure Boot V2 signatures where signed-image evidence is present. Both modes report signature validity separately from signer trust, and neither infers anti-rollback settings or the application currently running. The JSON report includes `verificationMode`, overall `assurance`, and per-slot `imageVerification` fields; calculated hashes do not imply a match against a trusted baseline. With `--json`, the final document stays on stdout while the shared progress display remains on stderr; when stderr is a TTY it updates in place even if stdout is JSON.

`ota activate` defaults to `--verify-mode fast` and selects the exact WeatherXM 0.8.34 inventory image unless `--version <version>` or `--firmware-file <path>` explicitly selects another target baseline. The selected target image is SHA-256 checked and Secure Boot V2 signature verified; an explicit local image must also pass fresh device signer-trust checks. The recovery slot is resolved independently from its installed descriptor to a verified inventory baseline, so the two OTA slots may contain different versions. Fast mode compares each slot's exact signed-image-length on-chip MD5 with its own baseline and reads only app headers plus those digest ranges; it does not claim physical SHA-256 readback. The device-bound metadata backup must have a valid checksum and identity binding, and its exact contents must match current `otadata`; no age limit is imposed when those current-state checks succeed. `--verify-mode thorough` additionally reads both full OTA partitions and independently verifies each physical SHA-256, structure, and signature. An `UNKNOWN` signer-trust result is permitted only under the existing selected-recovery qualification; explicit `UNTRUSTED`, `REVOKED`, `INCOMPATIBLE`, invalid signature, image mismatch, or a known security-version floor violation blocks activation. Activation changes only one 4 KiB `otadata` sector after exact interactive confirmation; it does not reflash an application. After the verified transaction it releases the ROM transport without requesting a reset, reopens the port with HUPCL disabled, installs the receive reader, then performs one explicit normal-boot RTS/EN pulse. It streams the complete 15-second default capture live; `--boot-capture-seconds 30` or `60` extends observation, and `--boot-log-output <file>` saves the captured lines. The capture duration begins when EN is released. Secure Boot V2, the bootloader's loaded app offset, expected application version/startup, and optional service-health signals are reported independently. Existing health booleans are retained for compatibility; additive `boot.healthDetails` fields report `VERIFIED`, `NOT_OBSERVED`, or `FAILED`, matching sanitized evidence, and uptime when present. HTTP startup initiation is distinguished from completed startup and reachability. Missing optional-service evidence remains `NOT_OBSERVED`; it does not turn a successful firmware boot into a failure or trigger automatic rollback.

The official reference repository and exact behavior reviewed are documented in [docs/official-flasher-analysis.md](docs/official-flasher-analysis.md). The staged implementation plan is in [docs/implementation-plan.md](docs/implementation-plan.md). Safety rules are in [SAFETY.md](SAFETY.md).

## Hardware validation

The hardware ledger contains maintainer-supplied records for read-only inspection, normal boot monitoring, staging, OTA activation, and a reported 0.8.34-to-0.9.4 physical upgrade. The 0.9.4 upgrade used a development CLI; the report does not establish that the v0.1.1 release executable was run on hardware. The preserved 0.8.34 recovery image was not independently boot-tested after that upgrade, and automatic rollback remains unverified. See [the hardware validation record](docs/hardware-validation.md) and [v0.1.1 release notes](docs/release-v0.1.1.md).

Contributor workflow and safety requirements are in [AGENTS.md](AGENTS.md). Command examples and sample dual-slot output are in [EXAMPLE.md](EXAMPLE.md).

## Standalone executables

The release workflow builds a self-contained executable with the Node.js runtime, bundled CLI, and platform-specific `serialport` binding. Users do not need Node.js, npm, Bun, or the source repository to run an installed standalone executable. Firmware manifests and images are still downloaded from the configured official HTTPS catalog when a network-dependent firmware command is run.

### Supported platform matrix

| Archive | Executable inside archive | OS and architecture | Validated runtime baseline |
| --- | --- | --- | --- |
| `weatherxm-flash-macos-arm64.tar.gz` | `weatherxm-flash-macos-arm64` | macOS ARM64 (Apple Silicon) | macOS 14 build runner |
| `weatherxm-flash-linux-arm64.tar.gz` | `weatherxm-flash-linux-arm64` | Linux ARM64 glibc (Debian/Ubuntu/Raspberry Pi OS) | Ubuntu 22.04 build runner; host C/C++ runtime and `libatomic1`; 16 KiB page compatibility checked |
| `weatherxm-flash-linux-x64.tar.gz` | `weatherxm-flash-linux-x64` | Linux x64 glibc | Ubuntu 22.04 build runner |
| `weatherxm-flash-linux-arm64-musl.tar.gz` | `weatherxm-flash-linux-arm64-musl` | Alpine ARM64 musl (including compatible Home Assistant Terminal & SSH add-ons) | Alpine 3.24.3, musl 1.2.6 |

The v0.1.1 release remains unchanged and contains raw `weatherxm-flash-*` executable assets. Its historical instructions are [Raspberry Pi OS/Debian](docs/release-installation-linux-arm64.md) and [Alpine/Home Assistant](docs/alpine-home-assistant-install.md). For v0.1.2 and later, use the [archive installation guide](docs/release-installation-archives.md). Each archive contains exactly the executable named in the table; `SHA256SUMS` covers the archives.

The Linux ARM64 glibc executable is for Debian/Ubuntu systems. The musl executable is for Alpine and does not use glibc or require separately installed `libatomic` or `libstdc++`. Choose the right file with `uname -m`, `cat /etc/os-release`, and `ldd --version`; Alpine reports musl. The musl build was tested in an ARM64 Alpine 3.24.3 Docker Desktop VM on Apple Silicon. This is container runtime testing, not physical Raspberry Pi or gateway validation. The SSH add-on is containerized, so it must expose the serial device and grant the add-on process permission to open it.

Linux executables need a compatible system C/C++ runtime and `libatomic.so.1` (usually provided by the `libatomic1` package on Debian/Ubuntu). Linux users need permission to open the serial device, often through the `dialout` group; log out and back in after changing group membership. Containers must expose the serial device, commonly `/dev/ttyUSB0` or `/dev/serial/by-id/...`.

On macOS, serial adapters commonly appear as `/dev/cu.*` and `/dev/tty.*`; use the `/dev/cu.*` path for CLI connections. For example, `/dev/cu.usbserial-13210`.

### Manual installation

For v0.1.1, download the matching raw executable and `SHA256SUMS` from that release. Verify using the historical instructions below. For v0.1.2 and later, download the matching archive and `SHA256SUMS`, verify the archive before extraction, then check executable permissions and run `--version --verbose`; use the [archive installation guide](docs/release-installation-archives.md).

For the Raspberry Pi 5 install and verify commands for the v0.1.1 Linux ARM64 artifact, see [the release installation guide](docs/release-installation-linux-arm64.md).

```sh
# macOS ARM64 (verifies the one artifact you downloaded)
grep ' weatherxm-flash-macos-arm64$' SHA256SUMS | shasum -a 256 -c

# Linux ARM64
grep ' weatherxm-flash-linux-arm64$' SHA256SUMS | sha256sum -c

# Linux x64
grep ' weatherxm-flash-linux-x64$' SHA256SUMS | sha256sum -c
```

Install the verified artifact under the command name `wg1200`:

```sh
# macOS ARM64
chmod +x weatherxm-flash-macos-arm64
sudo install -m 755 weatherxm-flash-macos-arm64 /usr/local/bin/wg1200

# Linux ARM64
chmod +x weatherxm-flash-linux-arm64
sudo install -m 755 weatherxm-flash-linux-arm64 /usr/local/bin/wg1200

# Linux x64
chmod +x weatherxm-flash-linux-x64
sudo install -m 755 weatherxm-flash-linux-x64 /usr/local/bin/wg1200

wg1200 --version
wg1200 --help
```

Homebrew is not required. On Apple Silicon, Homebrew commonly adds `/opt/homebrew/bin` to `PATH`, while the commands above install to `/usr/local/bin`. Check `command -v wg1200` and `printf '%s\n' "$PATH"`; if `/usr/local/bin` is missing, add it to your shell `PATH`, or install into a directory already on `PATH` such as `/opt/homebrew/bin` or `$HOME/.local/bin` (create the latter and add it to `PATH` first).

The macOS executable is ad-hoc signed, not Developer ID signed or notarized. Do not remove quarantine attributes automatically or disable Gatekeeper. If macOS blocks the executable, first review its source and checksum; if you choose to proceed, attempt to open it, then use **System Settings → Privacy & Security → Open Anyway** to make a user-controlled exception. See [Apple's instructions for safely opening apps](https://support.apple.com/en-gb/102445).

### Optional installation script

[`scripts/install-wg1200.sh`](scripts/install-wg1200.sh) detects OS, architecture and Linux ARM64 libc, downloads the matching archive over HTTPS, verifies its archive entry in `SHA256SUMS`, checks its exact executable contents and permission, and only then installs it as `wg1200`. It requires `curl`, `tar`, and `shasum` or `sha256sum` on the target, but no Node.js/npm/Bun. This installer targets the v0.1.2+ archive format; use the historical manual instructions for v0.1.1. Set `WG1200_GITHUB_REPOSITORY` and `WG1200_RELEASE_TAG` explicitly; it has no default repository or release tag. It refuses to overwrite an existing install. Set `WG1200_INSTALL_DIR` to choose another directory.

```sh
sudo env WG1200_GITHUB_REPOSITORY='andrevza/weatherxm-cli-flasher' \
  WG1200_RELEASE_TAG='v0.1.2' WG1200_INSTALL_DIR='/usr/local/bin' \
  sh ./scripts/install-wg1200.sh
```

Manual installation remains available for users who do not want to run the script.

For a per-user install, choose a directory on your `PATH` and run the script without `sudo`:

```sh
WG1200_GITHUB_REPOSITORY='andrevza/weatherxm-cli-flasher' \
  WG1200_RELEASE_TAG='v0.1.2' WG1200_INSTALL_DIR="$HOME/.local/bin" \
  sh ./scripts/install-wg1200.sh
```

### Upgrade, uninstall, and build details

For releases from v0.1.2, use the [archive installation guide](docs/release-installation-archives.md) to verify and extract the archive before upgrading. These raw executable commands apply to direct-file installs such as historical v0.1.1:

```sh
sudo install -m 755 weatherxm-flash-macos-arm64 /usr/local/bin/wg1200
```

Choose the Linux artifact as appropriate. The optional installer deliberately stops if `/usr/local/bin/wg1200` already exists; move/remove the existing command yourself before using it. To uninstall the default installation, run `sudo rm /usr/local/bin/wg1200`.

Inspect the installed executable and its build provenance with `wg1200 --version` and `wg1200 --version --verbose`. Verbose output includes package version, build timestamp, source SHA-256, Git commit and tag, dirty-tree status, OS, architecture, and Node runtime. Tagged release builds require a clean source tree. The embedded source hash is computed over the TypeScript files in `src/`; the release workflow also publishes SHA-256 checksums for downloaded executables.

To build locally, install Node.js 26 or newer and the package dependencies, then run `npm ci` and `npm run build:standalone` on the target OS and architecture. Bun is not a substitute for Node's SEA builder. Cross-platform compilation is refused because the serial adapter includes OS-specific native code. The release workflow builds each target on a matching native runner and validates the staged executable before replacing any existing output.

## Requirements for the source build

- Node.js 20 or newer
- Linux, macOS, or Windows with a supported USB serial adapter
- Linux users need permission to open the serial device (often membership in `dialout`)

```sh
npm ci
npm run build
npm link
wg1200 --help
```

## Commands

```sh
# Identify the connected gateway and show the validated layout and OTA state
wg1200 info --port /dev/ttyUSB0

# Run identity, flash-size, partition, certificate, and OTA validation
wg1200 verify --port /dev/ttyUSB0 --baud 115200

# Show active and inactive firmware slots and OTA records
wg1200 status --port /dev/ttyUSB0 --json

# Passively monitor the device console without entering the bootloader
wg1200 monitor --port /dev/ttyUSB0 --timestamp --level info

# Reset into normal application boot and capture ROM, bootloader and app logs
wg1200 monitor --port /dev/ttyUSB0 --baud 115200 --boot --redact --timestamp --output ./wg1200-boot.log

# Check a release against the active app descriptor without changing flash
wg1200 check weatherxm --port /dev/ttyUSB0 --json

# List firmware releases from the official catalog
wg1200 firmware list

# Browse retained images offline or combine the live catalog and cache
wg1200 firmware list --cached --offline
wg1200 firmware list --all

# Select a published or retained version exactly
wg1200 firmware download weatherxm --version 0.8.34 --offline

# Inspect and verify a local image without importing it
wg1200 firmware inspect ./candidate.bin --json
wg1200 firmware verify ./candidate.bin --json

# Compare a backup offline with the verified official firmware cache
wg1200 firmware compare --backup ./ota0-backup.bin --firmware weatherxm --offline --json

# Complete inspection and then keep listening to the booted device
wg1200 info --port /dev/ttyUSB0 --monitor

# Share identifying output more safely (review before posting)
wg1200 info --port /dev/ttyUSB0 --json --redact
wg1200 status --port /dev/ttyUSB0 --redact

# Read-only diagnosis of an OTA slot against the verified official image cache
wg1200 flash diagnose --target ota_0 --port /dev/ttyUSB0 --offline --json --redact

# Inspect the ordinary installation preflight without writing (the write gate remains closed)
wg1200 flash weatherxm --port /dev/ttyUSB0 --dry-run --json --redact
```

`flash weatherxm --stage-only` without `--dry-run` writes application bytes to `ota_0` and requires the backup and exact interactive confirmation. `ota activate` and `ota restore` write one 4 KiB metadata sector and also require exact interactive confirmation. The ordinary `flash <firmware>` install path remains blocked even when `--yes`, `--force`, or `--recover` is supplied. Never treat the dry-run examples as write authorization.

Print the application version without accessing a device or the network:

```sh
wg1200 --version
wg1200 --version --verbose
wg1200 --version --verbose --json
```

The concise form prints the application name and package version. Verbose output also reports embedded build timestamp, source SHA-256, Git commit/tag and working-tree status, plus the operating system, architecture, and Node.js runtime version.

Baud defaults to 115200. Measurable operations report byte progress, throughput, and ETA; device-side digest work reports elapsed time without fabricated byte rates. `ota activate` and `ota restore` capture boot logs live for 15 seconds by default, with `--boot-capture-seconds` up to 3600 seconds. They distinguish metadata verification, Secure Boot evidence, actual loaded OTA offset, application version/startup, and optional service health. Missing optional-service or boot evidence is not guessed. `--json` emits machine-readable output on stdout while progress and diagnostics go to stderr. `--manifest URL` can point `firmware list` to another HTTPS manifest on the same origin as its firmware files.

`check <firmware>` downloads and validates the actual firmware image, inspects the gateway, then applies the same descriptor comparison policy as flash preflight. Completed checks always exit `0`, including up-to-date, update available, downgrade blocked, approval required, and incompatible firmware results. Invalid input, unavailable manifests, image-integrity failures, and device-validation errors exit nonzero. A firmware-type change is reported as incompatible/approval-required and is never described as a normal version upgrade.

`monitor` opens a receive-only serial session without creating an esptool loader or sending serial bytes. It supports `--timestamp`, `--level error|warn|info|debug|verbose`, `--output <file>`, `--raw`, and `--no-color`. The monitor sanitizes certificate/key blocks and long hex values even in raw mode. `monitor --boot` and OTA activation/restore captures use host timestamps by default and share severity/color/redaction formatting. `--boot` attaches the raw receive handler before opening the port, then holds DTR deasserted (GPIO0 released), asserts RTS for 120 ms (EN reset), and releases RTS; it keeps that same port open through ROM, bootloader, and application output until Ctrl+C. The reset sequence also waits 50 ms before asserting EN and 150 ms after release. This mapping follows the existing esptool transport convention; board-level tracing has not independently verified the WG1200 wiring. Do not infer device configuration from missing log messages. Redaction is best-effort; inspect captures before sharing. `--monitor` on a device operation starts this passive reader after the operation closes and releases its own serial connection; early boot messages can occur before that reader opens.

`--redact` masks MAC addresses and partial MAC suffixes, gateway/device and station identifiers/names (including telemetry `ws_fo_id` and station-ownership log messages), certificate common names, fingerprints and PEM blocks, public keys/hashes, serial-number fields, access tokens, MQTT credentials, device/mDNS names, and labeled location/address and IP-address fields in human-readable and JSON output, including application diagnostics and monitor output files. Embedded JSON in serial log lines is parsed and reserialized after sensitive fields are replaced. Sensitive JSON values become string placeholders (JSON `null` stays `null`); for malformed JSON-like key/value fragments, an unquoted sensitive value is replaced with `null` when the key is quoted. In monitor mode it also replaces byte rows inside recognized LoRa packet blocks and `WS PubKey`/`WS SN` identity blocks with byte counts while preserving packet headers and signal metrics. `--raw` changes monitor formatting only; it does not disable redaction. It does not alter values used internally for device identity, validation, or cryptographic checks. It preserves operational details such as chip model, firmware version, reset reason, flash size, partition layout, heap telemetry, ordinary hexadecimal addresses, and labeled public firmware SHA-256 values. Redaction uses field names and recognizable text patterns; unknown log syntax can still leak values, so it is best-effort and not a security proof. Review logs before sharing them.

Post-flash boot capture defaults to 15 seconds. Set `--boot-log-seconds 0` to skip it or a positive value up to 3600 to change the duration. `--monitor` overrides finite capture and continues until Ctrl+C. Flash, OTA metadata, and protected-partition verification are reported separately from boot evidence. Missing boot logs report `NOT OBSERVED`; `applicationHealthy` remains `not-checked` because no reliable application health probe is currently defined.

The `check --json` response is a JSON object with these stable fields:

```json
{
  "device": { "model": "WG1200", "identity": "<device name>", "identityValid": true, "chip": "ESP32-S3", "flashBytes": 16777216 },
  "otaState": { "ambiguous": false, "explanation": "<OTA state description>" },
  "installedFirmware": { "type": "weatherxm", "version": "0.8.34-g86b609b", "build": "<embedded app ELF SHA-256>" },
  "availableFirmware": { "type": "weatherxm", "version": "0.8.34-g86b609b", "build": "<embedded app ELF SHA-256>" },
  "firmwareImageSha256": "<downloaded image SHA-256>",
  "comparison": "identical",
  "updateAvailable": false,
  "flashingPermitted": false,
  "approvalRequired": false,
  "status": "up-to-date",
  "explanation": "Already installed"
}
```

`comparison` values are `identical`, `newer`, `older`, `same-version-different-build`, `different-type`, and `ambiguous`. `status` values are `up-to-date`, `update-available`, `downgrade-blocked`, `approval-required`, `incompatible-firmware`, and `security-blocked`. Existing check output's `securityEvidence` remains `unverified`; `flashingPermitted` is always false. A type change is not treated as an update.

Device inspection JSON (`info`, `status`, `verify`) and firmware check/dry-run JSON include additive `ota` and `firmwareSlots` fields. `ota.activeSlot` and `ota.inactiveSlot` are null when validated OTA metadata cannot identify an OTA slot; `nextTargetSlot` and `nextTargetOffset` are null for ambiguous metadata. `firmwareSlots.ota_0` and `.ota_1` contain `active`, `version`, `firmwareType`, `build`, and `descriptorStatus` (`valid`, `invalid`, or `unknown`). Unavailable descriptor values are JSON `null`. Check/dry-run also report `inactiveMatch` when the selected application descriptor matches the readable inactive slot descriptor; this is informational and does not change installation policy.

`security --port <path>` reports read-only Secure Boot V2 eFuse evidence. `security check weatherxm --port <path>` (or `meshtastic`) verifies the candidate image structure, digest, RSA-PSS signature, signing-key digest, eligible device key, revocation state, and security-version floor. `trust.result: TRUSTED` means those image and device trust checks pass; it does not establish application bootability or installed-bootloader OTA/rollback behavior. The result's `installation.readiness` remains `BLOCKED` while bootloader/recovery readiness and physical validation of complete protected-region preservation remain incomplete. Firmware install attempts remain rejected before any flash operation regardless of `--yes`, `--force`, or `--recover`. `--dry-run` remains read-only and reports the proposed target plus the write-block reason. See the [safety audit](docs/firmware-write-safety-audit.md) and [recovery readiness report](docs/wg1200-recovery-readiness.md).

Security-check JSON preserves the existing top-level `result`, `trust`, and `applicationBootAndRollbackEstablished` fields. It adds `installation: { readiness, reason }`; `trust.result` now represents verified image/device trust independently of unknown bootloader configuration. The top-level `result` mirrors that trust result and does not represent write readiness.

Security JSON `keyBlocks[]` includes `readDiagnostic` for digest-purpose blocks. It reports the logical slot, physical eFuse block, register base offset, eight-word read count, and a fixed failure category/word offset when relevant. It never includes raw eFuse words. A successful signature check is separate from device key trust, and the digest remains unavailable until read-only hardware revalidation succeeds.

Security JSON now also reports `flashEncryption` (`cryptCount`, odd-parity `enabled`, `disableManualEncryption`, and evidence `status`) plus `downloadMode.disableUsbOtgDownload`. These are read-only eFuse observations; unavailable data is `null`, and unknown flash-encryption or ROM write conditions fail closed. They do not override the global `BLOCKED` installation policy.

Firmware selection and persistent-cache behavior are documented in [Firmware discovery, cache, and verification](docs/firmware-management.md). The catalog is a discovery source; retained verified images and explicit local files remain inspectable after catalog changes. A valid image signature does not establish official provenance, trust by a specific gateway, compatibility, or permission to install. `firmware download`, `firmware inspect`, and `firmware verify` never authorize staging or activation.

`backup active --port <path> --output <file>` and `backup inactive --port <path> --output <file>` write the selected full 4 MiB OTA application partition and create `<file>.manifest.json`. They use the validated live OTA selection, never overwrite an existing output, and independently hash a second physical read of the partition. Active backup selects the validated active slot; inactive backup selects the validated inactive slot. The manifest records descriptor and supported signature-boundary evidence, readback status, and build provenance. Backups do not include NVS or credentials and do not prove restorability.

`backup partition <name> --port <path> --output <file>` is a separate read-only command for an explicitly named, discovered WG1200 allowlisted partition. It reads every byte, shows transfer progress, speed and ETA, computes SHA-256, then independently reads the entire partition again and compares SHA-256 before atomically finalizing the data file and `<file>.manifest.json`. Existing files are never overwritten; both files use mode `0600`. All such dumps are treated as sensitive because they may contain certificates, credentials, NVS or other device-specific data. The command requires an interactive `BACKUP <name>` confirmation and warns the operator before connecting. Protect both files and review them before sharing. These dumps are never added automatically to OTA application backups, and a backup alone does not establish a restore procedure.

`ota status --port <path> [--json] [--redact]` reads and reports the two `otadata` sectors using the ESP-IDF v5.1.2 source model, then reads both OTA app slots for descriptors and Secure Boot V2 signature/device-trust evidence. It also reports the fixed partition map, CRC/state/sequence observations, and why activation is blocked. ROM inspection can predict metadata selection but cannot query `esp_ota_get_running_partition()`; use `monitor --boot --redact --output <log>` and look for the bootloader line `Loaded app from partition at offset 0x...` to observe the slot actually selected. The reported bootloader IDF version or ROM log does not prove the precise deployed bootloader binary or Kconfig.

`ota backup --port <path> --output <file>` saves exactly `0x2000` bytes from `otadata` at `0x13000`, verifies it with an independent second physical SHA-256 read, and creates `<file>.manifest.json`. The data and manifest use mode `0600`; existing paths are never overwritten. The manifest binds the bytes to hashes of the device MAC and Secure Certificate identity. Keep these files separate from application backups. This command is read-only with respect to flash but enters the ROM/stub inspection flow and resets the gateway on cleanup. It does not implement raw restore.

`ota activate --target <ota_0|ota_1> --port <path> --metadata-backup-manifest <path> [--version <version> | --firmware-file <path>] [--dry-run]` inspects independently authenticated target and recovery images and requires a device-bound metadata backup whose checksum and exact contents match live `otadata`. Without `--dry-run`, the CLI prompts for `ACTIVATE <slot> SEQUENCE <n>` and writes exactly one 4 KiB sector at `0x13000` or `0x14000` using the ESP-IDF sequence, `ESP_OTA_IMG_VALID`, and CRC format documented in [the upstream analysis](docs/official-flasher-analysis.md). The peer sector is preserved and both sectors are read back. It then captures and prints the actual boot logs live for at least 15 seconds after reset release, reporting metadata update, Secure Boot V2, actual loaded offset, firmware version, application startup and optional health evidence separately. `--boot-capture-seconds` accepts extended 30- and 60-second captures; `--boot-log-output` optionally saves the capture and honors `--redact`. It never reflashes either application. Rollback and anti-rollback behavior remain unknown unless independently established; no automatic return is attempted. Create a new `ota backup` before each activation because a previous backup becomes stale after metadata changes.

`ota restore --port <path> --metadata-backup-manifest <path>` is a separately confirmed emergency metadata repair. It verifies the backup file, SHA-256, device identity binding, both backup metadata sectors, and that the selected recovery application still matches the approved signed image. It then derives a new sequence selecting that recovery slot and writes one 4 KiB valid record to the non-selected/bad sector first, preserving its peer. It intentionally does not replay the raw 8 KiB image: if power is interrupted after the sector write starts, a previously viable peer remains intact; if both live records are corrupt, the new record is the first valid selection record. Boot selection and application startup are reported separately, and app health remains unverified. This recovery path is also untested on physical hardware.

`firmware compare --backup <full-partition-file> --firmware weatherxm --json` compares an integrity-checked backup to the official image, using signed-image extents rather than comparing the 4 MiB partition hash to the smaller firmware file. `--offline` uses the previously verified catalog/cache. An explicit image can be compared with `--firmware-file <path> [--expected-sha256 <digest>]`; without an expected digest its provenance is unverified. Results separate image bytes from trailing partition data and do not infer an exact image match from version/build identity alone.

Long-running operations report measured completed bytes, rate, elapsed time, and ETA when the total is known. Status-only operations show their stage and elapsed time without transfer metrics. On an interactive terminal, progress updates share an output coordinator with esptool/transport diagnostics so logs clear and then resume the active line cleanly. Redirected output uses complete periodic lines with no cursor controls. `--verbose` enables detailed ROM/esptool/transport messages; `--trace-serial` includes serial diagnostics. Progress and diagnostics stay on stderr so JSON stdout remains valid, and `--redact` applies at the output boundary. Review logs before sharing because redaction cannot detect every possible sensitive value.

`flash weatherxm --stage-only` selects WeatherXM 0.8.34 by default; `--version <version>` selects another exact published or retained version, and `--firmware-file <path>` selects an explicit local signed image instead. It verifies the image before device access, then freshly inspects OTA state and targets only the unambiguous inactive OTA partition. It presents an interactive target-backup choice and still requires a verified full-partition backup; declining stops the operation. A separate exact confirmation is required before writing; it allows up to five phrase attempts, with a retry-or-cancel choice after a mistake. A failed phrase never authorizes a write, and Ctrl+C or cancellation returns the gateway to normal boot and closes the port.

Stage-only defaults to `--verify-mode fast`; select `--verify-mode thorough` to add a complete physical SHA-256 readback of the target image. Before either mode can write, it verifies source SHA-256, Secure Boot V2 signature and live device signer trust, validates the freshly selected inactive target and backup, and captures exact pre-write baselines for preserved regions. Fast uses the bundled ESP32-S3 RAM stub's `SPI_FLASH_MD5` for backup freshness and every preserved region, including bootloader, partition table, OTA metadata, active OTA, factory, SPIFFS, NVS, certificates and calibration. These device digests are routine equality checks for accidental changes, not cryptographic authentication. Unsupported or unavailable MD5 during pre-write snapshots falls back to Thorough before confirmation; a digest mismatch blocks staging. After writing, Fast checks the exact target image MD5, rechecks each preserved-region baseline with device MD5, and compares OTA metadata byte-for-byte. Thorough performs every Fast check, including the target MD5 and MD5 comparisons for every unchanged region, then adds full physical SHA-256 baselines and post-write checks for unchanged regions plus full target-image SHA-256 readback. Neither mode writes OTA metadata or activates the staged image. A target verification failure stops the transaction, preserves the target for diagnosis, audits all unchanged regions where serial access remains available, reports changed/unverified results, and attempts normal-boot cleanup. It never retries or rewrites automatically. The ordinary installation gate remains blocked.

## Recommended upgrade sequence

Use this sequence for each gateway; determine slot names from that device's live OTA state. Never assume a slot number based on another unit.

1. Inspect the gateway and its current metadata-selected firmware:

   ```sh
   wg1200 info --port /dev/ttyUSB0 --json --redact
   wg1200 verify --port /dev/ttyUSB0 --json --redact
   wg1200 ota status --port /dev/ttyUSB0 --json --redact
   ```

2. Check the selected firmware against that gateway's Secure Boot evidence, then download and authenticate the exact inventory version:

   ```sh
   wg1200 security check weatherxm --version <version> --port /dev/ttyUSB0 --json --redact
   wg1200 firmware download weatherxm --version <version>
   ```

3. Stage into the inactive OTA slot. Review the live target, backup choice, risk summary, and exact confirmation phrase:

   ```sh
   wg1200 flash weatherxm --stage-only --version <version> --port /dev/ttyUSB0 --verify-mode thorough
   ```

   Staging does not change OTA metadata or activate the image. Its Thorough mode includes a full physical SHA-256 readback. Review the result, then inspect both OTA slots:

   ```sh
   wg1200 ota status --port /dev/ttyUSB0 --verify-mode thorough --json --redact
   ```

4. Save a fresh metadata backup and dry-run activation using the target slot chosen from this gateway's status output:

   ```sh
   wg1200 ota backup --port /dev/ttyUSB0 --output ./otadata-before-activation.bin --json --redact
   wg1200 ota activate --target <ota_0-or-ota_1> --version <version> --port /dev/ttyUSB0 \
     --metadata-backup-manifest ./otadata-before-activation.bin.manifest.json \
     --verify-mode thorough --dry-run --json --redact
   ```

5. If the read-only plan is correct, repeat activation without `--dry-run` in an interactive terminal and enter the exact confirmation. Review its post-boot Secure Boot, loaded slot, and firmware startup evidence, then confirm the running firmware and services through the local REST API at `http://<gateway-address>/api/v1/info`.

Staging and activation remain separate operations. A metadata-changing activation makes its prior metadata backup stale; create a new backup before any later activation. Automatic rollback and recovery boot are not guaranteed.

## Docker

The image supports the host architecture, including Linux ARM64 systems such as Raspberry Pi. Pass the serial device through explicitly:

```sh
docker build -t weatherxm-wg1200-cli .
docker run --rm --device=/dev/ttyUSB0 weatherxm-wg1200-cli info --port /dev/ttyUSB0
docker run --rm --device=/dev/ttyUSB0 weatherxm-wg1200-cli verify --port /dev/ttyUSB0 --json
```

For hosts where the device is group-restricted, add its numeric group ID with `--group-add <gid>`. Home Assistant OS add-on and container deployments must expose the serial device to the container; device naming may be `/dev/ttyUSB0` or `/dev/serial/by-id/...`.

## Testing

```sh
npm test
npm run typecheck
npm run build
```

Tests use fixtures and mocks. They do not connect to a gateway or perform firmware writes.

## Release process

The v0.1.1 workflow built its historical raw executable assets. Future stable and pre-release tags use the same four-platform archive build, extraction, runtime and checksum validation gates and create a draft release after all four builds pass. Hardware checks are not a release dependency. The optional [`scripts/read-only-hardware-check.sh`](scripts/read-only-hardware-check.sh) remains available for a manually configured Linux ARM64 runner; it performs read-only checks and never runs `flash`. The reported 0.8.34-to-0.9.4 upgrade used a development CLI and is separately qualified in [the hardware ledger](docs/hardware-validation.md). It does not prove automatic rollback, interruption recovery, or compatibility with every gateway. The previous stable release notes remain at [v0.1.0](docs/release-v0.1.0.md); v0.1.1 scope and limits are in [these release notes](docs/release-v0.1.1.md).

The separately guarded `flash weatherxm --stage-only` command is the only application-byte write path; it requires a verified image, live device-specific security checks, a fresh inactive-slot backup, preserved-region validation, and exact confirmation. Automated write regressions use fixtures/mocks. The optional read-only hardware check must never run `flash`.

## License

This CLI/source is distributed under Apache-2.0. Reused WeatherXM implementation code is attributed to [WeatherXM/web-flasher](https://github.com/WeatherXM/web-flasher) at commit `35b2ecc4ccb31799ecd720609786362a99b3e33a`; see [UPSTREAM_NOTICES.md](UPSTREAM_NOTICES.md) and [LICENSE](LICENSE). Firmware manifests and images are fetched from WeatherXM's hosted catalog and official [WG1200 firmware source](https://github.com/WeatherXM/wg1200-firmware); the official [WeatherXM Web Flasher](https://flash.weatherxm.com/) and its [source repository](https://github.com/WeatherXM/web-flasher) are useful references. This independent project does not include or redistribute official firmware binaries.
