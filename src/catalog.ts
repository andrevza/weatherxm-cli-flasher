import { validateManifest, type FirmwareManifest } from './upstream/flasher/manifest.js';

export const DEFAULT_MANIFEST_URL = 'https://flash.weatherxm.com/firmware/manifest.json';

export async function fetchCatalog(url = DEFAULT_MANIFEST_URL, fetcher: typeof fetch = fetch): Promise<FirmwareManifest> {
  if (new URL(url).protocol !== 'https:') throw new Error('Firmware manifest must be served over HTTPS');
  const response = await fetcher(url, { cache: 'no-store' });
  if (!response.ok) throw new Error(`Manifest request failed: HTTP ${response.status} ${response.statusText}`);
  const manifest = validateManifest(await response.json());
  for (const [key, entry] of Object.entries(manifest.firmwares)) {
    if (!Number.isSafeInteger(entry.bytes) || entry.bytes <= 0) throw new Error(`Firmware '${key}' has an invalid byte length`);
    if (!/^[a-f0-9]{64}$/i.test(entry.sha256)) throw new Error(`Firmware '${key}' has a malformed SHA-256 digest`);
    const fileUrl = new URL(entry.file, url);
    if (fileUrl.protocol !== 'https:' || fileUrl.origin !== new URL(url).origin) {
      throw new Error(`Firmware '${key}' URL must use HTTPS and the manifest origin`);
    }
  }
  return manifest;
}

export function catalogRows(manifest: FirmwareManifest) {
  return Object.entries(manifest.firmwares).map(([key, fw]) => ({
    key, name: fw.name, version: fw.version, label: fw.label ?? `${fw.name} v${fw.version}`,
    bytes: fw.bytes, sha256: fw.sha256, source: fw.source_repo, commit: fw.git_commit,
    downloadable: Boolean(fw.file && fw.bytes > 0 && /^[a-f0-9]{64}$/i.test(fw.sha256)),
    experimental: /(?:experimental|_exp(?:_|$)|\bexp\b)/i.test(`${key} ${fw.label ?? ''}`),
  }));
}

/** Resolve exact catalog IDs first, then a version within the requested family.
 * The stable family key remains the default when no version is supplied. */
export function resolveCatalogFirmware(manifest: FirmwareManifest, key: string, version?: string) {
  const entries = Object.entries(manifest.firmwares);
  const exact = manifest.firmwares[key];
  if (exact && !version) return { key, entry: exact };
  if (exact && version && normalizeVersion(exact.version) === normalizeVersion(version)) return { key, entry: exact };
  const family = exact?.category ?? key;
  if (!version) throw new Error(`Firmware '${key}' is not in the validated official catalog`);
  const matches = entries.filter(([, entry]) => (entry.category ?? inferFamily(entry.name)) === family && normalizeVersion(entry.version) === normalizeVersion(version));
  if (matches.length > 1) throw new Error(`Requested ${key} version ${version} is ambiguous in the selected manifest (${matches.map(([id]) => id).join(', ')})`);
  if (matches.length === 1) return { key: matches[0][0], entry: matches[0][1] };
  const available = entries.filter(([, entry]) => (entry.category ?? inferFamily(entry.name)) === family).map(([, entry]) => entry.version);
  throw new Error(`Requested ${key} version ${version} is unavailable in the selected manifest (available: ${available.join(', ') || 'none'}); no release was substituted`);
}

function normalizeVersion(version: string) { return version.replace(/^v/i, '').trim(); }
function inferFamily(name: string) { return /meshtastic/i.test(name) ? 'meshtastic' : /weatherxm/i.test(name) ? 'weatherxm' : ''; }
