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
 * selectors U+FE00..FE0F stay for the same reason. Outgoing text keeps them only where they
 * change what the reader sees (see `cleanOutgoing`).
 */
const UNSAFE =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uFFF9-\uFFFB]|(?![\u200C\u200D\uFE00-\uFE0F])\p{Default_Ignorable_Code_Point}/gu;
/** The braille blank: a visible character that shows nothing, used to make a display name look empty. */
const BLANK_LETTERS = /\u2800/g;
const LINE_BREAKS = /\r\n?|[\u2028\u2029\u0085]/g;
/** The base of a keycap such as 1️⃣. A selector stays after it only as part of the keycap, where the enclosing mark follows. */
const KEYCAP_BASE = /^[0-9#*]$/;
const KEYCAP_MARK = '\u20E3';
/** What a joiner may stand after inside an emoji sequence: a pictograph, a skin tone, or the emoji-style selector. */
const IN_EMOJI = /^[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F]$/u;
const PICTOGRAPH = /^\p{Extended_Pictographic}$/u;
/**
 * A letter or combining mark of a script whose shaping a joiner or a non-joiner changes: Arabic
 * (Persian, Urdu, Kurdish, Pashto), Syriac, and the Indic scripts. Their words need one there,
 * also at the end of a word, as in older Malayalam and Bengali spellings.
 */
const SHAPED =
  /^(?=[\p{L}\p{M}])[\p{scx=Arabic}\p{scx=Syriac}\p{scx=Devanagari}\p{scx=Bengali}\p{scx=Gurmukhi}\p{scx=Gujarati}\p{scx=Oriya}\p{scx=Tamil}\p{scx=Telugu}\p{scx=Kannada}\p{scx=Malayalam}\p{scx=Sinhala}]$/u;
/** Every space but the plain one: no-break, figure, thin, hair, ideographic and the like. Tab is not a space character here. */
const ODD_SPACES = /(?! )\p{Zs}/gu;

const TEXT_LIMIT = 5000;
const LINE_LIMIT = 128;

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
 * "letters", which make a line look empty, spaces at the end of a line, and stacks of empty
 * lines. Every space becomes a plain one. Joiners and variation selectors stay only where they
 * change what the reader sees:
 * - U+FE0E / U+FE0F, one, right after a pictograph, and U+FE0F inside a keycap; every other selector goes
 * - a joiner between an emoji (pictograph, skin tone or U+FE0F) and the pictograph after it
 * - a joiner or non-joiner, one, right after a letter or mark of a script that shapes with them
 * Anything else, a mark after a Latin letter included, could only carry bits nobody sees. What the
 * user approves has to be all there is.
 */
export function cleanOutgoing(value: string): string {
  const chars = Array.from(cleanText(value.replace(BLANK_LETTERS, ''), Number.MAX_SAFE_INTEGER).replace(ODD_SPACES, ' '));
  let kept = '';
  // The last character kept: whether a mark stays depends on what it attaches to as the reader sees it.
  let previous = '';
  for (const [index, char] of chars.entries()) {
    let keep = true;
    if (char === '\uFE0E' || char === '\uFE0F') {
      keep = PICTOGRAPH.test(previous) || (char === '\uFE0F' && KEYCAP_BASE.test(previous) && chars[index + 1] === KEYCAP_MARK);
    } else if (char >= '\uFE00' && char <= '\uFE0D') {
      keep = false;
    } else if (char === '\u200D') {
      keep = (IN_EMOJI.test(previous) && PICTOGRAPH.test(chars[index + 1] ?? '')) || SHAPED.test(previous);
    } else if (char === '\u200C') {
      keep = SHAPED.test(previous);
    }
    if (!keep) continue;
    kept += char;
    previous = char;
  }
  return kept.replace(/[^\S\n]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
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
