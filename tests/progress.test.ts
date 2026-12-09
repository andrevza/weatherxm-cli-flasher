import { describe, expect, it } from 'vitest';
import { OutputCoordinator, ProgressReporter, formatDuration, formatEta, formatProgressLine, progressSnapshot } from '../src/progress.js';
import { redactOutput } from '../src/redaction.js';

describe('progress accounting and rendering', () => {
  it('formats actual durations concisely across millisecond, second, minute, and hour boundaries', () => {
    expect([0, 87, 850, 999, 1000, 5800, 45_000, 59_999, 60_000, 75_000, 383_000, 3_912_000, 3_901_000].map(formatDuration))
      .toEqual(['0 ms', '87 ms', '850 ms', '999 ms', '1.0s', '5.8s', '45.0s', '59.9s', '1m 0s', '1m 15s', '6m 23s', '1h 5m 12s', '1h 5m 1s']);
    expect(formatEta(116_000)).toBe('01:56');
  });

  it('calculates speed and ETA only from completed bytes after a meaningful sample', () => {
    const snapshot = progressSnapshot({ stage: 'Reading ota_1', completed: 60, total: 100, state: 'running' }, 0, 5000, 10000, 10);
    expect(snapshot).toMatchObject({ percent: 60, elapsedMs: 10000, idleMs: 5000, speedBytesPerSecond: 10, etaMs: 4000 });
    expect(formatProgressLine(snapshot)).toContain('60.0% | 60 B / 100 B | 10 B/s');
    expect(formatProgressLine(snapshot, true)).toContain('████');
  });

  it('renders status-only stages without invented transfer metrics and gives short operations a stable result', () => {
    const status = progressSnapshot({ stage: 'Connecting to ROM', detail: 'waiting', state: 'running' }, 0, 0, 20_000);
    const rendered = formatProgressLine(status);
    expect(rendered).toContain('still working; 20.0s');
    expect(rendered).not.toMatch(/speed|ETA|\d+ B \/|%/);
    expect(formatProgressLine({ ...status, state: 'complete', elapsedMs: 87, idleMs: 87 })).toBe('Connecting to ROM DONE (87 ms)');
  });

  it('reports a long known-length stall without declaring failure', () => {
    const snapshot = progressSnapshot({ stage: 'Reading ota_1', completed: 50, total: 100, state: 'running' }, 0, 0, 20_000, 10);
    expect(formatProgressLine(snapshot)).toContain('no byte progress for 20.0s; still active');
  });

  it('replaces running ETA with measured duration only on successful completion', () => {
    const running = progressSnapshot({ stage: 'Erasing and writing ota_0', completed: 1_000_000, total: 2_000_000, state: 'running' }, 0, 10_000, 10_000, 8601);
    expect(formatProgressLine(running, true, 200)).toContain('50.0% | 976.6 KiB / 1.9 MiB | 8.4 KiB/s | ETA 01:56');
    const completed = progressSnapshot({ stage: 'Erasing and writing ota_0', completed: 2_000_000, total: 2_000_000, state: 'complete' }, 0, 10_000, 232_000, 8601);
    const line = formatProgressLine(completed, true, 200);
    expect(line).toBe('Erasing and writing ota_0 [████████████████████] 100.0% | 1.9 MiB / 1.9 MiB | 8.4 KiB/s | 3m 52s — COMPLETE');
    expect(line).not.toContain('ETA');
    expect(line).not.toContain('00:00');
  });

  it('coordinates progress, rapid esptool logs, and resumed progress without line corruption', () => {
    let now = 0;
    const output: string[] = [];
    const coordinator = new OutputCoordinator({ write: (text) => output.push(text), tty: true, width: () => 80 });
    const reporter = new ProgressReporter({ coordinator, tty: true, now: () => now, intervalMs: 5000, width: () => 80 });
    reporter.stage('Reading ota_1', 100);
    now = 1000;
    reporter.bytes(40, 100);
    coordinator.log('[esptool] read response received');
    coordinator.log('[esptool] next request sent');
    now = 2000;
    reporter.bytes(70, 100);
    reporter.finish('complete');
    const rendered = output.join('');
    expect(rendered).toContain('\r\u001b[2K[esptool] read response received\n\r');
    expect(rendered).toContain('[esptool] next request sent\n\r');
    expect(rendered).toContain('100.0%');
    expect(rendered.endsWith('\n')).toBe(true);
    expect(rendered.endsWith('\r')).toBe(false);
  });

  it('uses a single TTY line within narrow terminal width', () => {
    const snapshot = progressSnapshot({ stage: 'Independently verifying ota_1 backup', completed: 40, total: 100, state: 'running' }, 0, 1000, 2000, 5);
    const line = formatProgressLine(snapshot, true, 40);
    expect(line).not.toContain('\n');
    expect(line.length).toBeLessThanOrEqual(40);
  });

  it('uses complete redirected lines and strips terminal controls from diagnostics', () => {
    const output: string[] = [];
    const coordinator = new OutputCoordinator({ write: (text) => output.push(text), tty: false });
    coordinator.log('\u001b[31m[serial] complete\r');
    coordinator.progress('Reading ota_1: 25.0%');
    coordinator.finishProgress('Reading ota_1 DONE');
    const rendered = output.join('');
    expect(rendered).toBe('[serial] complete\nReading ota_1: 25.0%\nReading ota_1 DONE\n');
    expect(rendered).not.toMatch(/[\r\u001b]/);
  });

  it('does not show transient zero-duration speed and preserves slow real throughput', () => {
    let now = 0;
    const output: string[] = [];
    const reporter = new ProgressReporter({ write: (text) => output.push(text), tty: false, now: () => now, intervalMs: 5000 });
    reporter.stage('Hashing firmware', 100);
    reporter.bytes(100, 100);
    reporter.finish('complete');
    expect(output.join('')).toContain('100.0% | 100 B / 100 B | 0 ms — COMPLETE');
    expect(output.join('')).not.toContain('/s');

    const slow = new ProgressReporter({ write: (text) => output.push(text), tty: false, now: () => now, intervalMs: 5000 });
    slow.stage('Reading ota_1', 100);
    now = 10_000;
    slow.bytes(10, 100);
    slow.status('waiting for next chunk');
    expect(output.join('')).toContain('1 B/s');
    slow.finish('cancelled');
  });

  it('prints a non-TTY operation immediately and includes elapsed time for cancellation and failure', () => {
    let now = 0;
    const output: string[] = [];
    const reporter = new ProgressReporter({ write: (text) => output.push(text), tty: false, now: () => now, intervalMs: 1000 });
    reporter.stage('Connecting to ESP32-S3');
    expect(output.join('')).toContain('Connecting to ESP32-S3...\n');
    now = 1250;
    reporter.finish('cancelled');
    expect(output.join('')).toContain('CANCELLED (1.3s)');
    expect(output.join('')).not.toMatch(/[\r\u001b]/);

    const failed: string[] = [];
    const second = new ProgressReporter({ write: (text) => failed.push(text), tty: false, now: () => now, intervalMs: 1000 });
    second.stage('Reading otadata', 8192);
    now += 1750;
    second.bytes(4096, 8192);
    second.finish('failed');
    expect(failed.join('')).toContain('FAILED');
    expect(failed.join('')).toContain('1.8s — FAILED');
    expect(failed.join('')).not.toContain('COMPLETE');
    expect(failed.join('')).not.toContain('ETA 00:00');

    const cancelled: string[] = [];
    const third = new ProgressReporter({ write: (text) => cancelled.push(text), tty: false, now: () => now, intervalMs: 1000 });
    third.stage('Reading flash', 100);
    now += 850;
    third.bytes(50, 100);
    now += 900;
    third.finish('cancelled');
    expect(cancelled.join('')).toMatch(/50\.0% \| 50 B \/ 100 B \| \d+ B\/s \| 1\.8s — CANCELLED/);
    expect(cancelled.join('')).not.toContain('COMPLETE');
    expect(cancelled.join('')).not.toContain('ETA');
  });

  it('suppresses identical updates while preserving changed byte milestones', () => {
    let now = 0;
    const output: string[] = [];
    const reporter = new ProgressReporter({ write: (text) => output.push(text), tty: false, now: () => now, intervalMs: 1000 });
    reporter.stage('Connecting to ROM');
    reporter.status('waiting for ROM');
    reporter.status('waiting for ROM');
    now = 1000;
    reporter.finish('complete');
    const lines = output.join('').trimEnd().split('\n');
    expect(lines.filter((line) => line === 'Connecting to ROM...')).toHaveLength(1);
    expect(lines.at(-1)).toContain('Connecting to ROM DONE');
  });

  it('leaves no carriage return behind on cancellation or failure and allows redaction at the output boundary', () => {
    const output: string[] = [];
    const coordinator = new OutputCoordinator({ write: (text) => output.push(text), tty: true });
    const reporter = new ProgressReporter({ coordinator, tty: true, now: () => 0 });
    reporter.stage('Reading device 00:11:22:33:44:55', 100);
    reporter.finish('cancelled');
    const raw = output.join('');
    expect(raw.endsWith('\n')).toBe(true);
    expect(raw.endsWith('\r')).toBe(false);
    expect(redactOutput(raw)).not.toContain('00:11:22:33:44:55');
  });

  it('clears an active progress line on failure and preserves the partial completed-byte count', () => {
    let now = 0;
    const output: string[] = [];
    const coordinator = new OutputCoordinator({ write: (text) => output.push(text), tty: true });
    const reporter = new ProgressReporter({ coordinator, tty: true, now: () => now });
    reporter.stage('Reading ota_1', 100);
    now = 1000;
    reporter.bytes(30, 100);
    reporter.finish('failed');
    const rendered = output.join('');
    expect(rendered).toContain('30.0%');
    expect(rendered).toContain('FAILED');
    expect(rendered.endsWith('\n')).toBe(true);
    expect(rendered.endsWith('\r')).toBe(false);
  });

  it('keeps JSON stdout separate from coordinated stderr diagnostics', () => {
    const stderr: string[] = [];
    const stdout: string[] = [];
    const coordinator = new OutputCoordinator({ write: (text) => stderr.push(text), tty: false });
    const reporter = new ProgressReporter({ coordinator, tty: false, now: () => 0 });
    reporter.stage('Connecting to ROM');
    reporter.log('[esptool] connected');
    reporter.finish('complete');
    stdout.push(JSON.stringify({ outcome: 'OK' }));
    expect(JSON.parse(stdout.join(''))).toEqual({ outcome: 'OK' });
    expect(stderr.join('')).toContain('[esptool] connected\n');
    expect(stderr.join('')).not.toContain('\u001b');
  });

  it('suspends active TTY progress without restoring over readline input, then resumes on a fresh stage', () => {
    const output: string[] = [];
    const coordinator = new OutputCoordinator({ write: (text) => output.push(text), tty: true, width: () => 100 });
    const reporter = new ProgressReporter({ coordinator, tty: true, intervalMs: 10, now: () => 0 });
    reporter.stage('Pre-confirmation verification', 100);
    reporter.suspend();
    reporter.log('Waiting for confirmation');
    reporter.status('this progress update must stay hidden');
    const duringPrompt = output.join('');
    expect(duringPrompt).toContain('Waiting for confirmation\n');
    expect(duringPrompt).not.toContain('this progress update must stay hidden');
    reporter.resume();
    reporter.stage('Writing OTA metadata sector', 4096);
    expect(output.join('')).toContain('Writing OTA metadata sector');
    reporter.finish('cancelled');
  });
});
