# Contributor Guide

This repository contains the WeatherXM WG1200 CLI and its standalone serial flasher. Keep changes focused, preserve the safety model, and verify the executable users will actually run.

## Project map

- `src/cli.ts` defines command parsing and dispatch.
- `src/device.ts` handles read-only inspection, firmware comparison, and the guarded OTA installation transaction.
- `src/presentation.ts` formats human-readable status, check, and dry-run output. Keep user-visible slot formatting here so it can be exercised by standalone tests.
- `src/upstream/flasher/secureBoot.ts` decodes read-only ESP32-S3 Secure Boot V2 eFuse evidence and verifies candidate RSA-PSS images; `security` command dispatch lives in `src/cli.ts`.
- `src/upstream/flasher/` contains the adapted ESP32/WG1200 transport, partition, descriptor, and OTA logic.
- `tests/` contains unit, safety, and standalone executable regression tests.
- `scripts/build-standalone.mjs` builds platform-native Node single executable applications.
- `SAFETY.md` and `docs/official-flasher-analysis.md` provide additional safety and implementation context.

## Safety requirements

- Never change firmware upgrade/downgrade comparison policy, duplicate detection, `--force` restrictions, identity checks, image validation, partition validation, protected-region handling, OTA selection, transactional metadata updates, write boundaries, or post-flash monitoring without an explicit task requiring that change.
- The active firmware descriptor is the reference for upgrade and downgrade decisions. The inactive slot is informational only; a matching descriptor does not prove image integrity, authorize activation, bypass downgrade rules, or justify skipping installation.
- Keep inspection and dry-run read-only with respect to flash. Inspection may enter the ESP32 ROM loader, read metadata, and reset the gateway; state this accurately in user-facing docs.
- `security` uses the ROM loader without uploading a RAM stub or accessing flash. It reads only eFuse read registers and may reset the gateway while entering ROM mode. It must never invoke eFuse programming, flash write, flash erase, or OTA metadata operations.
- ESP32-S3 `KEY_PURPOSE_0` is logical Secure Boot digest slot 0, stored in `BLOCK_KEY0`, physical eFuse block 4, whose read registers start at `0x6000709c` (eight 32-bit words). `RD_DIS` bit 0 applies to this physical block. Keep logical slot, named block, physical block index, and register offset explicit in code and tests.
- `esptool-js` `readReg()` may return a signed JavaScript int32 for register words with bit 31 set. Normalize valid signed words with `>>> 0` before interpreting bytes; do not classify negative int32 values as read failures. Keep eFuse word order and byte order consistent with Espressif `espefuse summary`.
- On failed key-digest reads, expose only a bounded diagnostic category, logical/physical block mapping, register offset, and word index. Never include raw key-block words or the thrown error's unrestricted message. Keep `--redact` at the output boundary.
- Unreadable, all-zero, or ambiguous key data must not become a trusted digest. Image signature validity is distinct from device key trust. Keep anti-rollback enforcement `unknown` unless the connected bootloader configuration is independently established; firmware writing remains hard-blocked.
- Never run firmware writes or erases as a test. Physical-device checks must be read-only (`info`, `verify`, `status`, `check`, or `flash --dry-run`) and should only be done when explicitly requested.
- JSON mode must emit valid JSON on stdout. Send diagnostics to stderr and use `null` for unavailable fields rather than guessed values.
- `--redact` must be applied at the output boundary for stdout and stderr, including JSON, diagnostics, monitor display, and monitor output files. Keep original identity values for validation and cryptographic operations. Extend `tests/redaction.test.ts` and the standalone executable redaction fixture for any new sensitive output fields.

## Development and verification

Use Node.js 20 or newer for the source project. The standalone SEA builder specifically requires native Node.js 26 or newer; Bun is not a substitute for `node --build-sea`.

```sh
npm test
npm run typecheck
npm run build
```

For an actual platform-native standalone build:

```sh
node --version                 # must be v26 or newer
npm run build:standalone
wg1200 --version --verbose
```

Build on the target OS and architecture because the executable embeds the native `serialport` binding. The build script stages the binary, verifies embedded source/build metadata and the slot formatter, then replaces the artifact in `dist/`. It intentionally rejects Bun to prevent a false-success build.

When changing human-readable status, check, dry-run, or security output, test the executable itself, not only the source renderer or `--help`:

```sh
WG1200_STANDALONE_BINARY="$PWD/dist/weatherxm-flash-macos-arm64" npm test
```

`tests/standaloneExecutable.test.ts` runs the real binary's embedded presentation fixtures and checks that both OTA slots, versions/builds, target details, comparisons, and the inactive-match message are present. It also verifies `--version`, `-v`, verbose and JSON output, and the package version in normal help. Keep that regression coverage in sync with formatter changes. The binary's verbose version output identifies package version, build timestamp, source SHA-256, Git commit/tag, and whether the build tree was dirty; `--version --json` is available for automation. Tagged GitHub release builds must use a clean checkout. Create the annotated tag on the final source commit before building because the embedded `gitTag` is resolved at build time. `--build-info` remains an internal build-validation command.

For Secure Boot digest decoder changes, add synthetic tests for the exact ESP32-S3 `BLOCK_KEY<n>` register addresses, eight-word read length, unsigned normalization, esptool-compatible byte order, truncated reads, protection restrictions, and redacted diagnostics. Do not access physical hardware unless the user explicitly requests it; provide read-only command examples when they need to validate on a gateway.

The optional `--redact` output mode masks MAC addresses, gateway/device IDs and names, certificate common names/fingerprints/PEM blocks, public keys/hashes, serial-number fields, and common USB serial paths. It keeps chip, firmware, flash, and partition details useful for diagnosis. It cannot guarantee detection of every sensitive value; docs must tell users to review logs before sharing.

For a versioned standalone release, update `package.json` and `package-lock.json`, finish all tracked release notes, and commit the final source first. Create an annotated exact-version tag on that commit before building: `scripts/build-standalone.mjs` embeds `git describe --tags --exact-match HEAD`, which resolves annotated tags when the tag exists. Build from the clean tagged commit on each target OS/architecture, then verify embedded package version, tag, commit, clean-tree flag, source hash and executable checksum. The source hash covers `src/**/*.ts`, so ignored generated artifacts and release archives do not create a hash cycle. Do not change tracked files after tagging/building; if a correction is needed, make a new commit, move the local tag to it, and rerun all release checks and builds. Keep release assets out of the tracked source tree unless the release process explicitly requires them.

Do not treat a help output smoke test as verification that firmware presentation code is current.

## Release platform coverage and validation

Every stable and pre-release version tag must use the same four-platform build and validation matrix. Stable and pre-release releases differ only in the GitHub Release prerelease flag; both are created as drafts for maintainer review and must not be published automatically. Do not add tag-specific exceptions that skip a supported target. Before preparing a release, inspect published stable and pre-release assets, supported deployment environments, and platform-specific build/runtime instructions. Compare that history and documentation with the planned artifact matrix; previously released platform binaries must not silently disappear.

| Target | Executable | Intended environment |
| --- | --- | --- |
| `linux-arm64` (glibc) | `weatherxm-flash-linux-arm64` | Debian, Ubuntu, and compatible Raspberry Pi Linux systems |
| `linux-x64` (glibc) | `weatherxm-flash-linux-x64` | x86-64 Linux systems |
| `darwin-arm64` | `weatherxm-flash-macos-arm64` | Apple Silicon Macs |
| `linux-arm64-musl` | `weatherxm-flash-linux-arm64-musl` | Alpine Linux ARM64 containers, including compatible Home Assistant add-ons |

Linux ARM64 glibc and Alpine ARM64 musl are distinct runtime targets. The glibc executable is not an Alpine binary; do not infer musl compatibility from architecture or from a successful glibc build. Keep all four targets in one shared release build matrix or an equivalent reusable job structure, and use it for both stable and pre-release tag pushes. Pre-release tags include release candidates and other supported SemVer prerelease identifiers. A manual `workflow_dispatch` run must accept an existing tag, check out that exact tag, run the same four builds and tests, and produce a validated checksum artifact without creating or editing a GitHub Release or modifying tags.

Starting with v0.1.2, distribute each target as the correspondingly named `.tar.gz` archive (`weatherxm-flash-linux-arm64.tar.gz`, `weatherxm-flash-linux-x64.tar.gz`, `weatherxm-flash-macos-arm64.tar.gz`, `weatherxm-flash-linux-arm64-musl.tar.gz`). Each archive must contain exactly one root-level executable with the matching uncompressed name, preserving its executable permission. Validate archive integrity and exact contents, extract into a clean directory, compare the extracted executable SHA-256 with the built executable, and run applicable standalone smoke/regression and embedded version/tag/commit checks against the extracted file. Stable and pre-release builds use identical packaging gates. `SHA256SUMS` covers the four compressed archives. Raw executable distribution is no longer the default; do not retroactively alter historical published releases such as v0.1.1.

Before pushing a release commit or tag, verify that both stable and pre-release pushes run all four targets and that workflow artifact names and upload/download paths match the expected archives. The release aggregation job must require every build job to pass, reject missing, duplicate, or unexpected assets, validate the four archive contents and permissions, generate exactly four SHA-256 entries, and verify them before the release job can create a draft. Keep release-write permission scoped to that push-only publisher; build and manual dispatch jobs must remain read-only. Build local candidate executables for the included targets, check file format and architecture, run platform smoke and standalone regression tests, and verify candidate SHA-256 checksums. Test runtime compatibility in a suitable native or container environment where available. For `linux-arm64-musl`, explicitly run the produced executable in an Alpine/musl ARM64 environment and check the Alpine-specific smoke/SerialPort behavior. A successful image build is not proof that the resulting executable runs; report build and runtime results separately. Candidate checks do not replace verification of the final tagged executables: the clean tagged builds must pass their workflow tests and have their checksums and release asset paths verified before publication, as required above.

Before publishing a draft, verify it attaches all four required archives and their checksum manifest as downloadable assets, and that every expected asset is accounted for. Manual dispatch must run the same package validation and upload the validated archive bundle as a workflow artifact without creating or editing a release. Do not mark a release READY when a supported platform or required validation is missing. If a target is intentionally excluded from a particular release, document the target and reason and obtain explicit approval before pushing its release tag or publishing; never silently remove a supported environment. These checks apply equally to stable and pre-release tags and are not tied to a firmware version.

## Implementation guidance

- Prefer reusing values collected by `inspectDevice`; do not add flash reads just to format output.
- Active-slot labeling must come from validated OTA metadata, not relative firmware versions.
- Missing, invalid, or ambiguous metadata must remain visibly unknown/invalid/ambiguous.
- Keep output wording consistent across `status`, `check`, and `flash --dry-run`; document additive JSON schema changes in `README.md`.
- Do not add dependencies unless the task needs them.
