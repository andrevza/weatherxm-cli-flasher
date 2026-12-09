# WeatherXM WG1200 CLI v0.1.1

Independent release of the WeatherXM WG1200 command-line utility. This project
is not an official WeatherXM product or endorsement. The stable release
workflow builds Linux ARM64 glibc, Linux x64 glibc, and macOS ARM64 standalone
executables, then generates a `SHA256SUMS` manifest. The separately named
Alpine ARM64 musl executable belongs to the historical `v0.1.1-rc.1`
prerelease; it is not part of the stable workflow's three-artifact matrix.

## Highlights

- Firmware inventory selection by exact catalog ID, family/version, verified
  history, and signed local image. Firmware download checks source size and
  SHA-256, image structure, and Secure Boot V2 signature before caching.
- Guarded stage-only support for verified WeatherXM firmware versions beyond
  the 0.8.34 default. Every operation freshly identifies the active and
  inactive OTA slots, requires a verified target backup and exact interactive
  confirmation, preserves protected regions, and leaves OTA metadata
  unchanged. The generic `flash <firmware>` installation command remains
  blocked.
- Separate OTA activation of an already staged target. Target and recovery
  firmware are authenticated independently; the device-bound OTA metadata
  backup must match current metadata exactly; activation writes and reads back
  one 4 KiB metadata sector.
- Fast verification remains the default. Thorough verification adds full
  physical image reads and SHA-256 checks. Reports keep image integrity,
  signature validity, device signer trust, boot verification, and application
  health as distinct results.
- Boot-health detection recognizes WeatherXM's TB MQTT connect sequence.
  Redacted boot reports and saved captures consistently suppress identity
  fields, coordinate values, key/serial dumps, and radio payload bytes.
  Completed operation progress displays measured elapsed time.

## Maintainer-reported hardware validation

The maintainer reports a physical WG1200 upgrade from
`0.8.34-g86b609b` to `0.9.4-g68681d6`. Reported checks include authenticated
firmware staging, device signer and security-version checks, target and
recovery verification, an OTA metadata transaction, bootloader Secure Boot V2
signature success, the loaded OTA partition, application startup, Wi-Fi,
station reception, and the local REST API. The 0.8.34 image was preserved in
the other OTA slot.

This evidence is attributed in [`hardware-validation.md`](hardware-validation.md)
and describes a maintainer-reported development-CLI run. It does not claim
that the v0.1.1 release executable was used on the gateway. The retained 0.8.34
image was not independently boot-tested after the upgrade. Automatic rollback,
power-loss recovery, and every deployed bootloader configuration remain
unverified. No release note should be read as a guarantee for another gateway;
inspect its actual OTA metadata, image contents, Secure Boot evidence and
recovery path independently.

## Download and install

The release workflow names the standalone assets
`weatherxm-flash-macos-arm64`, `weatherxm-flash-linux-arm64`, and
`weatherxm-flash-linux-x64`; the companion checksum file is `SHA256SUMS`.
For Raspberry Pi 5, use the Linux ARM64 glibc executable on Debian/Ubuntu and
verify its checksum before installation. See the
[Linux ARM64 installation guide](release-installation-linux-arm64.md).

The executable embeds Node.js and the platform-specific SerialPort native
binding. Users do not need Node.js installed. Linux ARM64 glibc needs a
compatible C/C++ runtime and `libatomic1`. Select the image matching the host
OS, architecture, and libc; Alpine requires the separate musl prerelease.

## Safety and recovery limits

Staging and OTA activation are separate confirmed operations. Staging never
selects or boots the new app. Activation changes only OTA metadata and does
not reflash either application. The correct target is determined from each
gateway's live OTA state; no slot number is universal. Take a new
device-bound metadata backup before each activation because a successful
selection change makes the prior backup stale.

The CLI does not establish automatic rollback or anti-rollback enforcement
unless device-specific evidence proves it. The emergency metadata restore
path has automated test coverage but no physical recovery test. A preserved
recovery image is not proof that it will boot; retain an independently
verified recovery option and do not infer that a successful previous upgrade
guarantees another gateway's compatibility.
