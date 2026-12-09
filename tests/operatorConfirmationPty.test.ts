import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const phrase = 'ACTIVATE ota_0 SEQUENCE 5';
const fixture = join(process.cwd(), 'tests/fixtures/confirmationPty.mjs');
const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

function runPty(statePath: string, stderrPath?: string) {
  const program = `${shellQuote(process.execPath)} --import tsx ${shellQuote(fixture)}${stderrPath ? ` 2>${shellQuote(stderrPath)}` : ''}`;
  const child = spawn('script', ['-qec', program, '/dev/null'], { cwd: process.cwd(), stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, TERM: 'xterm-256color', WG_CONFIRM_STATE_PATH: statePath } });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const exit = new Promise<{ code: number | null; error?: Error }>((resolve) => {
    child.once('error', (error) => resolve({ code: null, error }));
    child.once('close', (code) => resolve({ code }));
  });

  function waitFor(text: string, occurrence = 1): Promise<string> {
    const count = () => stdout.split(text).length - 1;
    if (count() >= occurrence) return Promise.resolve(stdout);
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { cleanup(); reject(new Error(`Timed out waiting for PTY output: ${text}`)); }, 8_000);
      const onData = () => { if (count() >= occurrence) { cleanup(); resolve(stdout); } };
      const onClose = () => { cleanup(); reject(new Error(`PTY closed before output: ${text}\n${stdout}`)); };
      const cleanup = () => { clearTimeout(timeout); child.stdout.off('data', onData); child.off('close', onClose); };
      child.stdout.on('data', onData);
      child.on('close', onClose);
      onData();
    });
  }

  return {
    child,
    get stdout() { return stdout; },
    get stderr() { return stderr; },
    waitFor,
    write: (input: string) => child.stdin.write(input),
    exit,
    stop: () => { if (child.exitCode === null && !child.killed) child.kill('SIGKILL'); },
  };
}

describe('interactive OTA confirmation under a real pseudo-terminal', () => {
  it.skipIf(process.platform !== 'linux')('keeps the prompt visible and does not enter the writer until Enter submits the exact phrase', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wg-confirm-'));
    const state = join(dir, 'state');
    const pty = runPty(state);
    try {
      await pty.waitFor('Waiting for confirmation');
      pty.write(phrase);
      await pty.waitFor(phrase);
      expect(await readFile(state, 'utf8')).toBe('still-waiting\n');
      pty.write('\n');
      await pty.waitFor('WRITER_STARTED');
      const transcript = await pty.waitFor('Writing OTA metadata sector');
      const result = await pty.exit;
      expect(result.error).toBeUndefined();
      expect(result.code).toBe(0);
      const promptAt = transcript.indexOf('Waiting for confirmation');
      const phraseAt = transcript.indexOf(phrase, promptAt);
      const acceptedAt = transcript.indexOf('Confirmation accepted.');
      const writerAt = transcript.indexOf('WRITER_STARTED');
      const progressAt = transcript.indexOf('Writing OTA metadata sector');
      expect(await readFile(state, 'utf8')).toBe('accepted\n');
      expect(await readFile(`${state}.writes`, 'utf8')).toBe('1\n');
      expect(phraseAt).toBeGreaterThan(promptAt);
      expect(acceptedAt).toBeGreaterThan(phraseAt);
      expect(transcript.indexOf('Beginning OTA metadata transaction...', acceptedAt)).toBeGreaterThan(acceptedAt);
      expect(writerAt).toBeGreaterThan(acceptedAt);
      expect(progressAt).toBeGreaterThan(writerAt);
      expect(transcript).not.toContain('background progress');
    } finally { pty.stop(); await rm(dir, { recursive: true, force: true }); }
  });

  it.skipIf(process.platform !== 'linux')('rejects an incorrect phrase, retries, and starts only after the valid line is submitted', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wg-confirm-retry-'));
    const state = join(dir, 'state');
    const pty = runPty(state);
    try {
      await pty.waitFor('Waiting for confirmation');
      pty.write('WRONG PHRASE\n');
      await pty.waitFor('Confirmation mismatch');
      await pty.waitFor('1) Retry  2) Cancel');
      pty.write('1\n');
      await pty.waitFor('Waiting for confirmation', 2);
      pty.write(`${phrase}\n`);
      await pty.waitFor('WRITER_STARTED');
      const result = await pty.exit;
      expect(result.error).toBeUndefined();
      expect(result.code).toBe(0);
      expect(pty.stdout).toContain('Confirmation mismatch');
      expect(pty.stdout).toContain('no write has started');
      expect(await readFile(`${state}.writes`, 'utf8')).toBe('1\n');
    } finally { pty.stop(); await rm(dir, { recursive: true, force: true }); }
  });

  it.skipIf(process.platform !== 'linux')('cancels on Ctrl+C before Enter with zero writes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wg-confirm-cancel-'));
    const state = join(dir, 'state');
    const pty = runPty(state);
    try {
      await pty.waitFor('Waiting for confirmation');
      pty.write(phrase);
      await pty.waitFor(phrase);
      pty.write('\u0003');
      const transcript = await pty.waitFor('CONFIRMATION_ABORTED_NO_WRITE');
      const result = await pty.exit;
      expect(result.error).toBeUndefined();
      expect(result.code).toBe(0);
      expect(transcript).not.toContain('WRITER_STARTED');
      expect(await readFile(state, 'utf8')).toBe('still-waiting\n');
      expect(await readFile(`${state}.writes`, 'utf8')).toBe('0\n');
    } finally { pty.stop(); await rm(dir, { recursive: true, force: true }); }
  });

  it.skipIf(process.platform !== 'linux')('keeps the stdout prompt usable when stderr is redirected', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wg-confirm-redir-'));
    const state = join(dir, 'state');
    const stderr = join(dir, 'stderr.log');
    const pty = runPty(state, stderr);
    try {
      await pty.waitFor('Waiting for confirmation');
      pty.write(`${phrase}\n`);
      const transcript = await pty.waitFor('WRITER_STARTED');
      const result = await pty.exit;
      expect(result.error).toBeUndefined();
      expect(result.code).toBe(0);
      expect(transcript).not.toContain('\u001b[2K');
      expect(transcript).not.toContain('Preparing transaction');
      expect(await readFile(`${state}.writes`, 'utf8')).toBe('1\n');
      const diagnosticOutput = await readFile(stderr, 'utf8');
      expect(diagnosticOutput).not.toMatch(/\u001b\[[0-?]*[ -/]*[@-~]/);
      const acceptedAt = diagnosticOutput.indexOf('Confirmation accepted.');
      expect(acceptedAt).toBeGreaterThanOrEqual(0);
      expect(diagnosticOutput).toContain('Beginning OTA metadata transaction...');
      expect(diagnosticOutput).toContain('Writing OTA metadata sector');
      const backgroundAt = diagnosticOutput.indexOf('background progress');
      if (backgroundAt >= 0) expect(backgroundAt).toBeGreaterThan(acceptedAt);
    } finally { pty.stop(); await rm(dir, { recursive: true, force: true }); }
  });
});
