import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { cleanLine } from './untrusted.js';

/** Windows has no POSIX modes; there the profile directory is protected by the user profile's ACL. */
const POSIX = process.platform !== 'win32';

/**
 * Refuses a credential path that other users could read or that is a symbolic link.
 * Same idea as ssh refusing a world-readable key: the session file is full access to the account.
 */
export function assertPrivate(path: string, kind: 'directory' | 'file'): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) throw new Error(`${path} is a symbolic link; refusing to keep Telegram credentials behind it.`);
  if (kind === 'directory' ? !stat.isDirectory() : !stat.isFile()) throw new Error(`${path} is not a ${kind}.`);
  if (!POSIX) return;
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new Error(`${path} belongs to another user; refusing to use it for Telegram credentials.`);
  }
  if ((stat.mode & 0o077) !== 0) {
    const mode = (stat.mode & 0o777).toString(8).padStart(3, '0');
    const quoted = `'${path.replaceAll("'", "'\\''")}'`;
    throw new Error(`${path} is accessible to other users (mode ${mode}). Fix it with: chmod ${kind === 'directory' ? '700' : '600'} ${quoted}`);
  }
}

/** Creates the directory `0700` if needed, then checks it. */
export function ensurePrivateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  assertPrivate(path, 'directory');
}

/** Whether something is at `path`. Only "no such file" means no: a permission error is thrown as what it is. */
export function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return false;
    throw error;
  }
}

/** Reads a private file, or `null` when it does not exist. Throws when its permissions are too open. */
export function readPrivateFile(path: string): string | null {
  if (!pathExists(path)) return null;
  assertPrivate(path, 'file');
  return readFileSync(path, 'utf8');
}

/** Writes `0600` through a temporary file and a rename, so a crash never leaves half a file. */
export function writePrivateFile(path: string, data: string): void {
  ensurePrivateDir(dirname(path));
  const temporary = `${path}.${process.pid}.tmp`;
  const fd = openSync(temporary, 'w', 0o600);
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, path);
}

/** Deletes a file. `false` when there was none; any other failure is thrown, so it is never reported as "nothing there". */
export function removeIfExists(path: string): boolean {
  try {
    unlinkSync(path);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Longest name `safeFileName` returns, in UTF-8 bytes. File systems limit a name to 255 bytes,
 * not characters, and the download prefix and a `-49` counter still have to fit beside it.
 */
const MAX_NAME_BYTES = 150;

/**
 * Turns a file name chosen by whoever sent the file into a harmless one: no directories,
 * no leading dots, no control or shell-special characters, bounded length.
 */
export function safeFileName(suggested: string | null, fallback: string): string {
  const last = (suggested ?? '').split(/[\\/]/).pop() ?? '';
  // No length cap at this step: the cap below keeps the extension, a cut here would drop it.
  let name = cleanLine(last.normalize('NFC'), Number.MAX_SAFE_INTEGER)
    .replace(/[^\p{L}\p{N} ._()+@,=-]/gu, '_')
    .replace(/_{2,}/g, '_')
    .replace(/^[.\s_-]+/, '')
    .replace(/[.\s]+$/, '');
  if (!name) name = fallback;
  if (Buffer.byteLength(name) <= MAX_NAME_BYTES) return name;

  const extension = /\.[\p{L}\p{N}]{1,10}$/u.exec(name)?.[0] ?? '';
  let budget = MAX_NAME_BYTES - Buffer.byteLength(extension);
  let stem = '';
  for (const char of name.slice(0, name.length - extension.length)) {
    budget -= Buffer.byteLength(char);
    if (budget < 0) break;
    stem += char;
  }
  return `${stem}${extension}`;
}

export interface OpenedDownload {
  path: string;
  fd: number;
}

/**
 * Creates a new file inside the download directory and returns it open for writing.
 * `wx` never overwrites and never follows a symbolic link at the target; the resolved path is
 * checked to stay inside the directory.
 */
export function openDownload(directory: string, prefix: string, suggested: string | null, fallback: string): OpenedDownload {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const root = realpathSync(directory);
  const base = `${prefix}_${safeFileName(suggested, fallback)}`;
  const dot = base.lastIndexOf('.');
  const [stem, extension] = dot > prefix.length + 1 ? [base.slice(0, dot), base.slice(dot)] : [base, ''];

  for (let attempt = 0; attempt < 50; attempt++) {
    const path = join(root, attempt === 0 ? base : `${stem}-${attempt}${extension}`);
    if (!path.startsWith(root + sep)) throw new Error('Refusing to write outside the download directory.');
    try {
      return { path, fd: openSync(path, 'wx', 0o600) };
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
    }
  }
  throw new Error(
    'The download folder already holds 50 files of this name. Ask the user to move or delete the earlier copies, then try again.',
  );
}
