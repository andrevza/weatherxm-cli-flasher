# Linux ARM64 release installation

This page preserves the raw executable instructions for the historical v0.1.1 release. Releases from v0.1.2 use `.tar.gz` archives; see [archived release installation](release-installation-archives.md).

The v0.1.1 stable release workflow publishes the standalone executable
`weatherxm-flash-linux-arm64` and a `SHA256SUMS` file. This executable targets
Linux ARM64 with glibc, including Raspberry Pi OS/Debian/Ubuntu on a Raspberry
Pi 5. It is not the Alpine/musl build. The executable includes Node.js and its
SerialPort native binding; Node.js does not need to be installed on the Pi.

Check the Pi architecture and runtime before installation:

```sh
uname -m
ldd --version | head -n 1
```

`uname -m` should report `aarch64`. Debian/Ubuntu needs a compatible glibc/C++
runtime and `libatomic1`; install the latter with `sudo apt-get install
libatomic1` if it is missing. Ensure the account can open the USB serial
adapter, commonly by joining the `dialout` group and starting a new login
session.

Download both files from the same exact release tag, verify the executable,
then install it as `wg1200`:

```sh
release='https://github.com/andrevza/weatherxm-cli-flasher/releases/download/v0.1.1'
curl -fL "$release/weatherxm-flash-linux-arm64" -o weatherxm-flash-linux-arm64
curl -fL "$release/SHA256SUMS" -o SHA256SUMS
grep ' weatherxm-flash-linux-arm64$' SHA256SUMS | sha256sum -c -
chmod 755 weatherxm-flash-linux-arm64
sudo install -m 755 weatherxm-flash-linux-arm64 /usr/local/bin/wg1200
wg1200 --version --verbose
wg1200 --help
```

Check that verbose version output reports package version `0.1.1`, Git tag
`v0.1.1`, the expected release commit and `Working tree: clean`. Keep the
previous known-good executable until the new artifact's checksum and
provenance have been checked.

## Upgrade workflow reminder

Do not assume the second gateway has the same firmware, slot selection,
partition contents, or Secure Boot configuration as the validation device.
Inspect the live device and determine the target slot from its validated OTA
metadata each time. The release workflow is:

1. Inspect with `wg1200 info`, `wg1200 verify`, and `wg1200 ota status`.
2. Run `wg1200 security check weatherxm --version <version> --port <path>`.
3. Download and authenticate the exact image with
   `wg1200 firmware download weatherxm --version <version>`.
4. Stage it with the exact target version. Follow the live target-backup
   decision and exact interactive confirmation:

   ```sh
   wg1200 flash weatherxm --stage-only --version <version> \
     --port /dev/ttyUSB0 --verify-mode thorough
   ```
5. Review the stage result, then inspect both slots with
   `wg1200 ota status --port <path> --verify-mode thorough --json --redact`.
6. Save a new metadata backup using a new file path:

   ```sh
   wg1200 ota backup --port /dev/ttyUSB0 --output ./otadata-before-activation.bin --json --redact
   ```

7. Choose the target from the current OTA metadata and dry-run activation with
   the correct `ota_0` or `ota_1` for this gateway:

   ```sh
   wg1200 ota activate --target <target-slot> --version <version> \
     --port /dev/ttyUSB0 \
     --metadata-backup-manifest ./otadata-before-activation.bin.manifest.json \
     --verify-mode thorough --dry-run --json --redact
   ```

8. Review the plan, then repeat without `--dry-run` and type the exact
   activation confirmation.
9. Review the post-activation Secure Boot, loaded partition and firmware
   startup report. Confirm the running firmware and services using the
   gateway's local `/api/v1/info` endpoint.

Staging does not activate firmware. Activation writes one 4 KiB OTA metadata
sector and does not reflash either app. Make a fresh metadata backup before
each activation. Automatic rollback, power-loss recovery, and independent
boot of a preserved recovery image are not established. See the
[backup/recovery guide](backup-recovery.md), [security/trust model](security-trust-model.md),
and [known limitations](known-limitations.md).
