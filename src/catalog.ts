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
    releaseClass: /(?:legacy|previous|deprecated)/i.test(`${key} ${fw.label ?? ''}`) ? 'legacy'
      : /(?:experimental|_exp(?:_|$)|\bexp\b)/i.test(`${key} ${fw.label ?? ''}`) ? 'experimental'
        : /stable/i.test(fw.label ?? '') ? 'stable' : 'unclassified',
  }));
}

/** Resolve exact catalog IDs first, then a version within the requested family.
 * The stable family key remains the default when no version is supplied. */
export function resolveCatalogFirmware(manifest: FirmwareManifest, key: string, version?: string) {
  const entries = Object.entries(manifest.firmwares);
  const exact = manifest.firmwares[key];
  if (exact && !version) {
    const family = exact.category ?? inferFamily(exact.name);
    const designatedId = manifest.defaults?.[family] ?? manifest.default_firmware?.[family];
    if (family !== key || !designatedId) return { key, entry: exact };
    const designated = manifest.firmwares[designatedId];
    if (!designated) throw new Error(`Manifest default '${designatedId}' for ${family} is not present in the validated catalog`);
    if ((designated.category ?? inferFamily(designated.name)) !== family) throw new Error(`Manifest default '${designatedId}' does not belong to firmware family ${family}`);
    return { key: designatedId, entry: designated };
  }
  if (exact && version && normalizeVersion(exact.version) === normalizeVersion(version)) return { key, entry: exact };
  const family = exact ? (exact.category ?? inferFamily(exact.name)) || key : key;
  if (!version) {
    const defaultId = manifest.defaults?.[family] ?? manifest.default_firmware?.[family];
    if (defaultId) {
      const designated = manifest.firmwares[defaultId];
      if (!designated) throw new Error(`Manifest default '${defaultId}' for ${family} is not present in the validated catalog`);
      if ((designated.category ?? inferFamily(designated.name)) !== family) throw new Error(`Manifest default '${defaultId}' does not belong to firmware family ${family}`);
      return { key: defaultId, entry: designated };
    }
    const familyEntries = entries.filter(([, entry]) => (entry.category ?? inferFamily(entry.name)) === family);
    if (familyEntries.length === 1) return { key: familyEntries[0][0], entry: familyEntries[0][1] };
    if (familyEntries.length > 1) throw new Error(`Firmware family '${key}' has no unique manifest-designated default; select an exact catalog ID or version. Available: ${familyEntries.map(([id, entry]) => `${id} ${entry.version}`).join(', ')}`);
    throw new Error(`Firmware '${key}' is not in the validated official catalog`);
  }
  const matches = entries.filter(([, entry]) => (entry.category ?? inferFamily(entry.name)) === family && normalizeVersion(entry.version) === normalizeVersion(version));
  if (matches.length > 1) throw new Error(`Requested ${key} version ${version} is ambiguous in the selected manifest (${matches.map(([id]) => id).join(', ')})`);
  if (matches.length === 1) return { key: matches[0][0], entry: matches[0][1] };
  const available = entries.filter(([, entry]) => (entry.category ?? inferFamily(entry.name)) === family).map(([, entry]) => entry.version);
  throw new Error(`Requested ${key} version ${version} is unavailable in the selected manifest (available: ${available.join(', ') || 'none'}); no release was substituted`);
}

function normalizeVersion(version: string) { return version.replace(/^v/i, '').trim(); }
function inferFamily(name: string) { return /meshtastic/i.test(name) ? 'meshtastic' : /weatherxm/i.test(name) ? 'weatherxm' : ''; }
