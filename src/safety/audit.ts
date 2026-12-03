import { createHash } from 'node:crypto';
import { appendFileSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { assertPrivate, ensurePrivateDir, pathExists } from './files.js';

const MAX_BYTES = 5 * 1024 * 1024;

export interface AuditRecord {
  tool: string;
  /** `attempt` is written before the action; `ok`, `failed`, `unconfirmed` or `declined` after it. */
  event: 'attempt' | 'ok' | 'failed' | 'unconfirmed' | 'declined';
  chat_id?: number;
  message_id?: number;
  reply_to?: number;
  topic_id?: number;
  /** Length and digest stand in for the text: the log proves what was sent without storing it. */
  text_chars?: number;
  text_sha256?: string;
  confirmed_by?: 'user' | 'not_required';
  file?: string;
  bytes?: number;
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

  get enabled(): boolean {
    return this.file !== null;
  }

  /** Throws when the log cannot be written; callers must then refuse the action. */
  write(record: AuditRecord): void {
    if (!this.file) return;
    try {
      if (!this.checked) {
        ensurePrivateDir(dirname(this.file));
        if (pathExists(this.file)) assertPrivate(this.file, 'file');
        this.checked = true;
      }
      if (pathExists(this.file) && statSync(this.file).size > MAX_BYTES) renameSync(this.file, `${this.file}.1`);
      appendFileSync(this.file, `${JSON.stringify({ ts: this.now().toISOString(), ...record })}\n`, { mode: 0o600 });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`The audit log is not writable, so nothing was changed (${detail}). Fix it or set TELEGRAM_AUDIT_LOG=off.`);
    }
  }
}
