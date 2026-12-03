import { closeSync, unlinkSync, writeSync } from 'node:fs';
import * as z from 'zod/v4';
import type { Capability } from '../config.js';
import { AccessDeniedError, COMMAND, LimitError, TelegramError, UserInputError, VIEW_ONCE } from '../errors.js';
import { type AuditLog, type AuditRecord, textDigest } from '../safety/audit.js';
import { type OpenedDownload, openDownload } from '../safety/files.js';
import { type ImageType, sniffImage } from '../safety/images.js';
import type { DuplicateGuard, SendLimiter } from '../safety/limits.js';
import { type AccessPolicy, type ChatList, type PolicyContext, type PolicySubject, isServiceChat } from '../safety/policy.js';
import { cleanLine, cleanOutgoing } from '../safety/untrusted.js';
import { ChatIndex } from './chat-index.js';
import type { GlobalCursor, HistoryQuery, MediaFilter, TelegramGateway } from './gateway.js';
import { type ChatRef, parseChatRef } from './refs.js';
import type { DialogCursor, MediaKind, RawChatInfo, RawDialog, RawImage, RawMessage, RawPeer, RawTopic } from './types.js';

/** Telegram's limit for one text message, in UTF-16 code units. */
export const MAX_MESSAGE_LENGTH = 4096;
/** Dialogs one list_chats call reads while looking for matches. */
const LIST_SCAN_LIMIT = 1000;
const LIST_CHUNK = 100;
/** Dialogs get_unread reads per list (main, archive). */
const UNREAD_SCAN_LIMIT = 300;
/** Pages one global search call reads while filtering out chats the server may not show. */
const GLOBAL_SEARCH_PAGES = 4;
/** Largest image view_media returns inline. */
const IMAGE_MAX_BYTES = 3 * 1024 * 1024;
const FOLDER_TTL_MS = 5 * 60_000;
const FOLDER_RETRY_MS = 30_000;
/** How long a username Telegram does not know is not asked about again. Telegram rations these lookups. */
const UNRESOLVED_TTL_MS = 10 * 60_000;
const UNRESOLVED_MAX = 500;
/** What the account's chat with itself is called in every output. */
export const SAVED_MESSAGES = 'Saved Messages';
/** The topic every forum has, and where a message without a topic goes. */
export const GENERAL_TOPIC = 1;

export interface ServiceOptions {
  gateway: TelegramGateway;
  policy: AccessPolicy;
  capabilities: ReadonlySet<Capability>;
  limiter: SendLimiter;
  duplicates: DuplicateGuard;
  audit: AuditLog;
  downloadDir: string;
  maxDownloadBytes: number;
  log: (message: string) => void;
  now?: () => number;
}

export interface ResolvedChat {
  peer: RawPeer;
  /** One of the account's existing conversations, as opposed to a chat reached through an allow list or public lookup. */
  known: boolean;
  /** Message and topic a link pointed at. */
  messageId?: number;
  topicId?: number;
}

export type ChatTypeFilter = 'user' | 'bot' | 'group' | 'channel';

export interface ListChatsInput {
  query?: string;
  type?: ChatTypeFilter;
  unreadOnly: boolean;
  archived: boolean;
  limit: number;
  cursor?: string;
}

export interface ListChatsResult {
  chats: RawDialog[];
  nextCursor: string | null;
  scanned: number;
}

export interface UnreadInput {
  limitChats: number;
  perChat: number;
  includeMuted: boolean;
  includeArchived: boolean;
  type?: ChatTypeFilter;
}

export interface UnreadChat {
  dialog: RawDialog;
  /** Oldest first. */
  messages: RawMessage[];
  /** Unread messages older than the ones returned. */
  more: number;
  error?: string;
}

export interface UnreadResult {
  chats: UnreadChat[];
  totalUnreadChats: number;
  scanned: number;
  /** `false` when the dialog list is longer than what was scanned. */
  complete: boolean;
}

export interface MessagesInput {
  chat: string | number;
  limit: number;
  beforeId?: number;
  afterId?: number;
  aroundId?: number;
  ids?: number[];
  since?: Date;
  until?: Date;
  topicId?: number;
}

export interface MessagesResult {
  chat: RawPeer;
  /** Oldest first. */
  messages: RawMessage[];
  /** The request was filled to its limit, so more messages probably exist in the direction read. */
  full: boolean;
}

export interface SearchInput {
  query: string;
  chat?: string | number;
  from?: string | number;
  since?: Date;
  until?: Date;
  filter?: MediaFilter;
  topicId?: number;
  limit: number;
  cursor?: string;
}

export interface SearchResult {
  /** The chat searched; `null` for a search across all chats. */
  chat: RawPeer | null;
  /** Newest first. */
  messages: RawMessage[];
  nextCursor: string | null;
}

export interface SendInput {
  chat: string | number;
  text: string;
  replyTo?: number;
  topicId?: number;
  silent: boolean;
  allowDuplicate: boolean;
}

/** A send that passed every check and only waits for confirmation. */
export interface PreparedSend {
  peer: RawPeer;
  text: string;
  replyTo: RawMessage | null;
  topicId?: number;
  silent: boolean;
  allowDuplicate: boolean;
}

export interface DownloadResult {
  chat: RawPeer;
  path: string;
  bytes: number;
  mimeType: string | null;
}

/** A picture whose format was read from its bytes. */
export interface ViewedImage extends RawImage {
  mimeType: ImageType;
}

const listCursorSchema = z.union([
  z.object({ s: z.literal('p'), n: z.number().int().min(0).max(10_000) }),
  z.object({ s: z.literal('r'), d: z.number().int().positive(), i: z.number().int().min(0), p: z.number().int() }),
]);
type ListCursor = z.infer<typeof listCursorSchema>;
const globalCursorSchema = z.object({ r: z.number().int(), p: z.number().int(), i: z.number().int().min(0) });

/** Cursors come back from the model, so they are parsed like any other outside input. */
function decodeCursor<T>(schema: z.ZodType<T>, text: string): T {
  try {
    return schema.parse(JSON.parse(Buffer.from(text, 'base64url').toString('utf8')));
  } catch {
    throw new UserInputError('cursor is not valid. Pass the next_cursor of the previous call unchanged, with the same filters.');
  }
}

const encodeCursor = (value: ListCursor | z.infer<typeof globalCursorSchema>): string => Buffer.from(JSON.stringify(value)).toString('base64url');

/** What a file is called when its sender gave it no name. */
const FALLBACK_NAMES: Partial<Record<MediaKind, string>> = {
  photo: 'photo.jpg',
  video: 'video.mp4',
  video_note: 'video.mp4',
  animation: 'animation.mp4',
  voice: 'voice.ogg',
  audio: 'audio.mp3',
  sticker: 'sticker.webp',
};

function matchesType(peer: RawPeer, type: ChatTypeFilter | undefined): boolean {
  if (!type) return true;
  if (type === 'group') return peer.kind === 'group' || peer.kind === 'supergroup';
  return peer.kind === type;
}

/** Runs `task` over `items`, a few at a time, keeping the order. */
async function mapInBatches<T, R>(items: readonly T[], size: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let start = 0; start < items.length; start += size) {
    results.push(...(await Promise.all(items.slice(start, start + size).map(task))));
  }
  return results;
}

/**
 * Every operation a tool can perform, with the access rules applied.
 *
 * Tools never touch the gateway. Each method here resolves the chat through the policy first,
 * drops anything in a result that belongs to a chat the policy hides, and, for a change, checks
 * the capability, the limits and the audit log before Telegram is asked to do anything.
 */
export class TelegramService {
  private readonly gateway: TelegramGateway;
  private readonly index: ChatIndex;
  private readonly now: () => number;
  private folder: { at: number; ids: ReadonlySet<number> | 'unavailable' } | null = null;
  /** Usernames Telegram said nobody holds, each with the time until which that stands. */
  private readonly unresolved = new Map<string, number>();
  /** Downloads being written right now. */
  private readonly partial = new Set<OpenedDownload>();

  constructor(private readonly options: ServiceOptions) {
    this.gateway = options.gateway;
    this.now = options.now ?? Date.now;
    this.index = new ChatIndex(options.gateway, this.now);
  }

  get policy(): AccessPolicy {
    return this.options.policy;
  }

  get capabilities(): ReadonlySet<Capability> {
    return this.options.capabilities;
  }

  me(): Promise<RawPeer> {
    return this.gateway.me();
  }

  /** Capabilities are checked here as well as at tool registration: a tool that slipped through still cannot act. */
  private require(capability: Capability): void {
    if (!this.options.capabilities.has(capability)) {
      throw new AccessDeniedError(`This server is not allowed to do that: "${capability}" is not in TELEGRAM_ALLOW.`);
    }
  }

  /** Chats of the folder named in TELEGRAM_FOLDER; fails closed when it is missing or ambiguous. */
  private async folderIds(): Promise<PolicyContext['folderIds']> {
    const title = this.policy.options.folder;
    if (!title) return null;
    const now = this.now();
    if (this.folder && now - this.folder.at < (this.folder.ids === 'unavailable' ? FOLDER_RETRY_MS : FOLDER_TTL_MS)) return this.folder.ids;

    let ids: ReadonlySet<number> | 'unavailable' = 'unavailable';
    try {
      const wanted = title.normalize('NFKC').trim().toLowerCase();
      const matches = (await this.gateway.folders()).filter((folder) => folder.title.unsafeRaw().normalize('NFKC').trim().toLowerCase() === wanted);
      const [only] = matches;
      if (matches.length === 1 && only) ids = new Set(only.peerIds);
      else this.options.log(`TELEGRAM_FOLDER: ${matches.length === 0 ? 'no folder' : 'more than one folder'} has this title; its chats stay hidden.`);
    } catch (error) {
      this.options.log(`TELEGRAM_FOLDER: could not read the folders (${error instanceof Error ? error.message : String(error)}).`);
    }
    this.folder = { at: now, ids };
    return ids;
  }

  private subject(peer: RawPeer): PolicySubject {
    return { id: peer.id, usernames: peer.usernames, isSelf: peer.isSelf };
  }

  private requireForum(peer: RawPeer): void {
    if (!peer.flags.includes('forum')) throw new UserInputError('This chat is not a forum group, so it has no topics.');
  }

  /**
   * A topic is named by the id of the message that opened it. Given the id of any other message,
   * Telegram would send a reply to that message, wherever it is.
   */
  private async requireTopic(chatId: number, topicId: number): Promise<void> {
    const [root] = await this.gateway.messages(chatId, [topicId]);
    if (root?.chatId !== chatId || root.action !== 'topic_created') {
      throw new UserInputError(`${topicId} is not a topic of this chat. list_topics shows the topics and their ids.`);
    }
  }

  /** Asks Telegram who holds a username, and remembers a miss for a while. */
  private async lookupUsername(username: string): Promise<RawPeer | null> {
    const now = this.now();
    if ((this.unresolved.get(username) ?? 0) > now) return null;
    const peer = await this.gateway.resolveUsername(username);
    if (!peer) {
      if (this.unresolved.size >= UNRESOLVED_MAX) this.unresolved.clear();
      this.unresolved.set(username, now + UNRESOLVED_TTL_MS);
    }
    return peer;
  }

  /** Finds a chat among the account's own or, where the configuration allows it, asks Telegram about one that is not. */
  private async locate(ref: Exclude<ChatRef, { kind: 'self' }>): Promise<{ peer: RawPeer | null; known: boolean }> {
    const own = await this.index.find(ref);
    if (own || !this.policy.mayResolveUnknown(ref)) return { peer: own, known: true };
    const peer = ref.kind === 'id' ? await this.gateway.resolveId(ref.id) : await this.lookupUsername(ref.username);
    return { peer, known: peer !== null && (peer.isSelf || this.index.has(peer.id)) };
  }

  /**
   * Turns what the caller passed as `chat` into a chat the server may read, or throws.
   * Every chat-specific operation starts here.
   */
  async resolve(input: string | number): Promise<ResolvedChat> {
    const parsed = parseChatRef(input);
    const { ref } = parsed;
    const me = await this.gateway.me();

    let peer: RawPeer | null;
    let known = true;
    if (ref.kind === 'self' || (ref.kind === 'id' && ref.id === me.id)) {
      peer = me;
    } else {
      // Refused before anything is looked up, so not even its existence is probed.
      if (ref.kind === 'id' && isServiceChat(ref.id)) throw new AccessDeniedError(this.denial({ id: ref.id, usernames: [], isSelf: false }, true));
      ({ peer, known } = await this.locate(ref));
      if (!peer) throw new UserInputError(this.notFound(ref));
    }

    const verdict = this.policy.read(this.subject(peer), { known, folderIds: await this.folderIds() });
    if (!verdict.ok) throw new AccessDeniedError(verdict.reason);
    return { peer, known, messageId: parsed.messageId, topicId: parsed.topicId };
  }

  private denial(subject: PolicySubject, known: boolean): string {
    const verdict = this.policy.read(subject, { known, folderIds: null });
    return verdict.ok ? 'This chat is not available.' : verdict.reason;
  }

  private notFound(ref: Exclude<ChatRef, { kind: 'self' }>): string {
    if (ref.kind === 'id') return `Chat ${ref.id} is not one of this account's conversations. Find chats with list_chats.`;
    const lookup = this.policy.options.publicLookup ? '' : ' Looking up other public chats is switched off (TELEGRAM_PUBLIC_LOOKUP).';
    return `@${ref.username} is not one of this account's conversations. A chat title is not a reference: find the chat with list_chats (query) and use its id.${lookup}`;
  }

  // --- reading ----------------------------------------------------------------------------------

  async listChats(input: ListChatsInput): Promise<ListChatsResult> {
    const folderIds = await this.folderIds();
    const query = input.query?.normalize('NFKC').trim().toLowerCase().replace(/^@/, '');
    const archived = input.archived ? 'only' : 'exclude';
    const matches = (dialog: RawDialog): boolean => {
      const { peer } = dialog;
      if (!this.policy.read(this.subject(peer), { known: true, folderIds }).ok) return false;
      if (!matchesType(peer, input.type)) return false;
      if (input.unreadOnly && dialog.unreadCount === 0 && !dialog.markedUnread) return false;
      if (!query) return true;
      // Matching only: the raw title never leaves this function. Saved Messages is found by the name it is shown under.
      const title = `${peer.isSelf ? `${SAVED_MESSAGES} ` : ''}${peer.name.unsafeRaw()}`;
      return title.normalize('NFKC').toLowerCase().includes(query) || peer.usernames.some((name) => name.includes(query));
    };

    const start: ListCursor = input.cursor ? decodeCursor(listCursorSchema, input.cursor) : { s: 'p', n: 0 };
    const chats: RawDialog[] = [];
    let scanned = 0;

    if (start.s === 'p') {
      const pinned = await this.gateway.dialogs({ archived, pinned: 'only', limit: 200 });
      this.index.remember(pinned);
      for (let position = start.n; position < pinned.length; position++) {
        const dialog = pinned[position];
        scanned++;
        if (!dialog || !matches(dialog)) continue;
        chats.push(dialog);
        if (chats.length === input.limit) return { chats, nextCursor: encodeCursor({ s: 'p', n: position + 1 }), scanned };
      }
    }

    let offset: DialogCursor | undefined = start.s === 'r' ? { date: start.d, id: start.i, peerId: start.p } : undefined;
    while (scanned < LIST_SCAN_LIMIT) {
      const page = await this.gateway.dialogs({ archived, pinned: 'exclude', limit: LIST_CHUNK, offset });
      this.index.remember(page);
      let stoppedAt: RawDialog | null = null;
      for (const dialog of page) {
        scanned++;
        if (!matches(dialog)) continue;
        chats.push(dialog);
        // A chat without messages at the top of the list gives no date to continue from, so the page runs on to the next chat that does.
        if (chats.length >= input.limit && (dialog.cursor?.date ?? 0) > 0) {
          stoppedAt = dialog;
          break;
        }
      }
      const anchor = stoppedAt ?? page.at(-1);
      const ended = !stoppedAt && page.length < LIST_CHUNK;
      // A chat with no messages cannot anchor the next page; the list ends there.
      if (ended || !anchor?.cursor) return { chats, nextCursor: null, scanned };
      offset = anchor.cursor;
      if (stoppedAt) break;
    }
    return { chats, nextCursor: offset ? encodeCursor({ s: 'r', d: offset.date, i: offset.id, p: offset.peerId }) : null, scanned };
  }

  async unread(input: UnreadInput): Promise<UnreadResult> {
    const folderIds = await this.folderIds();
    const candidates: RawDialog[] = [];
    let scanned = 0;
    let complete = true;
    for (const archived of input.includeArchived ? (['exclude', 'only'] as const) : (['exclude'] as const)) {
      const dialogs = await this.gateway.dialogs({ archived, pinned: 'include', limit: UNREAD_SCAN_LIMIT });
      this.index.remember(dialogs);
      scanned += dialogs.length;
      if (dialogs.length >= UNREAD_SCAN_LIMIT) complete = false;
      for (const dialog of dialogs) {
        if (dialog.unreadCount === 0 && !dialog.markedUnread) continue;
        if (!input.includeMuted && dialog.muted === true) continue;
        if (!matchesType(dialog.peer, input.type)) continue;
        if (!this.policy.read(this.subject(dialog.peer), { known: true, folderIds }).ok) continue;
        candidates.push(dialog);
      }
    }

    const chats = await mapInBatches(candidates.slice(0, input.limitChats), 3, async (dialog): Promise<UnreadChat> => {
      const count = Math.min(input.perChat, dialog.unreadCount);
      if (count <= 0) return { dialog, messages: [], more: 0 };
      const chatId = dialog.peer.id;
      // A forum counts unread per topic, so the chat-wide read marker says nothing: show the latest messages.
      const query: HistoryQuery = dialog.peer.flags.includes('forum') ? { limit: count } : { limit: count, minId: dialog.readInboxMaxId };
      try {
        const page = await this.gateway.history(chatId, query);
        const messages = page.filter((message) => message.chatId === chatId).sort((a, b) => a.id - b.id);
        return { dialog, messages, more: Math.max(0, dialog.unreadCount - messages.length) };
      } catch (error) {
        return { dialog, messages: [], more: dialog.unreadCount, error: error instanceof Error ? error.message : String(error) };
      }
    });
    return { chats, totalUnreadChats: candidates.length, scanned, complete };
  }

  async chat(input: string | number): Promise<{ info: RawChatInfo; dialog: RawDialog | null }> {
    const { peer } = await this.resolve(input);
    const [info, dialog] = await Promise.all([
      this.gateway.chatInfo(peer.id),
      // The dialog entry only adds unread counts and the draft; the chat is still described without it.
      this.gateway.peerDialog(peer.id).catch(() => null),
    ]);
    const linked = info.linkedChatId;
    if (linked === null) return { info, dialog };
    // A chat does not give away the id of a linked chat the configuration hides.
    const visible = this.policy.read({ id: linked, usernames: [], isSelf: false }, { known: this.index.has(linked), folderIds: await this.folderIds() }).ok;
    return { info: visible ? info : { ...info, linkedChatId: null }, dialog };
  }

  async messages(input: MessagesInput): Promise<MessagesResult> {
    const anchors = [input.beforeId, input.afterId, input.aroundId, input.until, input.ids].filter((anchor) => anchor !== undefined).length;
    if (anchors > 1) throw new UserInputError('Use at most one of before_id, after_id, around_id, until and message_ids.');
    const resolved = await this.resolve(input.chat);
    const chatId = resolved.peer.id;
    const { limit } = input;
    if (input.topicId !== undefined) this.requireForum(resolved.peer);

    let page: RawMessage[];
    let full: boolean;
    if (input.ids) {
      page = (await this.gateway.messages(chatId, input.ids)).flatMap((message) => (message ? [message] : []));
      // A message outside every topic belongs to General.
      if (input.topicId !== undefined) page = page.filter((message) => (message.topicId ?? GENERAL_TOPIC) === input.topicId);
      full = false;
    } else {
      // A message link opens the chat around that message.
      const aroundId = input.aroundId ?? (anchors === 0 ? resolved.messageId : undefined);
      let query: HistoryQuery;
      // How many messages a page needs to count as filled to the limit.
      let filled = limit;
      if (aroundId !== undefined) {
        // Telegram returns messages below the offset; shifting by half the window plus one puts the anchor in the middle.
        query = { limit, offsetId: aroundId, addOffset: -(Math.floor(limit / 2) + 1) };
      } else if (input.afterId !== undefined) {
        // The window starts at the anchor itself when it is a message of this chat, and minId then drops it: hence one extra.
        // Telegram serves 100 at most, so at the top limit the page is one short rather than one message skipped.
        const window = Math.min(limit + 1, 100);
        query = { limit: window, offsetId: input.afterId, addOffset: -window, minId: input.afterId };
        filled = window - 1;
      } else {
        query = { limit, offsetId: input.beforeId, offsetDate: input.until ? Math.floor(input.until.getTime() / 1000) : undefined };
      }
      page = await this.gateway.history(chatId, { ...query, topicId: input.topicId });
      full = page.length >= filled;
    }

    // Message ids of private chats are account-wide: never trust that a result belongs to the chat asked for.
    let messages = page.filter((message) => message.chatId === chatId).sort((a, b) => a.id - b.id);
    if (input.afterId !== undefined) messages = messages.filter((message) => message.id > (input.afterId ?? 0)).slice(0, limit);
    const { since } = input;
    if (since) {
      const before = messages.length;
      messages = messages.filter((message) => message.date >= since);
      if (messages.length < before) full = false;
    }
    return { chat: resolved.peer, messages, full };
  }

  async search(input: SearchInput): Promise<SearchResult> {
    const query = input.query.trim();
    if (input.chat === undefined) return this.searchEverywhere(input, query);

    const resolved = await this.resolve(input.chat);
    const chatId = resolved.peer.id;
    // A link can name a topic in a chat that has none (any more); it then stands for the chat.
    const topicId = input.topicId ?? (resolved.peer.flags.includes('forum') ? resolved.topicId : undefined);
    if (topicId !== undefined) this.requireForum(resolved.peer);
    let fromId: number | undefined;
    if (input.from !== undefined) {
      // Senders are named by id only: resolving a username here would be a lookup that skips the access rules.
      const from = parseChatRef(input.from).ref;
      if (from.kind === 'username') throw new UserInputError('from takes a numeric user id (the from.id of a message) or "me".');
      fromId = from.kind === 'self' ? (await this.gateway.me()).id : from.id;
    }
    if (!query && !input.filter && fromId === undefined) {
      throw new UserInputError('Give a query, a media filter or a sender. To read a chat or a topic without searching, use get_messages.');
    }
    const offsetId = input.cursor === undefined ? undefined : Number(input.cursor);
    if (offsetId !== undefined && (!Number.isSafeInteger(offsetId) || offsetId <= 0)) {
      throw new UserInputError('cursor is not valid. Pass the next_cursor of the previous call unchanged, with the same filters.');
    }
    const found = await this.gateway.search({
      chatId,
      query,
      limit: input.limit,
      offsetId,
      fromId,
      minDate: input.since,
      maxDate: input.until,
      filter: input.filter,
      topicId,
    });
    let messages = found.items.filter((message) => message.chatId === chatId).sort((a, b) => b.id - a.id);
    // Telegram ignores the sender in a private chat and returns both sides, so the sender is checked here as well.
    if (fromId !== undefined) messages = messages.filter((message) => message.sender?.id === fromId);
    return { chat: resolved.peer, messages, nextCursor: found.next === null ? null : String(found.next) };
  }

  /** Search across all chats. Telegram cannot scope it, so every hit is checked against the policy here. */
  private async searchEverywhere(input: SearchInput, query: string): Promise<SearchResult> {
    if (input.from !== undefined || input.topicId !== undefined) throw new UserInputError('from and topic_id need a chat.');
    if (!query && !input.filter) throw new UserInputError('A search across all chats needs a query or a media filter.');
    const folderIds = await this.folderIds();
    let offset: GlobalCursor | undefined;
    if (input.cursor !== undefined) {
      const cursor = decodeCursor(globalCursorSchema, input.cursor);
      offset = { rate: cursor.r, peerId: cursor.p, id: cursor.i };
    }

    const messages: RawMessage[] = [];
    let next: GlobalCursor | null = null;
    for (let page = 0; page < GLOBAL_SEARCH_PAGES && messages.length < input.limit; page++) {
      const found = await this.gateway.searchGlobal({
        query,
        // Only what is still missing, so the result never runs past the limit and the cursor stays exact.
        limit: input.limit - messages.length,
        offset,
        minDate: input.since,
        maxDate: input.until,
        filter: input.filter,
      });
      for (const message of found.items) {
        const chat = message.chat;
        if (!chat || chat.id !== message.chatId) continue;
        // Global search only covers chats the account is in; a group it left does not count as one.
        const known = chat.isSelf || this.index.has(chat.id) || chat.kind === 'user' || chat.kind === 'bot' || chat.isMember === true;
        if (this.policy.read(this.subject(chat), { known, folderIds }).ok) messages.push(message);
      }
      next = found.next;
      if (!next) break;
      offset = next;
    }
    return { chat: null, messages, nextCursor: next ? encodeCursor({ r: next.rate, p: next.peerId, i: next.id }) : null };
  }

  /** The chat lists of the configuration, each under the variable that sets it. */
  private get chatLists(): (readonly [variable: string, list: ChatList])[] {
    const { allow, deny, send } = this.policy.options;
    return [['TELEGRAM_EXCLUDE_CHATS', deny] as const, ...(allow ? [['TELEGRAM_CHATS', allow] as const] : []), ['TELEGRAM_SEND_CHATS', send] as const];
  }

  /**
   * What each chat named in the configuration points at now, looked up the way a tool call
   * would look it up; `peer` is `null` when nothing is found. This is for `status`, which the
   * user reads: it names the entries.
   */
  async configuredChats(): Promise<{ variable: string; entry: string; peer: RawPeer | null }[]> {
    const chats: { variable: string; entry: string; peer: RawPeer | null }[] = [];
    for (const [variable, list] of this.chatLists) {
      for (const id of list.ids) chats.push({ variable, entry: String(id), peer: (await this.locate({ kind: 'id', id })).peer });
      for (const username of list.usernames) chats.push({ variable, entry: `@${username}`, peer: (await this.locate({ kind: 'username', username })).peer });
    }
    return chats;
  }

  /**
   * Mistakes in the chat lists that the configuration parser cannot see, for the model to pass
   * on. It gets a count and no entry: the model has no use for knowing which chat the user
   * meant to hide.
   */
  async configWarnings(): Promise<string[]> {
    try {
      const me = await this.gateway.me();
      const warnings: string[] = [];
      for (const [variable, list] of this.chatLists) {
        // Ids only: whether a username leads anywhere takes a lookup, and `status` does that.
        let strangers = 0;
        for (const id of list.ids) if (id !== me.id && !(await this.index.find({ kind: 'id', id }))) strangers++;
        if (strangers > 0) {
          const verb = strangers === 1 ? 'is' : 'are';
          warnings.push(`${variable}: ${strangers} of its ids ${verb} none of this account's chats. Ask the user to run \`${COMMAND} status\`, which names them.`);
        }
      }
      return warnings;
    } catch (error) {
      // The chat list cannot be read right now. That is no reason to keep the account and its rules from the model.
      if (error instanceof TelegramError) return [];
      throw error;
    }
  }

  async topics(input: { chat: string | number; query?: string; limit: number }): Promise<{ chat: RawPeer; topics: RawTopic[] }> {
    const { peer } = await this.resolve(input.chat);
    this.requireForum(peer);
    return { chat: peer, topics: await this.gateway.topics(peer.id, { query: input.query, limit: input.limit }) };
  }

  /** The message `messageId` of this chat. Ids of private chats are account-wide, so the chat is checked, not assumed. */
  private async messageIn(chatId: number, messageId: number): Promise<RawMessage> {
    const [message] = await this.gateway.messages(chatId, [messageId]);
    if (!message || message.chatId !== chatId) throw new UserInputError(`Message ${messageId} does not exist in this chat.`);
    return message;
  }

  async image(input: { chat: string | number; messageId: number }): Promise<{ chat: RawPeer; image: ViewedImage }> {
    const { peer } = await this.resolve(input.chat);
    const { media } = await this.messageIn(peer.id, input.messageId);
    if (media?.selfDestructing) throw new AccessDeniedError(VIEW_ONCE);
    const none = new UserInputError('This message has no photo or preview image this server can show.');
    if (!media?.viewable) throw none;
    const image = await this.gateway.image(peer.id, input.messageId, IMAGE_MAX_BYTES);
    // What comes back is handed to the client as an image only if its bytes are one.
    const mimeType = image && image.data.byteLength <= IMAGE_MAX_BYTES ? sniffImage(image.data) : null;
    if (!image || !mimeType) throw none;
    return { chat: peer, image: { ...image, mimeType } };
  }

  // --- changing things --------------------------------------------------------------------------

  /** Audit entries written after the fact must not turn a finished action into an error. */
  private record(entry: AuditRecord): void {
    try {
      this.options.audit.write(entry);
    } catch (error) {
      this.options.log(error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * What goes out passes the same filter as what comes in: nothing invisible, nothing that
   * reorders the line, no stack of blank lines. The user approves the text they are shown, so
   * what they are shown has to be all of it.
   */
  private outgoingText(raw: string): string {
    const text = cleanOutgoing(raw);
    if (!text) throw new UserInputError('text is empty.');
    if (text.length > MAX_MESSAGE_LENGTH) {
      throw new UserInputError(`text is ${text.length} characters; Telegram allows ${MAX_MESSAGE_LENGTH} per message. Split it and send the parts one by one.`);
    }
    return text;
  }

  private async replyTarget(chatId: number, messageId: number | undefined): Promise<RawMessage | null> {
    return messageId === undefined ? null : this.messageIn(chatId, messageId);
  }

  async saveDraft(input: { chat: string | number; text: string; replyTo?: number; replace: boolean }): Promise<{ chat: RawPeer; replaced: boolean }> {
    this.require('draft');
    const text = this.outgoingText(input.text);
    const { peer, known } = await this.resolve(input.chat);
    // A draft opens a conversation on the account's side, so it only goes where one exists.
    if (!known) throw new AccessDeniedError("A draft can only be saved in one of the account's existing conversations.");
    await this.replyTarget(peer.id, input.replyTo);
    const existing = (await this.gateway.peerDialog(peer.id))?.draft ?? null;
    const occupied = existing !== null && !existing.text.isEmpty;
    if (occupied && !input.replace) {
      throw new LimitError('This chat already has an unsent draft (get_chat shows it as my_draft). Pass replace=true to overwrite it.');
    }

    const entry = { tool: 'save_draft', chat_id: peer.id, reply_to: input.replyTo, ...textDigest(text) };
    this.options.audit.write({ ...entry, event: 'attempt' });
    try {
      await this.gateway.saveDraft(peer.id, { text, replyTo: input.replyTo });
    } catch (error) {
      this.record({ ...entry, event: 'failed', error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
    this.record({ ...entry, event: 'ok' });
    return { chat: peer, replaced: occupied };
  }

  /** Runs every check a send must pass, without sending. The tool asks the user to confirm in between. */
  async prepareSend(input: SendInput): Promise<PreparedSend> {
    this.require('send');
    const text = this.outgoingText(input.text);
    const resolved = await this.resolve(input.chat);
    const verdict = this.policy.send(this.subject(resolved.peer), { known: resolved.known, folderIds: await this.folderIds() });
    if (!verdict.ok) throw new AccessDeniedError(verdict.reason);
    // A link can name a topic in a chat that has none (any more); it then stands for the chat.
    const topicId = input.topicId ?? (resolved.peer.flags.includes('forum') ? resolved.topicId : undefined);
    if (topicId !== undefined) {
      // Outside a forum, or with the id of an ordinary message, Telegram would send a reply to that message instead.
      this.requireForum(resolved.peer);
      if (topicId !== GENERAL_TOPIC) await this.requireTopic(resolved.peer.id, topicId);
    }
    const replyTo = await this.replyTarget(resolved.peer.id, input.replyTo);
    // The limits are looked at here as well as when the message goes out, so the user is not asked to approve a send that would then be refused.
    this.options.duplicates.check(resolved.peer.id, text, input.allowDuplicate);
    this.options.limiter.check();
    return {
      peer: resolved.peer,
      text,
      replyTo,
      // A message without a topic lands in General, which is how Telegram's own apps post there.
      topicId: topicId === GENERAL_TOPIC ? undefined : topicId,
      silent: input.silent,
      allowDuplicate: input.allowDuplicate,
    };
  }

  /** Records that the user refused a send they were asked to confirm. */
  declineSend(prepared: PreparedSend): void {
    // A refusal uses up a send like a send does, or a model could keep asking until the user gives in.
    this.options.limiter.count();
    this.record({ tool: 'send_message', event: 'declined', chat_id: prepared.peer.id, ...textDigest(prepared.text) });
  }

  async commitSend(prepared: PreparedSend, confirmedBy: 'user' | 'not_required'): Promise<RawMessage> {
    this.require('send');
    const { peer, text } = prepared;
    const ticket = this.options.duplicates.begin(peer.id, text, prepared.allowDuplicate);
    const entry = {
      tool: 'send_message',
      chat_id: peer.id,
      reply_to: prepared.replyTo?.id,
      topic_id: prepared.topicId,
      confirmed_by: confirmedBy,
      ...textDigest(text),
    };
    try {
      this.options.limiter.acquire();
      this.options.audit.write({ ...entry, event: 'attempt' });
    } catch (error) {
      ticket.rejected();
      throw error;
    }

    try {
      const sent = await this.gateway.sendText(peer.id, text, { replyTo: prepared.replyTo?.id, topicId: prepared.topicId, silent: prepared.silent });
      ticket.sent(sent.id);
      this.record({ ...entry, event: 'ok', message_id: sent.id });
      return sent;
    } catch (error) {
      const failure =
        error instanceof TelegramError ? error : new TelegramError('unexpected', `Unexpected failure while sending: ${error instanceof Error ? error.name : 'error'}.`);
      if (!failure.outcomeUnknown) {
        ticket.rejected();
        this.record({ ...entry, event: 'failed', error: failure.message });
        throw failure;
      }
      ticket.unknown();
      this.record({ ...entry, event: 'unconfirmed', error: failure.message });
      throw new TelegramError(
        failure.kind,
        `${failure.message} The message may or may not have been delivered: read the chat with get_messages before sending it again.`,
      );
    }
  }

  async markRead(input: { chat: string | number; upToId?: number; clearMentions: boolean }): Promise<{ chat: RawPeer }> {
    this.require('mark_read');
    const { peer, known } = await this.resolve(input.chat);
    if (!known) throw new AccessDeniedError("Only the account's existing conversations can be marked as read.");
    if (peer.flags.includes('forum')) {
      throw new UserInputError('A forum group keeps its read state per topic, and this server cannot change that. Open the topic in Telegram.');
    }
    const entry = { tool: 'mark_read', chat_id: peer.id, message_id: input.upToId };
    this.options.audit.write({ ...entry, event: 'attempt' });
    try {
      await this.gateway.markRead(peer.id, { maxId: input.upToId, clearMentions: input.clearMentions });
    } catch (error) {
      this.record({ ...entry, event: 'failed', error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
    this.record({ ...entry, event: 'ok' });
    return { chat: peer };
  }

  /**
   * A failure of the local disk, reported without the path it happened at: the file name in
   * that path was chosen by whoever sent the file. Anything else is passed through.
   */
  private diskError(error: unknown): unknown {
    if (!(error instanceof Error && 'syscall' in error)) return error;
    const code = 'code' in error && typeof error.code === 'string' && /^[A-Z0-9_]+$/.test(error.code) ? error.code : 'unknown error';
    this.options.log(`download: ${cleanLine(error.message, 500)}`);
    return new Error(`Could not write into the download folder (${code}). The details are in the server log (stderr).`);
  }

  private discard(file: OpenedDownload): void {
    // Shutdown and a failing download can both get here. Whoever takes the file off the list cleans up after it.
    if (!this.partial.delete(file)) return;
    try {
      closeSync(file.fd);
    } catch {
      // nothing more to do with the descriptor
    }
    try {
      unlinkSync(file.path);
    } catch {
      // already gone
    }
  }

  /** Removes what unfinished downloads have written so far. Called when the server shuts down. */
  discardPartialDownloads(): void {
    for (const file of [...this.partial]) this.discard(file);
  }

  async download(input: { chat: string | number; messageId: number }): Promise<DownloadResult> {
    this.require('download');
    const { peer } = await this.resolve(input.chat);
    const { media } = await this.messageIn(peer.id, input.messageId);
    if (media?.selfDestructing) throw new AccessDeniedError(VIEW_ONCE);
    if (!media?.downloadable) throw new UserInputError('This message has no file to download.');
    const limit = this.options.maxDownloadBytes;
    const megabytes = (bytes: number) => (bytes / 1_048_576).toFixed(1);
    const tooLarge = (bytes: number) => new LimitError(`The file is ${megabytes(bytes)} MB, above the ${megabytes(limit)} MB limit (TELEGRAM_MAX_DOWNLOAD_MB).`);
    if (typeof media.size === 'number' && media.size > limit) throw tooLarge(media.size);

    const entry = { tool: 'download_media', chat_id: peer.id, message_id: input.messageId };
    let file: OpenedDownload;
    try {
      // The name the sender gave the file only ever reaches the disk through safeFileName, inside openDownload.
      file = openDownload(
        this.options.downloadDir,
        `telegram_${Math.abs(peer.id)}_${input.messageId}`,
        media.fileName?.unsafeRaw() ?? null,
        FALLBACK_NAMES[media.kind] ?? 'file.bin',
      );
    } catch (error) {
      throw this.diskError(error);
    }
    this.partial.add(file);
    // A failure of this side (the limit, the disk) is kept apart from whatever the gateway makes of it.
    const local: { failure: unknown } = { failure: null };
    let written = 0;
    try {
      this.options.audit.write({ ...entry, event: 'attempt' });
      // Shutdown closes and removes unfinished files. A piece that arrives after that has nowhere to go.
      const stillOpen = () => {
        if (!this.partial.has(file)) throw new Error('The download was stopped because the server is shutting down.');
      };
      await this.gateway.download(peer.id, input.messageId, (chunk) => {
        try {
          stillOpen();
          // Telegram does not always declare a size, and a declared size is a claim: the limit is enforced on what arrives.
          if (written + chunk.byteLength > limit) throw tooLarge(written + chunk.byteLength);
          writeSync(file.fd, chunk);
          written += chunk.byteLength;
        } catch (error) {
          local.failure = this.diskError(error);
          throw local.failure;
        }
      });
      stillOpen();
      closeSync(file.fd);
      this.partial.delete(file);
      this.record({ ...entry, event: 'ok', file: file.path, bytes: written });
      const mimeType = media.kind === 'photo' ? 'image/jpeg' : (media.mimeType?.line(80) ?? null);
      return { chat: peer, path: file.path, bytes: written, mimeType };
    } catch (error) {
      const failure = local.failure ?? this.diskError(error);
      // Never leave half a file behind.
      this.discard(file);
      this.record({ ...entry, event: 'failed', error: failure instanceof Error ? failure.message : String(failure) });
      throw failure;
    }
  }
}
