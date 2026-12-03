import * as z from 'zod/v4';
import { UserInputError } from '../errors.js';
import { MEDIA_FILTERS } from '../telegram/gateway.js';

export const chatRef = z
  .union([z.string().min(1).max(300), z.number().int()])
  .describe('Chat: numeric id from list_chats, a public @username, "me" for Saved Messages, or a t.me link. Titles are not accepted.');

export const messageId = z.number().int().positive().max(2_147_483_647);

export const chatType = z.enum(['user', 'bot', 'group', 'channel']).describe('user (private chat), bot, group (incl. supergroups) or channel');

export const mediaFilter = z
  .enum(MEDIA_FILTERS)
  .describe('Only messages with this content: photo, video, photo_video, document, link, gif, voice, audio, round (video note), mention (of me), pinned, poll');

const DATE_INPUT = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?)?$/;

/** Kept a string in the schema (a transform has no JSON Schema form); `toDate` converts it. */
export const dateInput = z
  .string()
  .regex(DATE_INPUT, 'Use YYYY-MM-DD or an ISO date-time such as 2026-12-03T09:00')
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
