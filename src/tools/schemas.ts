import * as z from 'zod/v4';
import { UserInputError } from '../errors.js';
import { MEDIA_FILTERS } from '../telegram/gateway.js';

// The long form (where ids come from, that titles are no reference) is in the server instructions, once.
// The bounds are checked in a refine: as schema keywords they cost about 100 bytes in each of the ~20 tools that take a chat.
export const chatRef = z
  .union([z.string(), z.number()])
  .refine((value) => (typeof value === 'string' ? value.length >= 1 && value.length <= 300 : Number.isSafeInteger(value)), 'Not a chat reference')
  .describe('Chat id, @username, "me" or t.me link');

/** Telegram's message ids are signed 32-bit numbers. */
const MAX_MESSAGE_ID = 2_147_483_647;

export const messageId = z.number().int().positive().max(MAX_MESSAGE_ID);

/**
 * A place to read on from: 0 is the start of the chat. One below the largest id, because the
 * service asks Telegram for the window that starts one above it.
 */
export const afterId = z.number().int().min(0).max(MAX_MESSAGE_ID - 1);

export const chatType = z.enum(['user', 'bot', 'group', 'channel']).describe('user (private chat), bot, group or channel');

export const mediaFilter = z
  .enum(MEDIA_FILTERS)
  .describe('Only messages with this content: photo, video, photo_video, document, link, gif, voice, audio, round_video, mention (of me), pinned, poll');

const DATE_INPUT = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?)?$/;

/**
 * Kept a string in the schema (a transform has no JSON Schema form); `toDate` converts it. The
 * format is checked in a refine, not a `regex`, so the pattern stays out of every emitted schema.
 */
export const dateInput = z
  .string()
  .refine((value) => DATE_INPUT.test(value), { message: 'Use YYYY-MM-DD or an ISO date-time such as 2026-12-03T09:00', abort: true })
  .refine((value) => {
    const day = new Date(`${value.slice(0, 10)}T00:00:00Z`);
    return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === value.slice(0, 10) && !Number.isNaN(new Date(value).getTime());
  }, 'Not a real calendar date');

/**
 * A date without a time means the whole local day: its start for `since`, its end for `until`.
 * A date-time without an offset is local time.
 */
export function toDate(value: string | undefined, edge: 'start' | 'end'): Date | undefined {
  if (value === undefined) return undefined;
  if (value.length > 10) return new Date(value);
  const date = new Date(`${value}T00:00:00`);
  if (edge === 'end') date.setDate(date.getDate() + 1);
  return date;
}

/** Rejects a range that cannot match anything, with the reason, instead of returning nothing. */
export function dateRange(since: string | undefined, until: string | undefined): { since?: Date; until?: Date } {
  const range = { since: toDate(since, 'start'), until: toDate(until, 'end') };
  if (range.since && range.until && range.since >= range.until) throw new UserInputError('since must be earlier than until.');
  return range;
}
