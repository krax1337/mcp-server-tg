import { chmodSync, closeSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assertPrivate, ensurePrivateDir, openDownload, pathExists, readPrivateFile, removeIfExists, safeFileName, writePrivateFile } from '../src/safety/files.js';

const WINDOWS = process.platform === 'win32';
const mode = (path: string) => statSync(path).mode & 0o777;

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'tgmcp-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function privateFile(name: string, content = 'secret'): string {
  const path = join(root, name);
  writeFileSync(path, content);
  chmodSync(path, 0o600);
  return path;
}

describe('assertPrivate', () => {
  it.skipIf(WINDOWS)('accepts a 0700 directory and a 0600 file', () => {
    chmodSync(root, 0o700);
    assertPrivate(root, 'directory');
    assertPrivate(privateFile('session.db'), 'file');
  });

  it.skipIf(WINDOWS)('refuses a group- or world-accessible directory with a chmod 700 fix', () => {
    for (const bits of [0o750, 0o705, 0o770]) {
      chmodSync(root, bits);
      expect(() => assertPrivate(root, 'directory')).toThrow(/accessible to other users.*chmod 700 /);
    }
    chmodSync(root, 0o700);
  });

  it.skipIf(WINDOWS)('refuses a group- or world-readable file with a chmod 600 fix that quotes the path', () => {
    const path = privateFile("it's.db");
    for (const bits of [0o640, 0o604, 0o660]) {
      chmodSync(path, bits);
      expect(() => assertPrivate(path, 'file')).toThrow(/accessible to other users.*chmod 600 '.*it'\\''s\.db'/);
    }
  });

  it('refuses a symbolic link, even to a private file', () => {
    const target = privateFile('real.db');
    const link = join(root, 'link.db');
    symlinkSync(target, link);
    expect(() => assertPrivate(link, 'file')).toThrow(/symbolic link/);
  });

  it('refuses a file where a directory is expected, and a directory where a file is expected', () => {
    const path = privateFile('file');
    expect(() => assertPrivate(path, 'directory')).toThrow(/is not a directory/);
    expect(() => assertPrivate(root, 'file')).toThrow(/is not a file/);
  });
});

describe('ensurePrivateDir, writePrivateFile, readPrivateFile', () => {
  it.skipIf(WINDOWS)('creates nested directories as 0700', () => {
    const nested = join(root, 'a', 'b', 'c');
    ensurePrivateDir(nested);
    expect(mode(join(root, 'a'))).toBe(0o700);
    expect(mode(join(root, 'a', 'b'))).toBe(0o700);
    expect(mode(nested)).toBe(0o700);
  });

  it.skipIf(WINDOWS)('refuses an existing directory that is too open instead of using it', () => {
    const open = join(root, 'open');
    mkdirSync(open);
    chmodSync(open, 0o755);
    expect(() => ensurePrivateDir(open)).toThrow(/chmod 700/);
  });

  it.skipIf(WINDOWS)('writes a 0600 file inside a new 0700 directory', () => {
    const path = join(root, 'profile', 'profile.json');
    writePrivateFile(path, '{"a":1}');
    expect(mode(path)).toBe(0o600);
    expect(mode(dirname(path))).toBe(0o700);
    expect(readPrivateFile(path)).toBe('{"a":1}');
  });

  it('replaces a file atomically, leaving no temporary file behind', () => {
    const dir = join(root, 'p');
    const path = join(dir, 'profile.json');
    writePrivateFile(path, 'first');
    writePrivateFile(path, 'second');
    expect(readPrivateFile(path)).toBe('second');
    expect(readdirSync(dir)).toEqual(['profile.json']);
  });

  it.skipIf(WINDOWS)('replacing a too-open file leaves a 0600 file', () => {
    const dir = join(root, 'p');
    mkdirSync(dir, { mode: 0o700 });
    const path = join(dir, 'profile.json');
    writeFileSync(path, 'old');
    chmodSync(path, 0o644);
    writePrivateFile(path, 'new');
    expect(mode(path)).toBe(0o600);
  });

  it('readPrivateFile returns null for a missing file', () => {
    expect(readPrivateFile(join(root, 'missing.json'))).toBeNull();
  });

  it.skipIf(WINDOWS)('readPrivateFile refuses a file other users can read', () => {
    const path = privateFile('profile.json');
    chmodSync(path, 0o644);
    expect(() => readPrivateFile(path)).toThrow(/chmod 600/);
  });
});

describe('removeIfExists', () => {
  it('says whether there was a file, and throws when one could not be removed', () => {
    const path = privateFile('session.db');
    expect(removeIfExists(path)).toBe(true);
    expect(readdirSync(root)).toEqual([]);
    expect(removeIfExists(path)).toBe(false);
    // A failure other than "no such file" must not read as "there was nothing to remove".
    mkdirSync(join(root, 'session.db-wal'));
    expect(() => removeIfExists(join(root, 'session.db-wal'))).toThrow();
  });

  it.skipIf(WINDOWS || process.getuid?.() === 0)('pathExists says no only for a missing file, and reports a folder it may not look into', () => {
    expect(pathExists(join(root, 'missing'))).toBe(false);
    expect(pathExists(join(root, 'missing', 'deeper'))).toBe(false);
    const closed = join(root, 'closed');
    mkdirSync(closed, { mode: 0o000 });
    try {
      expect(() => pathExists(join(closed, 'session.db'))).toThrow(/EACCES/);
    } finally {
      chmodSync(closed, 0o700);
    }
  });
});

describe('safeFileName', () => {
  const SAFE = /^[\p{L}\p{N} ._()+@,=-]+$/u;

  it('drops directory parts, both / and \\ separated', () => {
    expect(safeFileName('../../etc/passwd', 'file')).toBe('passwd');
    expect(safeFileName('..\\..\\x.sh', 'file')).toBe('x.sh');
    expect(safeFileName('/abs/path/report.pdf', 'file')).toBe('report.pdf');
  });

  it('strips leading dots and dashes so the file is neither hidden nor an option', () => {
    expect(safeFileName('.bashrc', 'file')).toBe('bashrc');
    expect(safeFileName('-rf.txt', 'file')).toBe('rf.txt');
    expect(safeFileName('...--.ssh', 'file')).toBe('ssh');
  });

  it('removes NUL, newlines and escape sequences', () => {
    const name = safeFileName('a\u{0}b\nc\u{1B}[31m.txt', 'file');
    expect(name).toMatch(SAFE);
    expect(name).not.toMatch(/[\u{0}-\u{1F}\u{7F}]/u);
    expect(name.endsWith('.txt')).toBe(true);
  });

  it('removes bidi overrides that would disguise the real extension', () => {
    const name = safeFileName('invoice\u{202E}fdp.exe', 'file');
    expect(name).toBe('invoicefdp.exe');
  });

  it('replaces shell metacharacters', () => {
    for (const input of ['$(rm -rf ~).txt', '`id`.txt', 'a;rm -rf.txt', 'a|sh.txt', 'a&b>c<d.txt', "it's \"quoted\".txt"]) {
      const name = safeFileName(input, 'file');
      expect(name).toMatch(SAFE);
      expect(name).not.toMatch(/[$`;|&<>~'"]/);
    }
  });

  it('keeps Cyrillic names, composed to NFC', () => {
    expect(safeFileName('Отчёт 2026.pdf', 'file')).toBe('Отчёт 2026.pdf');
    expect(safeFileName('Отче\u{0308}т.pdf', 'file')).toBe('Отчёт.pdf');
  });

  it('uses the fallback for an empty, missing or dots-only name', () => {
    expect(safeFileName('', 'photo_1.jpg')).toBe('photo_1.jpg');
    expect(safeFileName(null, 'photo_1.jpg')).toBe('photo_1.jpg');
    expect(safeFileName('...', 'photo_1.jpg')).toBe('photo_1.jpg');
    expect(safeFileName('../..', 'photo_1.jpg')).toBe('photo_1.jpg');
    expect(safeFileName('\u{200B}\u{202E}', 'photo_1.jpg')).toBe('photo_1.jpg');
  });

  it('bounds a long name to 150 bytes and keeps its extension', () => {
    const name = safeFileName(`${'a'.repeat(496)}.pdf`, 'file');
    expect(Buffer.byteLength(name)).toBe(150);
    expect(name.endsWith('.pdf')).toBe(true);
    expect(name).toMatch(SAFE);
  });

  it('counts bytes, not characters: a file system allows 255 bytes for a name', () => {
    // A hundred three-byte letters fit a limit counted in characters and then fail at open(), with the name in the error.
    const wide = safeFileName(`${'文'.repeat(100)}.pdf`, 'file');
    expect(Buffer.byteLength(wide)).toBeLessThanOrEqual(150);
    expect(wide).toMatch(/^文+\.pdf$/u);
    // Four-byte letters are never cut in half.
    const bold = safeFileName(`${'𝐀'.repeat(100)}.txt`, 'file');
    expect(Buffer.byteLength(bold)).toBeLessThanOrEqual(150);
    expect(bold).toMatch(/^𝐀+\.txt$/u);
  });
});

describe('openDownload', () => {
  function write(fd: number, data: string): void {
    try {
      writeSync(fd, data);
    } finally {
      closeSync(fd);
    }
  }

  it('creates the file inside the directory, private to the user', () => {
    const dir = join(root, 'downloads');
    const { path, fd } = openDownload(dir, 'msg42', 'report.pdf', 'file');
    write(fd, 'pdf');
    expect(dirname(path)).toBe(realpathSync(dir));
    expect(path.endsWith('msg42_report.pdf')).toBe(true);
    if (!WINDOWS) expect(mode(path)).toBe(0o600);
  });

  it('keeps a hostile name inside the directory', () => {
    const dir = join(root, 'downloads');
    const { path, fd } = openDownload(dir, 'msg42', '../../../../tmp/evil.sh', 'file');
    closeSync(fd);
    expect(dirname(path)).toBe(realpathSync(dir));
    expect(readdirSync(root)).toEqual(['downloads']);
  });

  it('stops at the 51st copy of a name and says what the user can do about it', () => {
    const dir = join(root, 'downloads');
    for (let copy = 0; copy < 50; copy++) closeSync(openDownload(dir, 'msg42', 'report.pdf', 'file').fd);
    expect(() => openDownload(dir, 'msg42', 'report.pdf', 'file')).toThrow('Ask the user to move or delete the earlier copies');
  });

  it('never overwrites: a second download with the same name gets a new path', () => {
    const dir = join(root, 'downloads');
    const first = openDownload(dir, 'msg42', 'report.pdf', 'file');
    write(first.fd, 'first');
    const second = openDownload(dir, 'msg42', 'report.pdf', 'file');
    write(second.fd, 'second');
    expect(second.path).not.toBe(first.path);
    expect(second.path.endsWith('msg42_report-1.pdf')).toBe(true);
    expect(readFileSync(first.path, 'utf8')).toBe('first');
    expect(readFileSync(second.path, 'utf8')).toBe('second');
  });

  it('does not follow a symbolic link planted at the target name', () => {
    const dir = join(root, 'downloads');
    mkdirSync(dir, { mode: 0o700 });
    const victim = privateFile('victim.txt', 'untouched');
    symlinkSync(victim, join(dir, 'msg42_report.pdf'));
    const { path, fd } = openDownload(dir, 'msg42', 'report.pdf', 'file');
    write(fd, 'payload');
    expect(path).not.toBe(join(realpathSync(dir), 'msg42_report.pdf'));
    expect(readFileSync(victim, 'utf8')).toBe('untouched');
    expect(readFileSync(path, 'utf8')).toBe('payload');
  });
});
