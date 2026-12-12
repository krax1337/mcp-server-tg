import { createHash } from 'node:crypto';
import { appendFileSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { assertPrivate, ensurePrivateDir, pathExists } from './files.js';

const MAX_BYTES = 5 * 1024 * 1024;
/** Full logs kept besides the current one, as `<file>.1` (newest) to `<file>.4`. */
const GENERATIONS = 4;

/** How a confirmation ended without a yes: the user said no, or the client gave up on the call while the prompt was open. */
export type Unapproved = 'declined' | 'cancelled';

export interface AuditRecord {
  tool: string;
  /**
   * `attempt` is written before the action; `ok`, `failed` or `unconfirmed` after it. `declined`
   * and `cancelled` stand alone: nothing was attempted.
   */
  event: 'attempt' | 'ok' | 'failed' | 'unconfirmed' | Unapproved;
  chat_id?: number;
  message_id?: number;
  reply_to?: number;
  topic_id?: number;
  /** Length and digest stand in for the text: the log proves what was sent without storing it. */
  text_chars?: number;
  text_sha256?: string;
  confirmed_by?: 'user' | 'not_required';
  /** When a scheduled message goes out (ISO, UTC); `message_id` is then its scheduled id. */
  send_at?: string;
  file?: string;
  bytes?: number;
  /** Digest of a sent file's content, standing in for it like `text_sha256` does for text. */
  file_sha256?: string;
  /** A forward: the chat the messages came from (`chat_id` is where they went) and their ids there. */
  from_chat_id?: number;
  message_ids?: number[];
  /** New messages, when one call sent more than one (a forward); a single one is `message_id`. */
  sent_ids?: number[];
  /** Messages an export wrote. */
  messages?: number;
  /** What an organize or reaction call changed, e.g. `archive,mute:forever` or `reaction:👍`. */
  change?: string;
  /** A transcript Telegram had not finished when the call returned. */
  pending?: boolean;
  /** The steps of `change` carried out before a later one failed. */
  done?: string;
  error?: string;
}

export function textDigest(text: string): { text_chars: number; text_sha256: string } {
  return { text_chars: Array.from(text).length, text_sha256: createHash('sha256').update(text).digest('hex').slice(0, 16) };
}

/**
 * Append-only record of everything this server changed: one JSON object per line.
 * A write that cannot be logged is not performed, so there is no unrecorded send.
 */
export class AuditLog {
  private checked = false;

  constructor(
    readonly file: string | null,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Throws when the log cannot be written; callers must then refuse the action. */
  write(record: AuditRecord): void {
    if (!this.file) return;
    try {
      if (!this.checked) {
        ensurePrivateDir(dirname(this.file));
        if (pathExists(this.file)) assertPrivate(this.file, 'file');
        this.checked = true;
      }
      if (pathExists(this.file) && statSync(this.file).size > MAX_BYTES) {
        // The oldest generation drops off and every other moves one down, so a burst of entries cannot push out the hour before it.
        for (let generation = GENERATIONS - 1; generation >= 1; generation--) {
          const older = `${this.file}.${generation}`;
          if (pathExists(older)) renameSync(older, `${this.file}.${generation + 1}`);
        }
        renameSync(this.file, `${this.file}.1`);
      }
      appendFileSync(this.file, `${JSON.stringify({ ts: this.now().toISOString(), ...record })}\n`, { mode: 0o600 });
    } catch (error) {
      // The model reads this error, so it gets the disk's error code and not the path, which names the user's home folder.
      const code = error instanceof Error && 'code' in error && typeof error.code === 'string' && /^[A-Z0-9_]+$/.test(error.code) ? error.code : null;
      const detail = code ?? 'it or its folder is not private to this user, is not a plain file, or is a link';
      throw new Error(`The audit log is not writable, so nothing was changed (${detail}). Fix it or set TELEGRAM_AUDIT_LOG=off.`);
    }
  }
}
