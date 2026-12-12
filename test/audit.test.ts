import { chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, textDigest } from '../src/safety/audit.js';

const WINDOWS = process.platform === 'win32';
const mode = (path: string) => statSync(path).mode & 0o777;
const FIXED = new Date('2026-12-03T10:20:30.456Z');

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'tgmcp-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const lines = (file: string) => readFileSync(file, 'utf8').split('\n').filter(Boolean);

describe('textDigest', () => {
  it('counts code points and gives a stable short digest', () => {
    const thumbs = '\u{1F44D}\u{1F3FD}';
    expect(textDigest(thumbs).text_chars).toBe(2);
    expect(textDigest('hello').text_chars).toBe(5);
    expect(textDigest('hello').text_sha256).toBe(textDigest('hello').text_sha256);
    expect(textDigest('hello').text_sha256).toMatch(/^[0-9a-f]{16}$/);
    expect(textDigest('hello').text_sha256).not.toBe(textDigest('hello ').text_sha256);
  });
});

describe('AuditLog', () => {
  it('appends one JSON object per line with an ISO timestamp, and never the message text', () => {
    const file = join(root, 'profile', 'audit.log');
    const log = new AuditLog(file, () => FIXED);
    const secret = 'my card PIN is 4321';
    log.write({ tool: 'send_message', event: 'attempt', chat_id: 42, ...textDigest(secret) });
    log.write({ tool: 'send_message', event: 'ok', chat_id: 42, message_id: 900, ...textDigest(secret) });

    const entries = lines(file).map((entry) => JSON.parse(entry) as Record<string, unknown>);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toEqual({ ts: '2026-12-03T10:20:30.456Z', tool: 'send_message', event: 'attempt', chat_id: 42, ...textDigest(secret) });
    expect(entries[1]).toMatchObject({ event: 'ok', message_id: 900 });
    expect(readFileSync(file, 'utf8')).not.toContain('PIN');
    expect(readFileSync(file, 'utf8')).not.toContain('4321');
  });

  it.skipIf(WINDOWS)('creates the log as a 0600 file inside a 0700 directory', () => {
    const file = join(root, 'profile', 'audit.log');
    new AuditLog(file, () => FIXED).write({ tool: 'mark_read', event: 'ok', chat_id: 1 });
    expect(mode(file)).toBe(0o600);
    expect(mode(dirname(file))).toBe(0o700);
  });

  it('when disabled, writes nothing', () => {
    const log = new AuditLog(null);
    log.write({ tool: 'send_message', event: 'attempt' });
    expect(readdirSync(root)).toEqual([]);
  });

  it('refuses to write when the log path is a directory, saying nothing was changed', () => {
    const file = join(root, 'profile', 'audit.log');
    mkdirSync(file, { recursive: true, mode: 0o700 });
    chmodSync(dirname(file), 0o700);
    const log = new AuditLog(file, () => FIXED);
    expect(() => log.write({ tool: 'send_message', event: 'attempt' })).toThrow(/audit log is not writable, so nothing was changed/);
  });

  it.skipIf(WINDOWS)('refuses to write to a log file other users can read', () => {
    const dir = join(root, 'profile');
    mkdirSync(dir, { mode: 0o700 });
    const file = join(dir, 'audit.log');
    writeFileSync(file, '');
    chmodSync(file, 0o644);
    const log = new AuditLog(file, () => FIXED);
    expect(() => log.write({ tool: 'send_message', event: 'attempt' })).toThrow(/nothing was changed.*TELEGRAM_AUDIT_LOG=off/);
    expect(readFileSync(file, 'utf8')).toBe('');
  });

  it.skipIf(WINDOWS)('refuses to write when the profile directory is too open', () => {
    const dir = join(root, 'profile');
    mkdirSync(dir);
    chmodSync(dir, 0o755);
    const log = new AuditLog(join(dir, 'audit.log'), () => FIXED);
    expect(() => log.write({ tool: 'send_message', event: 'attempt' })).toThrow(/nothing was changed/);
  });

  it('rotates a log over the size limit to <file>.1 and starts a fresh file', () => {
    const dir = join(root, 'profile');
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700);
    const file = join(dir, 'audit.log');
    const fd = openSync(file, 'w', 0o600);
    try {
      writeSync(fd, Buffer.alloc(5 * 1024 * 1024 + 1, 'x'));
    } finally {
      closeSync(fd);
    }
    const oldSize = statSync(file).size;

    new AuditLog(file, () => FIXED).write({ tool: 'send_message', event: 'ok', chat_id: 7 });

    expect(statSync(`${file}.1`).size).toBe(oldSize);
    expect(lines(file)).toHaveLength(1);
    expect(JSON.parse(lines(file)[0] ?? '')).toMatchObject({ event: 'ok', chat_id: 7 });
    if (!WINDOWS) expect(mode(file)).toBe(0o600);
  });

  it('keeps four full generations, newest first, and lets the fifth drop off', () => {
    const dir = join(root, 'profile');
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700);
    const file = join(dir, 'audit.log');
    const log = new AuditLog(file, () => FIXED);
    // Each round fills the current file past the limit with a marker of its own, then one entry rotates it away.
    for (const marker of ['a', 'b', 'c', 'd', 'e']) {
      writeFileSync(file, Buffer.alloc(5 * 1024 * 1024 + 1, marker), { mode: 0o600 });
      log.write({ tool: 'mark_read', event: 'ok', chat_id: 1 });
    }
    const firstByte = (path: string) => readFileSync(path).subarray(0, 1).toString();
    expect([1, 2, 3, 4].map((generation) => firstByte(`${file}.${generation}`))).toEqual(['e', 'd', 'c', 'b']);
    expect(readdirSync(dir).sort()).toEqual(['audit.log', 'audit.log.1', 'audit.log.2', 'audit.log.3', 'audit.log.4']);
  });
});
