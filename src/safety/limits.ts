import { createHash } from 'node:crypto';
import { LimitError } from '../errors.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/**
 * Caps how many messages one server process sends. Telegram restricts accounts that send in
 * bulk, and a model stuck in a loop sends in bulk. Attempts count, not successes, so a failing
 * send cannot be retried in a tight loop either.
 */
export class SendLimiter {
  private readonly stamps: number[] = [];

  constructor(
    private readonly perMinute: number,
    private readonly perDay: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Throws, with the time to wait, when a send would be refused right now. Reserves nothing. */
  check(): void {
    const now = this.now();
    while (this.stamps.length > 0 && now - (this.stamps[0] ?? 0) >= DAY) this.stamps.shift();

    if (this.stamps.length >= this.perDay) {
      const wait = Math.ceil(((this.stamps[0] ?? now) + DAY - now) / 1000);
      throw new LimitError(`Send limit reached: ${this.perDay} messages in 24 hours (TELEGRAM_SEND_PER_DAY). Stop sending; do not retry.`, wait);
    }
    const lastMinute = this.stamps.filter((stamp) => now - stamp < MINUTE);
    if (lastMinute.length >= this.perMinute) {
      const wait = Math.ceil(((lastMinute[0] ?? now) + MINUTE - now) / 1000);
      throw new LimitError(
        `Send limit reached: ${this.perMinute} messages per minute (TELEGRAM_SEND_PER_MINUTE). Wait ${wait} s before sending again.`,
        wait,
      );
    }
  }

  /** Reserves one send, or throws with the time to wait. */
  acquire(): void {
    this.check();
    this.count();
  }

  /** Counts an attempt that never became a send, such as a confirmation the user turned down. */
  count(): void {
    this.stamps.push(this.now());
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
