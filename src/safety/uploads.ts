import { createHash } from 'node:crypto';
import { type Stats, constants, lstatSync, realpathSync } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { AccessDeniedError, LimitError, UserInputError } from '../errors.js';
import { formatSize } from './limits.js';
import { cleanLine } from './untrusted.js';

/** A file of the upload folder, read for sending. */
export interface UploadFile {
  /** The name it has on disk, which is also the name the recipient sees. */
  name: string;
  /** Where it is, relative to the upload folder: what the user is shown, since two folders can hold the same name. */
  path: string;
  data: Uint8Array;
  /** SHA-256 of `data`, hex. */
  sha256: string;
}

/** Where send_file may take files from, and the folders it must never reach. */
interface UploadPlaces {
  uploadDir: string;
  /** TELEGRAM_MCP_HOME: the session and the audit log of every profile. */
  profileHome: string;
  /** Where downloads and exports land: other people's files and whole chats. */
  downloadDir: string;
}

/**
 * `inner` is `outer` or lies inside it. Both are resolved paths. Case and Unicode normalization are
 * ignored: on a case-insensitive file system (APFS, NTFS) `Downloads` and `downloads` are one
 * folder, and a part of a path that does not exist yet has no on-disk spelling to compare by.
 * Here refusing too much is the safe side.
 */
function isWithin(inner: string, outer: string): boolean {
  const folded = inner.normalize('NFC').toLowerCase();
  const around = outer.normalize('NFC').toLowerCase();
  return folded === around || folded.startsWith(around.endsWith(sep) ? around : around + sep);
}

/**
 * The path with its links resolved as far as it exists, in the spelling it has on disk, the rest
 * appended: two spellings of one folder compare equal even before the folder is created.
 * `realpathSync.native` asks the file system, which knows the spelling; the JavaScript version
 * keeps the case it was given.
 */
function realPath(path: string): string {
  const missing: string[] = [];
  let existing = resolve(path);
  for (;;) {
    try {
      return join(realpathSync.native(existing), ...missing);
    } catch {
      const parent = dirname(existing);
      if (parent === existing) return resolve(path);
      missing.unshift(basename(existing));
      existing = parent;
    }
  }
}

/**
 * Why an upload folder is unsafe, or `null`. Whatever is in the folder can be sent, so it must not
 * reach the session (the profile home, in either direction) nor hold what downloads and exports
 * write. A folder inside the download folder, like the default `outbox`, is fine: downloads land
 * beside it, never in it.
 */
export function uploadFolderProblem(places: UploadPlaces): string | null {
  const upload = realPath(places.uploadDir);
  const home = realPath(places.profileHome);
  const downloads = realPath(places.downloadDir);
  if (isWithin(upload, home) || isWithin(home, upload)) {
    return 'The upload folder (TELEGRAM_UPLOAD_DIR) must not be, contain or lie inside the profile home (TELEGRAM_MCP_HOME): send_file could send the session.';
  }
  if (isWithin(downloads, upload)) {
    return 'The upload folder (TELEGRAM_UPLOAD_DIR) must not be or contain the download folder (TELEGRAM_DOWNLOAD_DIR): send_file could send downloads and exported chats. Use a folder of its own, such as the default outbox inside the download folder.';
  }
  return null;
}

/** A failure of the local disk, by its code only: Node's message repeats the path. */
function diskError(error: unknown): Error {
  const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : null;
  if (code === 'ENOENT' || code === 'ENOTDIR') return new UserInputError('There is no such file in the upload folder.');
  if (code === 'ELOOP') return new AccessDeniedError('The file is a symbolic link. Only a regular file inside the upload folder can be sent.');
  if (error instanceof UserInputError || error instanceof AccessDeniedError || error instanceof LimitError) return error;
  return new Error(`Could not read the file (${code && /^[A-Z0-9_]+$/.test(code) ? code : 'unknown error'}).`);
}

/**
 * Reads one file of the upload folder for sending, or throws.
 *
 * The folder is the only place files leave from, so everything that could point out of it is
 * refused: a path that leads outside, a symbolic link (also one that points back inside), and a
 * file with a second hard link, which could be any file of the account seen through the folder.
 * The folder itself is checked again on its real path, since a link put in its place later could
 * lead to the session or the downloads. The file is opened once, without following a link, and
 * the bytes come from that open handle: whatever happens to the path after the checks does not
 * change what is sent. The size limit is checked on the opened file and again on the bytes read.
 */
export async function readUpload(places: UploadPlaces, requested: string, maxBytes: number): Promise<UploadFile> {
  const directory = places.uploadDir;
  let root: string;
  try {
    root = realpathSync.native(directory);
  } catch {
    throw new UserInputError(`The upload folder ${directory} does not exist. Ask the user to create it and put the file there (TELEGRAM_UPLOAD_DIR); do not create either yourself.`);
  }
  const problem = uploadFolderProblem({ ...places, uploadDir: root });
  if (problem) throw new AccessDeniedError(`${problem} Nothing is sent from it.`);
  const outside = new AccessDeniedError('The file is outside the upload folder (TELEGRAM_UPLOAD_DIR). Only files inside it can be sent.');
  if (requested.includes('\0')) throw new UserInputError('The file name holds a NUL character.');
  const path = resolve(root, requested);
  // Checked on the path as written before anything is looked up, so nothing outside is even probed. The folder may be reached through a link of its own.
  if (!path.startsWith(root + sep) && !path.startsWith(resolve(directory) + sep)) throw outside;

  let handle: FileHandle;
  let seen: Stats;
  let real: string;
  try {
    seen = lstatSync(path);
    if (seen.isSymbolicLink()) throw new AccessDeniedError('The file is a symbolic link. Only a regular file inside the upload folder can be sent.');
    real = realpathSync.native(path);
    // A directory link on the way could still lead out.
    if (!real.startsWith(root + sep)) throw outside;
    // Non-blocking, so that a named pipe put in place of a file cannot hang the call; a regular file reads the same either way.
    handle = await open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    throw diskError(error);
  }

  try {
    const opened = await handle.stat();
    // What was opened has to be what was checked: a file swapped in between is refused.
    if (seen.dev !== opened.dev || seen.ino !== opened.ino) throw new AccessDeniedError('The file changed while it was being checked. Try again.');
    if (!opened.isFile()) throw new UserInputError('This is not a regular file. Only a single file can be sent, not a directory or a device.');
    if (opened.nlink > 1) {
      throw new AccessDeniedError('The file has more than one hard link, so it may be another file of the account seen through the upload folder. Copy it into the folder instead.');
    }
    // The spelling the directory entry has, not the one the caller typed: that is the file's name.
    const name = basename(real);
    const shown = relative(root, real);
    // The name and the path go into the confirmation prompt, the name to the recipient: each has to show all of itself.
    if (cleanLine(name) !== name || cleanLine(shown, 1024) !== shown) {
      throw new UserInputError('The file name has characters that would not show (control, invisible or line-break characters) or is longer than 128 characters. Rename the file.');
    }
    if (opened.size === 0) throw new UserInputError('The file is empty, and Telegram does not send empty files.');
    let bytes = opened.size;
    let length = 0;
    // One byte more than announced, to notice a file that grows while it is read.
    const buffer = Buffer.allocUnsafe(bytes <= maxBytes ? bytes + 1 : 0);
    if (bytes <= maxBytes) {
      for (;;) {
        const { bytesRead } = await handle.read(buffer, length, buffer.byteLength - length, null);
        if (bytesRead === 0) break;
        length += bytesRead;
        if (length === buffer.byteLength) break;
      }
      bytes = length;
    }
    // Checked on what the file announced and again on what was read from it.
    if (bytes > maxBytes) {
      throw new LimitError(`The file is ${formatSize(bytes)}, above the ${formatSize(maxBytes)} limit (TELEGRAM_MAX_UPLOAD_MB).`);
    }
    if (length !== opened.size) throw new UserInputError('The file changed while it was being read. Try again once it is complete.');
    const data = buffer.subarray(0, length);
    return { name, path: shown, data, sha256: createHash('sha256').update(data).digest('hex') };
  } catch (error) {
    throw diskError(error);
  } finally {
    await handle.close();
  }
}
