import { UserInputError } from '../errors.js';

/** How a chat can be named: Saved Messages, a marked numeric id, or a public username. */
export type ChatRef = { kind: 'self' } | { kind: 'id'; id: number } | { kind: 'username'; username: string };

export interface ParsedRef {
  ref: ChatRef;
  /** Message a link points at. */
  messageId?: number;
  /** Forum topic a link points at. */
  topicId?: number;
}

export const CHAT_REF_HELP =
  'Use a numeric chat id from list_chats, a public @username, "me" for Saved Messages, or a t.me link to a public chat or message.';

const USERNAME = /^[a-z][a-z0-9_]{2,31}$/;
/** Lookups go through `Object.hasOwn`: the keys come from the caller, and `constructor` must not match. */
const SELF_WORDS: Record<string, true> = { me: true, self: true, saved: true };
/** First path segments of t.me that are features, not usernames. */
const RESERVED_PATHS: Record<string, true> = {
  joinchat: true,
  addstickers: true,
  addemoji: true,
  addlist: true,
  addtheme: true,
  share: true,
  proxy: true,
  socks: true,
  login: true,
  iv: true,
  setlanguage: true,
  bg: true,
  invoice: true,
  giftcode: true,
  boost: true,
  contact: true,
  confirmphone: true,
  nft: true,
  stars: true,
  m: true,
  a: true,
  k: true,
  z: true,
};
/** Marked id ranges, as mtcute reads them: users are positive, basic groups negative, channels sit below -10^12. */
const MAX_USER_ID = 1_099_511_627_775;
const MIN_GROUP_ID = -999_999_999_999;
const CHANNEL_ID_BASE = -1_000_000_000_000;

function parseId(text: string): number {
  const id = Number(text);
  const valid = Number.isSafeInteger(id) && (id > 0 ? id <= MAX_USER_ID : id < 0 && (id >= MIN_GROUP_ID || id < CHANNEL_ID_BASE));
  if (!valid) throw new UserInputError(`"${shorten(text)}" is not a valid chat id. ${CHAT_REF_HELP}`);
  return id;
}

function positiveInt(text: string | undefined | null): number | undefined {
  if (!text || !/^\d{1,12}$/.test(text)) return undefined;
  const value = Number(text);
  return value > 0 ? value : undefined;
}

function username(text: string, original: string): ChatRef {
  const name = text.toLowerCase();
  if (!USERNAME.test(name)) throw new UserInputError(`"${shorten(original)}" is not a chat reference. ${CHAT_REF_HELP}`);
  return { kind: 'username', username: name };
}

/** Echoes at most a short, printable slice of what the caller passed. */
function shorten(value: string): string {
  const printable = value.replace(/[^\x20-\x7E]/g, '?');
  return printable.length > 60 ? `${printable.slice(0, 60)}…` : printable;
}

/** Channel id from a `t.me/c/<id>/…` link, in marked form. */
function channelId(text: string, original: string): ChatRef {
  if (!/^[1-9]\d{0,14}$/.test(text)) throw new UserInputError(`"${shorten(original)}" is not a valid message link.`);
  return { kind: 'id', id: CHANNEL_ID_BASE - Number(text) };
}

function parseLink(url: URL, original: string): ParsedRef {
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  if (url.protocol === 'tg:') {
    // tg://resolve?domain=name&post=1, tg://privatepost?channel=123&post=1
    const action = host || url.pathname.replace(/^\/+/, '');
    if (action === 'resolve' && url.searchParams.get('domain')) {
      return {
        ref: username(url.searchParams.get('domain') ?? '', original),
        messageId: positiveInt(url.searchParams.get('post')),
        topicId: positiveInt(url.searchParams.get('thread')),
      };
    }
    if (action === 'privatepost' && url.searchParams.get('channel')) {
      return {
        ref: channelId(url.searchParams.get('channel') ?? '', original),
        messageId: positiveInt(url.searchParams.get('post')),
        topicId: positiveInt(url.searchParams.get('thread')),
      };
    }
    throw new UserInputError(`"${shorten(original)}" is not a link to a chat or message. ${CHAT_REF_HELP}`);
  }

  let segments = url.pathname.split('/').filter(Boolean);
  let fromHost: string | null = null;
  if (host !== 't.me' && host !== 'telegram.me' && host !== 'telegram.dog') {
    const match = /^([a-z0-9_]+)\.t\.me$/.exec(host);
    if (!match?.[1]) throw new UserInputError(`"${shorten(original)}" is not a Telegram link. ${CHAT_REF_HELP}`);
    fromHost = match[1];
  }
  if (fromHost) segments = [fromHost, ...segments];
  if (segments[0] === 's') segments = segments.slice(1); // t.me/s/<name> web preview

  const first = segments[0];
  if (!first) throw new UserInputError(`"${shorten(original)}" does not name a chat. ${CHAT_REF_HELP}`);
  if (first.startsWith('+') || first === 'joinchat' || first === 'addlist') {
    throw new UserInputError('Invite links are not accepted: this server never joins chats. Open the link in Telegram first, then use the chat id.');
  }
  if (first === 'c') {
    // t.me/c/<channel>/<msg> or t.me/c/<channel>/<topic>/<msg>
    const [, channel, a, b] = segments;
    const ref = channelId(channel ?? '', original);
    return b !== undefined ? { ref, topicId: positiveInt(a), messageId: positiveInt(b) } : { ref, messageId: positiveInt(a) };
  }
  if (Object.hasOwn(RESERVED_PATHS, first.toLowerCase())) {
    throw new UserInputError(`"${shorten(original)}" is not a link to a chat or message. ${CHAT_REF_HELP}`);
  }
  const ref = username(first, original);
  const [, a, b] = segments;
  if (b !== undefined) return { ref, topicId: positiveInt(a), messageId: positiveInt(b) };
  return { ref, messageId: positiveInt(a) ?? positiveInt(url.searchParams.get('post')), topicId: positiveInt(url.searchParams.get('thread')) };
}

/**
 * Parses what a tool caller passed as `chat`. Phone numbers and invite links are refused:
 * the first would let the model look people up, the second would join chats.
 */
export function parseChatRef(input: string | number): ParsedRef {
  if (typeof input === 'number') return { ref: { kind: 'id', id: parseId(String(input)) } };
  const text = input.trim();
  if (!text) throw new UserInputError(`chat is empty. ${CHAT_REF_HELP}`);
  if (text.length > 300) throw new UserInputError(`chat is too long to be a chat reference. ${CHAT_REF_HELP}`);

  if (/^-?\d+$/.test(text)) return { ref: { kind: 'id', id: parseId(text) } };
  if (Object.hasOwn(SELF_WORDS, text.toLowerCase())) return { ref: { kind: 'self' } };
  if (/^\+[\d\s()-]{5,}$/.test(text)) {
    throw new UserInputError('Phone numbers are not accepted as chat references. Use the chat id from list_chats or a public @username.');
  }
  if (text.startsWith('@')) return { ref: username(text.slice(1), text) };

  if (/^(https?:\/\/|tg:\/\/)/i.test(text)) {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      throw new UserInputError(`"${shorten(text)}" is not a valid link. ${CHAT_REF_HELP}`);
    }
    return parseLink(url, text);
  }
  if (/^([a-z0-9_]+\.)?(t|telegram)\.(me|dog)(\/|$)/i.test(text)) return parseLink(new URL(`https://${text}`), text);

  return { ref: username(text, text) };
}

/** Parses one entry of an allow / deny list from the configuration. `*` is handled by the caller. */
export function parseListEntry(entry: string): ChatRef {
  const parsed = parseChatRef(entry);
  if (parsed.messageId !== undefined) throw new UserInputError(`"${shorten(entry)}" points at a message; list the chat instead.`);
  return parsed.ref;
}
