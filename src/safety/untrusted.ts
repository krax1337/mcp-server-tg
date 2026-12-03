import { inspect } from 'node:util';

/**
 * Characters removed from everything other people wrote before it reaches the model, and from
 * what the model writes before it reaches the user's confirmation prompt and other people:
 * - C0/C1 controls except tab and newline (terminal escapes, NUL)
 * - every character Unicode marks as invisible by default (Default_Ignorable_Code_Point):
 *   zero-width space, word joiner, soft hyphen, BOM, LRM/RLM, the bidirectional embeddings,
 *   overrides and isolates that reorder what a human sees, the Tags block and the variation
 *   selector supplement that can carry text a model reads and a person cannot ("ASCII
 *   smuggling"), the Hangul fillers that make a name look empty, and the rest of that class
 * - interlinear annotation marks, which are format characters outside that class
 *
 * ZWJ / ZWNJ stay: emoji sequences and several scripts need them. The emoji variation
 * selectors U+FE00..FE0F stay for the same reason.
 */
const UNSAFE =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uFFF9-\uFFFB]|(?![\u200C\u200D\uFE00-\uFE0F])\p{Default_Ignorable_Code_Point}/gu;
/** The braille blank: a visible character that shows nothing, used to make a display name look empty. */
const BLANK_LETTERS = /\u2800/g;
const LINE_BREAKS = /\r\n?|[\u2028\u2029\u0085]/g;

export const TEXT_LIMIT = 5000;
export const LINE_LIMIT = 128;

function truncate(value: string, max: number): string {
  const chars = Array.from(value);
  if (chars.length <= max) return value;
  return `${chars.slice(0, max).join('')}… [+${chars.length - max} chars]`;
}

/** Multi-line body text: message text, captions, bios. */
export function cleanText(value: string, max: number = TEXT_LIMIT): string {
  const cleaned = value.toWellFormed().replace(LINE_BREAKS, '\n').replace(UNSAFE, '');
  return truncate(cleaned.trim(), max);
}

/**
 * Text the model wrote, before the user is asked to approve it and before it goes out. It passes
 * the same filter as incoming text, and loses what would push part of it out of sight: blank
 * "letters", which make a line look empty, and stacks of empty lines. What the user approves has
 * to be all there is.
 */
export function cleanOutgoing(value: string): string {
  return cleanText(value.replace(BLANK_LETTERS, ''), Number.MAX_SAFE_INTEGER).replace(/\n(?:[^\S\n]*\n){2,}/g, '\n\n');
}

/** A single-line label: names, titles, file names, mime types. */
export function cleanLine(value: string, max: number = LINE_LIMIT): string {
  const cleaned = value.toWellFormed().replace(LINE_BREAKS, ' ').replace(UNSAFE, '').replace(BLANK_LETTERS, '').replace(/\s+/gu, ' ');
  return truncate(cleaned.trim(), max);
}

/**
 * Text written by someone else (message bodies, names, titles, file names, bios).
 *
 * The raw value can only leave through `text()` or `line()`, which sanitize it. Serializing an
 * `Untrusted` directly throws, and interpolating it yields a placeholder, so a code path that
 * forgets to sanitize fails closed instead of handing raw third-party text to the model.
 */
export class Untrusted {
  readonly #raw: string;

  private constructor(raw: string) {
    this.#raw = raw;
  }

  static of(value: string | null | undefined): Untrusted {
    return new Untrusted(value ?? '');
  }

  /** `null` for empty input, so optional fields stay optional. */
  static orNull(value: string | null | undefined): Untrusted | null {
    return value ? new Untrusted(value) : null;
  }

  /** Empty once sanitized: a string of invisible characters counts as empty. */
  get isEmpty(): boolean {
    return cleanText(this.#raw, 1) === '';
  }

  /** Sanitized multi-line text. */
  text(max: number = TEXT_LIMIT): string {
    return cleanText(this.#raw, max);
  }

  /** Sanitized single-line label. */
  line(max: number = LINE_LIMIT): string {
    return cleanLine(this.#raw, max);
  }

  /** The raw value, for matching and hashing only. NEVER put the result into tool output or an error. */
  unsafeRaw(): string {
    return this.#raw;
  }

  toJSON(): never {
    throw new Error('Unsanitized Telegram content reached JSON output; call .text() or .line() first');
  }

  toString(): string {
    return '[unsanitized]';
  }

  [inspect.custom](): string {
    return '[Untrusted]';
  }
}
