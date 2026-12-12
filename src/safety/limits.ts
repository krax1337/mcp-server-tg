import { createHash } from 'node:crypto';
import { LimitError } from '../errors.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const MEGABYTE = 1_048_576;

/** A size as a person reads it in a limit or a prompt: kilobytes below a megabyte, megabytes from there. */
export function formatSize(bytes: number): string {
  return bytes < MEGABYTE ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / MEGABYTE).toFixed(1)} MB`;
}

/**
 * Caps how many messages one server process sends. Telegram restricts accounts that send in
 * bulk, and a model stuck in a loop sends in bulk. Attempts count, not successes, so a failing
 * send cannot be retried in a tight loop either.
 */
export class SendLimiter {
  private readonly stamps: number[] = [];

  constructor(
    readonly perMinute: number,
    readonly perDay: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Throws, with the time to wait where one helps, when `messages` sends would be refused right now. Reserves nothing. */
  check(messages = 1): void {
    const now = this.now();
    while (this.stamps.length > 0 && now - (this.stamps[0] ?? 0) >= DAY) this.stamps.shift();

    // One call that sends several messages (a forward) can be larger than a limit itself: no wait would let it through.
    const [limit, per, setting] = messages > this.perMinute ? [this.perMinute, 'per minute', 'TELEGRAM_SEND_PER_MINUTE'] : [this.perDay, 'in 24 hours', 'TELEGRAM_SEND_PER_DAY'];
    if (messages > limit) {
      throw new LimitError(`${messages} messages at once are more than the send limit of ${limit} ${per} (${setting}). Send at most ${limit} at a time, or ask the user to raise ${setting}.`);
    }
    if (this.stamps.length + messages > this.perDay) {
      throw new LimitError(`Send limit reached: ${this.perDay} messages in 24 hours (TELEGRAM_SEND_PER_DAY). Stop sending; do not retry.`);
    }
    const lastMinute = this.stamps.filter((stamp) => now - stamp < MINUTE);
    if (lastMinute.length + messages > this.perMinute) {
      const wait = Math.ceil(((lastMinute[lastMinute.length + messages - this.perMinute - 1] ?? now) + MINUTE - now) / 1000);
      throw new LimitError(`Send limit reached: ${this.perMinute} messages per minute (TELEGRAM_SEND_PER_MINUTE). Wait ${wait} s before sending again.`);
    }
  }

  /** Reserves `messages` sends, or throws with the time to wait. */
  acquire(messages = 1): void {
    this.check(messages);
    this.count(messages);
  }

  /** Counts attempts that never became sends, such as a confirmation the user turned down. */
  count(messages = 1): void {
    for (let i = 0; i < messages; i++) this.stamps.push(this.now());
  }
}

type Outcome = { state: 'pending' } | { state: 'sent'; messageId: number } | { state: 'unknown' };
type Entry = Outcome & { at: number };

export interface SendTicket {
  /** Telegram accepted the message. */
  sent(messageId: number): void;
  /** Telegram refused it: nothing was delivered, a retry is harmless. */
  rejected(): void;
  /** No answer (timeout, dropped connection): it may or may not have been delivered. */
  unknown(): void;
}

/**
 * Stops the same text from reaching the same chat twice within a short window. This is what
 * turns "the send timed out, retry" into a warning instead of a duplicate in someone's chat.
 */
export class DuplicateGuard {
  private readonly recent = new Map<string, Entry>();

  constructor(
    private readonly windowMs: number = 2 * MINUTE,
    private readonly now: () => number = Date.now,
  ) {}

  /** Throws when this send would be refused as a repeat. Registers nothing. */
  check(chatId: number, text: string, allowDuplicate: boolean): void {
    const now = this.now();
    for (const [key, entry] of this.recent) {
      if (entry.state !== 'pending' && now - entry.at >= this.windowMs) this.recent.delete(key);
    }

    const key = `${chatId}:${createHash('sha256').update(text).digest('hex')}`;
    const previous = this.recent.get(key);
    if (previous?.state === 'pending') {
      throw new LimitError('The same message is being sent to this chat right now. Wait for that call to finish.');
    }
    if (previous && !allowDuplicate) {
      const seconds = Math.max(1, Math.round((now - previous.at) / 1000));
      if (previous.state === 'sent') {
        throw new LimitError(
          `The same message was already sent to this chat ${seconds} s ago (message ${previous.messageId}). ` +
            'Pass allow_duplicate=true only if a second copy is really wanted.',
        );
      }
      throw new LimitError(
        `The same message was sent to this chat ${seconds} s ago and Telegram never confirmed it: it may have been delivered. ` +
          'Read the chat with get_messages first; pass allow_duplicate=true only if it is not there.',
      );
    }
  }

  /** Registers a send that is about to happen, or throws when it repeats a recent one. */
  begin(chatId: number, text: string, allowDuplicate: boolean): SendTicket {
    this.check(chatId, text, allowDuplicate);
    const key = `${chatId}:${createHash('sha256').update(text).digest('hex')}`;
    this.recent.set(key, { state: 'pending', at: this.now() });
    const settle = (outcome: Outcome | null) => {
      if (outcome) this.recent.set(key, { ...outcome, at: this.now() });
      else this.recent.delete(key);
    };
    return {
      sent: (messageId) => settle({ state: 'sent', messageId }),
      rejected: () => settle(null),
      unknown: () => settle({ state: 'unknown' }),
    };
  }
}

/**
 * At most `max` actions in any `windowMs`, for the changes that are not sends (reactions,
 * organizing, transcription, read receipts, drafts, downloads, exports) and for username lookups.
 * Attempts count, not successes, so a failing action cannot loop either. An action with a key
 * counts once per window however often it is repeated: asking again for a transcript Telegram is
 * still working on is the same transcription. With `repeats`, the same key is allowed only that
 * many times per window in all, so a loop on one key is bounded too.
 */
export class WindowLimit {
  /** `repeat` marks a key seen before in the window: it counts against `repeats`, not against `max`. */
  private readonly entries: { at: number; key: string | null; repeat: boolean }[] = [];

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
    /** The refusal, given the seconds until the next action is allowed. */
    private readonly refusal: (waitSeconds: number) => string,
    private readonly now: () => number = Date.now,
    private readonly repeats: { max: number; refusal: (waitSeconds: number) => string } | null = null,
  ) {}

  /** Reserves one action, or throws a `LimitError` with the time to wait. */
  acquire(key: string | null = null): void {
    const now = this.now();
    while (this.entries.length > 0 && now - (this.entries[0]?.at ?? 0) >= this.windowMs) this.entries.shift();
    const wait = (oldest: number | undefined) => Math.ceil(((oldest ?? now) + this.windowMs - now) / 1000);
    const same = key === null ? [] : this.entries.filter((entry) => entry.key === key);
    // Counted once while its first use is in the window; after that it is a new action again.
    if (same.some((entry) => !entry.repeat)) {
      if (!this.repeats) return;
      if (same.length >= this.repeats.max) throw new LimitError(this.repeats.refusal(wait(same[0]?.at)));
      this.entries.push({ at: now, key, repeat: true });
      return;
    }
    const counted = this.entries.filter((entry) => !entry.repeat);
    if (counted.length >= this.max) throw new LimitError(this.refusal(wait(counted[0]?.at)));
    this.entries.push({ at: now, key, repeat: false });
  }
}
