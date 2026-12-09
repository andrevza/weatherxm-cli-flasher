import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { activationPartitionMatchesBaseline } from '../src/otaDevice.js';
import { createSignedWeatherXmImage } from './fixtures/secureFirmware.js';

function md5(bytes: Uint8Array) { return createHash('md5').update(bytes).digest('hex'); }

describe('OTA activation image baselines', () => {
  it('matches independently authenticated 0.9.4 target and 0.8.34 recovery images', () => {
    const target = createSignedWeatherXmImage('0.9.4-g68681d6', '33'.repeat(32)).data;
    const recovery = createSignedWeatherXmImage('0.8.34-g86b609b', '44'.repeat(32)).data;

    expect(activationPartitionMatchesBaseline(target.subarray(0, 4096), target, md5(target))).toBe(true);
    expect(activationPartitionMatchesBaseline(recovery.subarray(0, 4096), recovery, md5(recovery))).toBe(true);
    expect(activationPartitionMatchesBaseline(target.subarray(0, 4096), recovery, md5(recovery))).toBe(false);
    expect(activationPartitionMatchesBaseline(recovery.subarray(0, 4096), target, md5(target))).toBe(false);
  });

  it('rejects a mismatched on-chip digest, changed header, or invalid signed baseline', () => {
    const baseline = createSignedWeatherXmImage('0.9.4-g68681d6').data;
    const alteredHeader = Uint8Array.from(baseline.subarray(0, 4096)); alteredHeader[128] ^= 1;
    const invalidSignature = Uint8Array.from(baseline); invalidSignature[invalidSignature.length - 4096 + 900] ^= 1;

    expect(activationPartitionMatchesBaseline(baseline.subarray(0, 4096), baseline, '00'.repeat(16))).toBe(false);
    expect(activationPartitionMatchesBaseline(alteredHeader, baseline, md5(baseline))).toBe(false);
    expect(activationPartitionMatchesBaseline(baseline.subarray(0, 4096), invalidSignature, md5(invalidSignature))).toBe(false);
  });
});
