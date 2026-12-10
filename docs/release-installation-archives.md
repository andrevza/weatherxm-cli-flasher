# Installing archived releases (v0.1.2 and later)

Starting with v0.1.2, stable and pre-release tags use the same four `.tar.gz` assets. Each archive contains exactly one executable at its root. The checksum manifest covers the compressed archives. The v0.1.1 release keeps its original raw executable assets; see its [Raspberry Pi guide](release-installation-linux-arm64.md) and [Alpine/Home Assistant guide](alpine-home-assistant-install.md).

| Environment | Archive | Executable inside archive |
| --- | --- | --- |
| Raspberry Pi OS / Debian ARM64 (glibc) | `weatherxm-flash-linux-arm64.tar.gz` | `weatherxm-flash-linux-arm64` |
| Linux x64 (glibc) | `weatherxm-flash-linux-x64.tar.gz` | `weatherxm-flash-linux-x64` |
| macOS Apple Silicon | `weatherxm-flash-macos-arm64.tar.gz` | `weatherxm-flash-macos-arm64` |
| Alpine ARM64 / Home Assistant Terminal & SSH (musl) | `weatherxm-flash-linux-arm64-musl.tar.gz` | `weatherxm-flash-linux-arm64-musl` |

Choose the libc variant as well as the architecture: Debian/Raspberry Pi OS uses the glibc build; Alpine uses the musl build. Do not install the glibc binary in Alpine.

## Raspberry Pi OS / Debian ARM64

Replace `v0.1.2` with the stable or pre-release tag you intend to install. Download both files from that exact GitHub Release, then verify the archive before extracting it:

```sh
set -e
tag=v0.1.2
base="https://github.com/andrevza/weatherxm-cli-flasher/releases/download/$tag"
archive=weatherxm-flash-linux-arm64.tar.gz
curl -fL "$base/$archive" -o "$archive"
curl -fL "$base/SHA256SUMS" -o SHA256SUMS
grep "  $archive$" SHA256SUMS > archive.checksum
test "$(wc -l < archive.checksum | tr -d ' ')" = 1
sha256sum -c archive.checksum

mkdir -p "$HOME/.local/lib/wg1200/$tag"
tar -tzf "$archive"
tar -xzf "$archive" -C "$HOME/.local/lib/wg1200/$tag"
executable="$HOME/.local/lib/wg1200/$tag/weatherxm-flash-linux-arm64"
test -x "$executable"
"$executable" --version --verbose
sudo install -m 755 "$executable" /usr/local/bin/wg1200
```

The archive executable includes Node.js and the native SerialPort binding. Debian-family hosts may need the `libatomic1` runtime package. The CLI user also needs permission to access the USB serial device (commonly through the `dialout` group).

## Alpine ARM64 / Home Assistant Terminal & SSH

Home Assistant add-on filesystems can be replaced during an add-on update. Store the executable in persistent `/config` storage. Run these commands in the ARM64 Alpine add-on shell; set `tag` to the release you selected:

```sh
set -e
cd /config
tag=v0.1.2
base="https://github.com/andrevza/weatherxm-cli-flasher/releases/download/$tag"
archive=weatherxm-flash-linux-arm64-musl.tar.gz
curl -fL "$base/$archive" -o "$archive"
curl -fL "$base/SHA256SUMS" -o SHA256SUMS
grep "  $archive$" SHA256SUMS > archive.checksum
test "$(wc -l < archive.checksum | tr -d ' ')" = 1
sha256sum -c archive.checksum

mkdir -p "/config/wg1200/$tag"
tar -tzf "$archive"
tar -xzf "$archive" -C "/config/wg1200/$tag"
executable="/config/wg1200/$tag/weatherxm-flash-linux-arm64-musl"
test -x "$executable"
"$executable" --version --verbose
```

The musl executable uses Alpine's musl runtime and does not need glibc, `libatomic`, or `libstdc++` installed separately. Configure the add-on to expose the gateway's serial device and grant it device access. If checksum or extraction commands are unavailable in a minimal add-on shell, install/use a shell that provides `curl`, `sha256sum`, and `tar` before proceeding.

For other platforms, use the matching archive from the table and follow the same order: download the archive and `SHA256SUMS`, verify the archive, inspect its one-entry listing, extract it, check `test -x`, then run `--version --verbose`.
