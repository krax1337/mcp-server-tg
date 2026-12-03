import { COMMAND, UserInputError } from '../errors.js';
import { type ChatRef, parseListEntry } from '../telegram/refs.js';

/**
 * Telegram's own service accounts. 777000 delivers login codes and 489000 third-party
 * verification codes: an agent that can read them can take the account over, so no
 * configuration switches this off. 333000 is the legacy id official clients treat the same way.
 */
const SERVICE_CHATS: Record<number, true> = { 777000: true, 489000: true, 333000: true };

export function isServiceChat(id: number): boolean {
  return Object.hasOwn(SERVICE_CHATS, id);
}

/** What the rules need to know about a chat. */
export interface PolicySubject {
  id: number;
  usernames: readonly string[];
  isSelf: boolean;
}

export type Verdict = { ok: true } | { ok: false; reason: string };

const OK: Verdict = { ok: true };
const deny = (reason: string): Verdict => ({ ok: false, reason });

export interface ChatListOptions {
  /** Accept `*`. */
  allowAny?: boolean;
  /**
   * Refuse usernames. A deny list uses this: whoever owns a username can change it, and a chat
   * hidden by name would become visible again without the configuration changing.
   */
  idsOnly?: boolean;
}

/**
 * A set of chats named in the configuration: ids, public usernames, `me`, or `*`.
 *
 * An id names one chat for good. A username names whoever holds it now.
 */
export class ChatList {
  readonly ids = new Set<number>();
  readonly usernames = new Set<string>();
  self = false;
  any = false;

  /**
   * Parses a comma / whitespace separated list. A bad entry is an error, never skipped:
   * a typo in an allow list must not silently change who the agent can reach.
   */
  static parse(value: string | undefined, variable: string, options: ChatListOptions = {}): ChatList {
    const list = new ChatList();
    const entries = (value ?? '').split(/[\s,]+/).filter(Boolean);
    // "$A,$B" with both unset arrives as ",": a list that was meant to hold something and holds nothing.
    if (value?.trim() && entries.length === 0) throw new Error(`${variable} holds no chat. Remove it or list the chats.`);
    for (const entry of entries) {
      if (entry === '*') {
        if (!options.allowAny) throw new Error(`${variable}: "*" is not allowed here; list the chats.`);
        list.any = true;
        continue;
      }
      let ref: ChatRef;
      try {
        ref = parseListEntry(entry);
      } catch (error) {
        const detail = error instanceof UserInputError ? error.message : String(error);
        throw new Error(`${variable}: ${detail}`);
      }
      // "Family Chat" would otherwise read as the usernames @family and @chat, and the chat meant would stay visible.
      if (ref.kind === 'username' && /^\w+$/.test(entry)) {
        throw new Error(
          `${variable}: "${entry}" is neither an id nor an @username. Chat titles do not work here: use the numeric id (\`${COMMAND} chats\` prints the ids).`,
        );
      }
      if (ref.kind === 'username' && options.idsOnly) {
        throw new Error(
          `${variable}: "${entry}" is a username, and this list takes numeric ids only. A username can be changed by its owner, and the chat would become visible again. Run \`${COMMAND} chats\` in your terminal to see the ids.`,
        );
      }
      if (ref.kind === 'self') list.self = true;
      else if (ref.kind === 'id') list.ids.add(ref.id);
      else list.usernames.add(ref.username);
    }
    return list;
  }

  get isEmpty(): boolean {
    return !this.any && !this.self && this.ids.size === 0 && this.usernames.size === 0;
  }

  /** Number of chats named one by one. */
  get size(): number {
    return this.ids.size + this.usernames.size + (this.self ? 1 : 0);
  }

  /** Whether the list names this chat (`*` does not count: it names nothing in particular). */
  names(subject: PolicySubject): boolean {
    if (subject.isSelf && this.self) return true;
    if (this.ids.has(subject.id)) return true;
    return subject.usernames.some((name) => this.usernames.has(name));
  }

  /** Whether the list names this reference before it has been resolved. */
  namesRef(ref: ChatRef): boolean {
    if (ref.kind === 'self') return this.self;
    if (ref.kind === 'id') return this.ids.has(ref.id);
    return this.usernames.has(ref.username);
  }
}

export interface PolicyOptions {
  /** Chats the server may read; `null` means every existing conversation. */
  allow: ChatList | null;
  /** Title of a Telegram folder whose hand-picked chats are added to `allow`. */
  folder: string | null;
  /** Chats hidden no matter what. */
  deny: ChatList;
  /** Chats send_message may deliver to. */
  send: ChatList;
  /** Allow reading public chats by @username that the account has no conversation with. */
  publicLookup: boolean;
}

export interface PolicyContext {
  /** The chat is one of the account's existing conversations. */
  known: boolean;
  /** Chats of the configured folder; `null` when no folder is configured, `'unavailable'` when it could not be loaded. */
  folderIds: ReadonlySet<number> | 'unavailable' | null;
}

/**
 * The one place that decides which chats exist for the model.
 *
 * Read: never Telegram's service chats, never a denied chat; inside the allow list when one is
 * set; otherwise only existing conversations (plus public chats when public lookup is on).
 * Send: everything read requires, plus the chat must be named in the send list, or the send list
 * is `*` and the chat is an existing conversation.
 */
export class AccessPolicy {
  constructor(readonly options: PolicyOptions) {}

  /** An allow list or a folder limits what can be read. */
  get restricted(): boolean {
    return this.options.allow !== null || this.options.folder !== null;
  }

  read(subject: PolicySubject, context: PolicyContext): Verdict {
    if (isServiceChat(subject.id)) {
      return deny("Telegram's own service chats (login and verification codes) are never available through this server.");
    }
    if (this.options.deny.names(subject)) return deny('This chat is excluded by TELEGRAM_EXCLUDE_CHATS.');

    if (this.restricted) {
      if (this.options.allow?.names(subject)) return OK;
      if (context.folderIds === 'unavailable') {
        return deny(`The folder "${this.options.folder}" named in TELEGRAM_FOLDER could not be read, so its chats are unavailable.`);
      }
      if (context.folderIds?.has(subject.id)) return OK;
      return deny('This chat is outside the chats this server is allowed to read (TELEGRAM_CHATS / TELEGRAM_FOLDER).');
    }

    if (subject.isSelf || context.known) return OK;
    if (this.options.publicLookup && subject.usernames.length > 0) return OK;
    return deny(
      'This is not one of the account\'s existing conversations. Reading other public chats needs TELEGRAM_PUBLIC_LOOKUP=true.',
    );
  }

  send(subject: PolicySubject, context: PolicyContext): Verdict {
    const readable = this.read(subject, context);
    if (!readable.ok) return readable;
    const { send } = this.options;
    if (send.names(subject)) return OK;
    if (send.any && (subject.isSelf || context.known)) return OK;
    if (send.any) return deny('Messages can only be sent to existing conversations or to chats named in TELEGRAM_SEND_CHATS.');
    return deny(`Sending to this chat is not allowed. ${this.describeSendScope()} Change TELEGRAM_SEND_CHATS to allow more.`);
  }

  /**
   * Whether a reference may be resolved over the network although it is not an existing
   * conversation: only when the configuration names it, or public lookup is on and it is a username.
   */
  mayResolveUnknown(ref: ChatRef): boolean {
    if (ref.kind === 'id' && isServiceChat(ref.id)) return false;
    if (this.options.allow?.namesRef(ref) || this.options.send.namesRef(ref)) return true;
    return this.options.publicLookup && ref.kind === 'username' && !this.restricted;
  }

  describeReadScope(): string {
    const { allow, folder, deny: denied, publicLookup } = this.options;
    const parts: string[] = [];
    if (this.restricted) {
      const sources: string[] = [];
      if (allow && allow.size > 0) sources.push(`${allow.size} chat(s) listed in TELEGRAM_CHATS`);
      if (folder) sources.push(`the chats added to the folder "${folder}"`);
      parts.push(`Only ${sources.join(' and ') || 'no chats'}.`);
    } else {
      parts.push(publicLookup ? 'Existing conversations, plus public chats by @username.' : 'Existing conversations only.');
    }
    if (denied.size > 0) parts.push(`${denied.size} chat(s) excluded.`);
    parts.push("Telegram's service chats are always hidden.");
    return parts.join(' ');
  }

  describeSendScope(): string {
    const { send } = this.options;
    // A chat that cannot be read cannot be sent to, which matters as soon as an allow list is in force.
    const readable = this.restricted ? ' Only chats inside the read scope count.' : '';
    if (send.any) return `Sending is allowed to any existing conversation this server can read.${readable}`;
    const named = send.ids.size + send.usernames.size;
    if (named === 0) return send.self ? `Sending is limited to Saved Messages.${readable}` : 'No chat is open for sending.';
    return `Sending is limited to ${named} listed chat(s)${send.self ? ' and Saved Messages' : ''}.${readable}`;
  }
}
