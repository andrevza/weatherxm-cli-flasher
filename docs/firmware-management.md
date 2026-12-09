# Firmware discovery, cache, and verification

The firmware catalog is a discovery source. Its entries can be selected by exact catalog ID or by family and version. Family-only selection uses that family’s catalog default. A requested version that is absent is rejected; multiple matching releases are reported as ambiguous and are never substituted.

```sh
wg1200 firmware list
wg1200 firmware list --cached --offline
wg1200 firmware list --all
wg1200 firmware download weatherxm --version 0.8.34 --offline
wg1200 firmware download weatherxm_0_9_4_exp
wg1200 firmware inspect ./candidate.bin --json
wg1200 firmware verify ./candidate.bin --json
```

`firmware list` reads the live HTTPS manifest. `--cached` reads content-addressed local images and reports revalidation status, including corrupt or invalid entries. `--all` combines catalog entries and cache contents, deduplicating identical image hashes while retaining cached catalog IDs and versions. `--offline` uses the most recently retained validated catalog when one is needed; `--cached` does not need a catalog or network. A catalog saved locally is a historical observation and may be stale.

The default cache remains `~/.cache/weatherxm-flash/firmware` and can be overridden with `WG1200_FIRMWARE_CACHE` or `--cache-dir`. Images use lowercase SHA-256 filenames. Adjacent JSON metadata records observed catalog associations, expected size and digest, and download time. The current metadata format can retain multiple IDs for one image. Existing format 1 cache records remain readable and are upgraded when a catalog association is next recorded. Cache files are never removed automatically. A download is written to a unique temporary file, verified before promotion, and coordinated with a per-image lock. Metadata updates use an atomic rename.

Cached metadata is local and editable; it is not a vendor signature or independent proof of official provenance. On every use, the image hash is checked against its content-addressed filename and retained expected digest, its size and ESP descriptor are checked, and its Secure Boot V2 signature is revalidated. If the live manifest still provides an authoritative expected hash and size, those are checked as well. A valid signature establishes mathematical signature validity only. It does not establish that a specific gateway trusts that signer.

If a requested release has disappeared from the live catalog, the CLI can use a retained image when its stored catalog association, requested version, embedded descriptor version, image hash, structure, and signature all agree. Conflicting cached images for the same family and version are an error; use an exact retained catalog ID where one is available. If identity cannot be established or image verification fails, the file is not selected. A removed ID is never redirected to a different release.

`firmware inspect` reports an image’s calculated SHA-256, descriptor, and signature evidence without requiring a catalog entry. `firmware verify` returns a failure status when the image descriptor, ESP32-S3 structure, or Secure Boot V2 signature is invalid or unavailable. The calculated digest has no trusted baseline unless compared with an authoritative manifest or a separately trusted hash. Local files are labelled as local, not as official downloads.

The result states remain separate:

- **Availability:** present in the live catalog, present only in retained local data, or not checked against a live catalog.
- **Integrity:** exact size/hash match against an identified expected value, or a calculated digest without a trusted baseline.
- **Image authenticity:** Secure Boot V2 signature valid, invalid, absent, or unsupported.
- **Device trust:** not established until the image signing key is compared with read-only Secure Boot evidence from a specific gateway.
- **Installation compatibility and authorization:** separate device preflight and policy decisions.

Selection, downloading, caching, inspection, and successful cryptographic verification do not authorize flash writes or OTA activation. Existing device identity, partition, signer-trust, recovery, metadata transaction, confirmation, and hard-block installation checks remain in force. The generic installer remains blocked; the scoped stage-only path accepts an exact verified WeatherXM inventory selection or a signed local image and writes only to the freshly identified inactive OTA partition.
