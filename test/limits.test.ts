import { describe, expect, it } from 'vitest';
import { LimitError } from '../src/errors.js';
import { DuplicateGuard, SendLimiter } from '../src/safety/limits.js';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;
const START = Date.UTC(2026, 0, 1);

function clock() {
  const state = { now: START };
  return { state, now: () => state.now };
}

function limitError(action: () => unknown): LimitError {
  try {
    action();
  } catch (error) {
    if (error instanceof LimitError) return error;
    throw error;
  }
  throw new Error('expected a LimitError');
}

describe('SendLimiter', () => {
  it('allows up to the per-minute limit, then refuses with the time left until the oldest send ages out', () => {
    const { state, now } = clock();
    const limiter = new SendLimiter(3, 100, now);
    limiter.acquire();
    state.now += 10 * SECOND;
    limiter.acquire();
    limiter.acquire();
    state.now += 5 * SECOND;
    const error = limitError(() => limiter.acquire());
    expect(error.message).toMatch(/3 messages per minute/);
    expect(error.retryAfterSeconds).toBe(45);
  });

  it('frees up once a minute has passed since the oldest send', () => {
    const { state, now } = clock();
    const limiter = new SendLimiter(2, 100, now);
    limiter.acquire();
    state.now += 30 * SECOND;
    limiter.acquire();
    state.now = START + MINUTE - 1;
    expect(() => limiter.acquire()).toThrow(LimitError);
    state.now = START + MINUTE;
    limiter.acquire();
    expect(() => limiter.acquire()).toThrow(LimitError);
  });

  it('holds the per-day limit across minutes and frees a slot 24 hours after the oldest send', () => {
    const { state, now } = clock();
    const limiter = new SendLimiter(60, 3, now);
    for (let i = 0; i < 3; i++) {
      limiter.acquire();
      state.now += 10 * MINUTE;
    }
    state.now += 2 * 60 * MINUTE;
    const error = limitError(() => limiter.acquire());
    expect(error.message).toMatch(/3 messages in 24 hours/);
    expect(error.retryAfterSeconds).toBe((DAY - 150 * MINUTE) / SECOND);

    state.now = START + DAY - 1;
    expect(() => limiter.acquire()).toThrow(LimitError);
    state.now = START + DAY;
    limiter.acquire();
    expect(() => limiter.acquire()).toThrow(LimitError);
  });

  it('counts every attempt, so failed sends cannot be retried in a tight loop', () => {
    const { now } = clock();
    const limiter = new SendLimiter(2, 100, now);
    // Two attempts whose sends then failed: there is nothing to give the slots back.
    limiter.acquire();
    limiter.acquire();
    expect(() => limiter.acquire()).toThrow(LimitError);
    expect(() => limiter.acquire()).toThrow(LimitError);
  });
});

describe('DuplicateGuard', () => {
  it('refuses the same text to the same chat after it was sent, naming the earlier message', () => {
    const { state, now } = clock();
    const guard = new DuplicateGuard(2 * MINUTE, now);
    guard.begin(42, 'hello', false).sent(901);
    state.now += 5 * SECOND;
    const error = limitError(() => guard.begin(42, 'hello', false));
    expect(error.message).toMatch(/already sent to this chat 5 s ago \(message 901\)/);
  });

  it('lets a different chat or a different text through', () => {
    const { now } = clock();
    const guard = new DuplicateGuard(2 * MINUTE, now);
    guard.begin(42, 'hello', false).sent(1);
    guard.begin(43, 'hello', false).sent(2);
    guard.begin(42, 'hello!', false).sent(3);
    guard.begin(42, 'Hello', false).sent(4);
  });

  it('lets a sent duplicate through when allowDuplicate is set', () => {
    const { now } = clock();
    const guard = new DuplicateGuard(2 * MINUTE, now);
    guard.begin(42, 'hello', false).sent(1);
    guard.begin(42, 'hello', true).sent(2);
    expect(() => guard.begin(42, 'hello', false)).toThrow(/message 2/);
  });

  it('refuses a twin of a send still in flight, even with allowDuplicate', () => {
    const { now } = clock();
    const guard = new DuplicateGuard(2 * MINUTE, now);
    const ticket = guard.begin(42, 'hello', false);
    expect(() => guard.begin(42, 'hello', true)).toThrow(/being sent to this chat right now/);
    ticket.sent(1);
  });

  it('keeps a pending send blocked even after the window has passed', () => {
    const { state, now } = clock();
    const guard = new DuplicateGuard(2 * MINUTE, now);
    guard.begin(42, 'hello', false);
    state.now += 10 * MINUTE;
    expect(() => guard.begin(42, 'hello', true)).toThrow(/right now/);
  });

  it('allows a retry after Telegram rejected the message', () => {
    const { now } = clock();
    const guard = new DuplicateGuard(2 * MINUTE, now);
    guard.begin(42, 'hello', false).rejected();
    guard.begin(42, 'hello', false).sent(7);
  });

  it('after an unconfirmed send, says delivery was never confirmed', () => {
    const { state, now } = clock();
    const guard = new DuplicateGuard(2 * MINUTE, now);
    guard.begin(42, 'hello', false).unknown();
    state.now += 3 * SECOND;
    const error = limitError(() => guard.begin(42, 'hello', false));
    expect(error.message).toMatch(/never confirmed it/);
    expect(error.message).toMatch(/get_messages/);
    guard.begin(42, 'hello', true).sent(8);
  });

  it('forgets entries once the window has passed', () => {
    const { state, now } = clock();
    const guard = new DuplicateGuard(2 * MINUTE, now);
    guard.begin(42, 'hello', false).sent(1);
    state.now += 2 * MINUTE - 1;
    expect(() => guard.begin(42, 'hello', false)).toThrow(LimitError);
    state.now += 1;
    guard.begin(42, 'hello', false).sent(2);
  });

  it('measures the window from when the send settled, not when it began', () => {
    const { state, now } = clock();
    const guard = new DuplicateGuard(2 * MINUTE, now);
    const ticket = guard.begin(42, 'hello', false);
    state.now += 90 * SECOND;
    ticket.sent(1);
    state.now += 60 * SECOND;
    expect(() => guard.begin(42, 'hello', false)).toThrow(/60 s ago/);
  });
});
