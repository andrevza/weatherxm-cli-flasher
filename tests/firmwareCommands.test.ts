import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { createSignedWeatherXmImage } from './fixtures/secureFirmware.js';

const dirs: string[] = [];
async function tempDir() { const dir = await mkdtemp(join(tmpdir(), 'wg1200-fw-cli-')); dirs.push(dir); return dir; }
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

function cli(args: string[]) {
  return spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], { cwd: process.cwd(), encoding: 'utf8', timeout: 15_000 });
}

describe('firmware inventory and local-image commands', () => {
  it('lists an empty cache offline without contacting the catalog', async () => {
    const dir = await tempDir();
    const result = cli(['firmware', 'list', '--cached', '--offline', '--json', '--cache-dir', dir]);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([]);
    expect(result.stderr).toBe('');
  });

  it('inspects and verifies a local image without claiming provenance or device trust', async () => {
    const dir = await tempDir(); const path = join(dir, 'candidate.bin');
    const image = createSignedWeatherXmImage().data;
    await writeFile(path, image);
    const inspected = cli(['firmware', 'inspect', path, '--json']);
    expect(inspected.status).toBe(0);
    expect(JSON.parse(inspected.stdout)).toMatchObject({ provenance: 'local-unverified', signatureValid: true,
      integrity: { result: 'calculated-only' }, deviceSignerTrust: 'NOT CHECKED', installationAuthorized: false });
    const verified = cli(['firmware', 'verify', path, '--json']);
    expect(verified.status).toBe(0);
    const damaged = Uint8Array.from(image); damaged[0] = 0;
    await writeFile(path, damaged);
    const rejected = cli(['firmware', 'verify', path, '--json']);
    expect(rejected.status).toBe(1);
    expect(JSON.parse(rejected.stdout).signatureValid).toBe(false);
  });

  it('keeps exact-version device checks from being parsed as the CLI version flag', () => {
    const result = cli(['check', 'weatherxm', '--version', '0.8.34']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('check requires --port');
    expect(result.stdout).not.toContain('Version:');
  });
});
