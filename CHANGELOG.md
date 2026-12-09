# Changelog

## v0.1.1 — 2026-12-09

This is the next patch after the published v0.1.0 release. The
`v0.1.1-rc.1` tag remains a historical Alpine ARM64 musl prerelease.

### Firmware management and staging

- Resolve firmware by exact catalog ID, family/version, verified retained
  history, or an explicitly selected local image. Cache images by SHA-256 and
  recheck expected size, digest, structure and Secure Boot V2 signature when
  used.
- Generalize the guarded WeatherXM stage-only flow beyond the former 0.8.34
  default. It selects a verified inventory version or signed local image,
  freshly identifies the inactive OTA partition, preserves the active app and
  protected regions, and verifies the staged image with device-side MD5. The
  ordinary generic installer remains hard-blocked.
- Keep OTA activation separate from staging. Independently authenticate target
  and recovery images; verify a device-bound metadata backup against the exact
  current `otadata`; and update one 4 KiB metadata sector transactionally.
  Fast remains the default. Thorough adds full physical image reads and
  SHA-256 verification.

### Diagnostics and safety

- Recognize WeatherXM's TB MQTT `Connection SUCCESS` only in its explicit
  MQTT-client/pre-connect context, preserving `NOT_OBSERVED` for unrelated or
  context-free success messages.
- Apply redaction to captured boot evidence before it is placed in JSON reports
  and keep live and saved captures consistent for identity dumps, coordinates
  and radio payload rows.
- Retain concise measured elapsed durations for completed operations and
  clarify the distinction between signature validity, device signer trust,
  boot verification and application health.
- Document Fast/Thorough guarantees, metadata-backup reuse, actual slot
  selection, and the limits of rollback and emergency recovery.

### Maintainer-reported physical validation

- A WG1200 was reported upgraded from `0.8.34-g86b609b` to
  `0.9.4-g68681d6`. Staging, Secure Boot V2/signing-key checks, activation,
  bootloader signature verification, loaded partition, application startup,
  Wi-Fi, station reception and local REST API operation were reported
  successful. The 0.8.34 image was preserved in the other OTA slot.
- This report is attributed in [`docs/hardware-validation.md`](docs/hardware-validation.md).
  It describes maintainer-supplied evidence from a development CLI, not a
  hardware run of the v0.1.1 release artifact. Automatic rollback and
  independent boot of the preserved recovery image were not verified.

See [`docs/release-v0.1.1.md`](docs/release-v0.1.1.md) for release scope,
artifacts and validation limits.

## v0.1.0 — 2026-11-07

First stable version of this independent WeatherXM WG1200 CLI. This is not an
official WeatherXM release or endorsement.

- Carries forward the validated v0.1.0-rc.1 CLI, OTA switching, serial
  monitoring, recovery safeguards, structured output, and verification modes.
- Records maintainer-supplied physical acceptance checks of the RC on a WG1200
  and Raspberry Pi ARM64 host. The RC did not perform an OTA metadata write.
- Separately records the earlier development-build `ota_1 → ota_0 → ota_1`
  physical switching cycle. Neither operation should be attributed to the
  stable executable without a matching stable-binary test record.
- Emergency `ota restore` remains covered by automated regression tests but has
  not been physically exercised.
- Keeps generic firmware installation hard-blocked and preserves the narrow
  stage-only app write and explicit one-sector OTA metadata transactions.

See [`docs/release-v0.1.0.md`](docs/release-v0.1.0.md) for the historical
release evidence and limits.

## v0.1.0-rc.1 — 2026-11-07

First release-candidate preparation for the independent WeatherXM WG1200 CLI.

- Includes exact-layout inspection, firmware catalog verification, Secure Boot V2 evidence checks, bounded stage-only preparation, OTA metadata backup/activation/restore, and serial boot monitoring.
- Records maintainer-supplied physical evidence for the `ota_1 → ota_0 → ota_1` slot-selection round trip; it is not a claim of automatic rollback or universal recovery.
- Aligns release documentation with the blocked generic installer, enabled scoped stage-only operation, explicit OTA metadata writes, and the documented backup/recovery boundaries.
- Includes a cancellation guard so SIGINT arriving during the final OTA metadata reread is checked before activation or emergency restore enters the writer.
- Release-candidate monitor formatting and help audit fixes from the validated baseline are included.

See [`docs/release-v0.1.0-rc.1.md`](docs/release-v0.1.0-rc.1.md) for the historical candidate record.
