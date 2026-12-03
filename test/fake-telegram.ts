import { tl } from '@mtcute/node';
import { LOGIN_HELP, NOT_LOGGED_IN, TelegramError } from '../src/errors.js';
import { Untrusted } from '../src/safety/untrusted.js';
import type {
  DialogQuery,
  GlobalCursor,
  GlobalSearchQuery,
  HistoryQuery,
  Page,
  SearchQuery,
  SendOptions,
  TelegramGateway,
} from '../src/telegram/gateway.js';
import { translateError } from '../src/telegram/mtcute-gateway.js';
import type { RawChatInfo, RawDialog, RawFolder, RawImage, RawMessage, RawPeer, RawTopic } from '../src/telegram/types.js';
import { NOW, type Seed, type SeedChat } from './fixtures.js';

/** Smallest thing that starts like a JPEG. */
export const TINY_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xff, 0xd9]);

/** Supergroups and channels have ids below -10^12 and their own message id space. */
const isChannel = (chatId: number) => chatId < -1_000_000_000_000;
/** Telegram serves at most this many messages per request, whatever is asked for. */
const PAGE_CAP = 100;

/**
 * An error as it reaches the service from the real gateway: what Telegram (or mtcute in its
 * place) answers, put through the adapter's own translation. The tests then read the server's
 * words, not the fake's.
 */
const answered = (errorCode: number, errorMessage: string): TelegramError =>
  translateError(tl.RpcError.fromTl({ _: 'mt_rpc_error', errorCode, errorMessage }));

/** The ways a send can go wrong, as error code and message on the wire. */
const SEND_FAILURES = {
  // mtcute's stand-in answer for a request Telegram did not reply to in time.
  timeout: [400, 'TIMEOUT'],
  forbidden: [403, 'CHAT_WRITE_FORBIDDEN'],
  flood: [420, 'FLOOD_WAIT_30'],
  internal: [500, 'RPC_CALL_FAIL'],
} as const;

export interface FakeCall {
  method: string;
  chatId?: number;
}

/**
 * An in-memory Telegram behind the gateway interface.
 *
 * It is deliberately less careful than the real gateway: `messages()` hands back any message of
 * the account by id, whatever chat was asked for (private-chat ids are account-wide), the global
 * search returns hits from every chat including Telegram's service chat, and `image()` and
 * `download()` serve any message, view-once or not, at any size. The rules live in the service,
 * and these tests have to prove they hold without help from below.
 */
export class FakeTelegram implements TelegramGateway {
  /** Every gateway call, in order: tests assert on what was NOT asked as much as on what was. */
  readonly calls: FakeCall[] = [];
  readonly sent: { chatId: number; text: string; options: SendOptions }[] = [];
  readonly readMarks: { chatId: number; maxId?: number; clearMentions?: boolean }[] = [];
  loggedIn = true;
  /** How the next `sendText` fails, once. */
  failNextSend: keyof typeof SEND_FAILURES | null = null;
  /** Gateway methods that answer with a 60-second flood wait while they are in here. */
  readonly flooded = new Set<string>();

  private readonly me_: RawPeer;
  private readonly chats = new Map<number, SeedChat>();
  private readonly folders_: RawFolder[];

  constructor(seed: Seed) {
    this.me_ = seed.me;
    this.folders_ = seed.folders;
    for (const chat of seed.chats) this.chats.set(chat.peer.id, chat);
  }

  // --- helpers for tests ------------------------------------------------------------------------

  callsTo(chatId: number): FakeCall[] {
    return this.calls.filter((call) => call.chatId === chatId);
  }

  draftOf(chatId: number): string | undefined {
    return this.chats.get(chatId)?.draft;
  }

  /** How often a gateway method was called. */
  count(method: string): number {
    return this.calls.filter((call) => call.method === method).length;
  }

  /** Records the call. Like the real client, nothing but `close` works without a session. */
  private note(method: string, chatId?: number): void {
    this.calls.push({ method, chatId });
    if (!this.loggedIn && method !== 'close') throw new TelegramError('not_logged_in', `${NOT_LOGGED_IN} ${LOGIN_HELP}`);
    if (this.flooded.has(method)) throw answered(420, 'FLOOD_WAIT_60');
  }

  private chat(chatId: number): SeedChat {
    const chat = this.chats.get(chatId);
    if (!chat) throw answered(400, 'PEER_ID_INVALID');
    return chat;
  }

  private toDialog(chat: SeedChat): RawDialog {
    const last = chat.messages.at(-1) ?? null;
    return {
      peer: chat.peer,
      unreadCount: chat.unread ?? 0,
      unreadMentions: chat.unreadMentions ?? 0,
      markedUnread: false,
      muted: chat.muted ?? null,
      archived: chat.archived ?? false,
      pinned: chat.pinned ?? false,
      readInboxMaxId: chat.readInboxMaxId ?? last?.id ?? 0,
      readOutboxMaxId: 0,
      lastMessage: last,
      draft: chat.draft ? { text: Untrusted.of(chat.draft), date: NOW } : null,
      cursor: last ? { date: Math.floor(last.date.getTime() / 1000), id: last.id, peerId: chat.peer.id } : null,
    };
  }

  // --- TelegramGateway --------------------------------------------------------------------------

  async me(): Promise<RawPeer> {
    this.note('me');
    return this.me_;
  }

  async dialogs(query: DialogQuery): Promise<RawDialog[]> {
    this.note('dialogs');
    let list = [...this.chats.values()].filter((chat) => chat.inDialogs);
    if (query.archived === 'exclude') list = list.filter((chat) => !chat.archived);
    if (query.archived === 'only') list = list.filter((chat) => chat.archived);

    // Telegram orders chats by their last message, and a chat that holds only a draft by the draft.
    const top = (chat: SeedChat) => chat.messages.at(-1)?.date.getTime() ?? (chat.draft ? NOW.getTime() : 0);
    const recent = list.filter((chat) => !chat.pinned).sort((a, b) => top(b) - top(a));
    const pinned = list.filter((chat) => chat.pinned);
    let ordered = query.pinned === 'only' ? pinned : query.pinned === 'exclude' ? recent : [...pinned, ...recent];
    const { offset } = query;
    if (offset) {
      // The cursor names the chat the page before ended on; the list goes on below it.
      const at = ordered.findIndex((chat) => chat.peer.id === offset.peerId);
      ordered = at >= 0 ? ordered.slice(at + 1) : ordered.filter((chat) => top(chat) / 1000 < offset.date);
    }
    // As in the real gateway, a chat without messages has no date of its own and passes on the last one seen.
    let date = offset?.date ?? 0;
    return ordered.slice(0, query.limit).map((chat) => {
      const dialog = this.toDialog(chat);
      dialog.cursor ??= { date, id: 0, peerId: chat.peer.id };
      date = dialog.cursor.date;
      return dialog;
    });
  }

  async peerDialog(chatId: number): Promise<RawDialog | null> {
    this.note('peerDialog', chatId);
    const chat = this.chats.get(chatId);
    return chat ? this.toDialog(chat) : null;
  }

  async resolveId(chatId: number): Promise<RawPeer | null> {
    this.note('resolveId', chatId);
    return this.chats.get(chatId)?.peer ?? null;
  }

  async resolveUsername(username: string): Promise<RawPeer | null> {
    this.note('resolveUsername');
    for (const chat of this.chats.values()) if (chat.peer.usernames.includes(username)) return chat.peer;
    return null;
  }

  async chatInfo(chatId: number): Promise<RawChatInfo> {
    this.note('chatInfo', chatId);
    const { peer, linkedChatId } = this.chat(chatId);
    const group = peer.kind !== 'user' && peer.kind !== 'bot';
    return {
      peer,
      about: Untrusted.orNull(group ? `About ${peer.name.unsafeRaw()}` : null),
      membersCount: group ? 42 : null,
      onlineCount: group ? 7 : null,
      linkedChatId: linkedChatId ?? null,
      slowmodeSeconds: null,
      pinnedMessageId: null,
      canSendMessages: peer.kind === 'channel' ? false : group ? true : null,
      isAdmin: false,
      isCreator: false,
      isBlocked: false,
      commonChatsCount: group ? null : 1,
    };
  }

  async history(chatId: number, query: HistoryQuery): Promise<RawMessage[]> {
    this.note('history', chatId);
    const { topicId } = query;
    const newestFirst = [...this.chat(chatId).messages]
      // Messages outside every topic are the General topic, whose id is 1.
      .filter((message) => topicId === undefined || (message.topicId ?? 1) === topicId)
      .sort((a, b) => b.id - a.id);
    // Telegram: position 0 is the first message below the offset; add_offset shifts the window.
    let start = 0;
    if (query.offsetId) start = newestFirst.filter((message) => message.id >= (query.offsetId ?? 0)).length;
    else if (query.offsetDate) start = newestFirst.filter((message) => message.date.getTime() / 1000 >= (query.offsetDate ?? 0)).length;
    start = Math.max(0, start + (query.addOffset ?? 0));
    return newestFirst
      .slice(start, start + Math.min(query.limit, PAGE_CAP))
      .filter((message) => (query.minId === undefined || message.id > query.minId) && (query.maxId === undefined || message.id < query.maxId));
  }

  /** The trap: outside channels a message id is looked up across the whole account. */
  async messages(chatId: number, ids: number[]): Promise<(RawMessage | null)[]> {
    this.note('messages', chatId);
    this.chat(chatId);
    return ids.map((id) => {
      if (isChannel(chatId)) return this.chat(chatId).messages.find((message) => message.id === id) ?? null;
      for (const other of this.chats.values()) {
        if (isChannel(other.peer.id)) continue;
        const hit = other.messages.find((message) => message.id === id);
        if (hit) return hit;
      }
      return null;
    });
  }

  private matches(message: RawMessage, query: { query: string; minDate?: Date; maxDate?: Date; filter?: string }): boolean {
    if (query.query && !message.text.unsafeRaw().toLowerCase().includes(query.query.toLowerCase())) return false;
    if (query.minDate && message.date < query.minDate) return false;
    if (query.maxDate && message.date >= query.maxDate) return false;
    if (query.filter === 'photo' && message.media?.kind !== 'photo') return false;
    if (query.filter === 'document' && message.media?.kind !== 'document') return false;
    if (query.filter === 'link' && message.links.length === 0) return false;
    return true;
  }

  /** Like Telegram in a private chat, it ignores the sender asked for: the service has to filter. */
  async search(query: SearchQuery): Promise<Page<RawMessage, number>> {
    this.note('search', query.chatId);
    const hits = [...this.chat(query.chatId).messages]
      .sort((a, b) => b.id - a.id)
      .filter((message) => this.matches(message, query))
      .filter((message) => query.offsetId === undefined || message.id < query.offsetId)
      .filter((message) => query.topicId === undefined || (message.topicId ?? 1) === query.topicId);
    const items = hits.slice(0, Math.min(query.limit, PAGE_CAP));
    return { items, next: hits.length > items.length ? (items.at(-1)?.id ?? null) : null };
  }

  /** Searches every chat of the account, the hidden ones too. The cursor's `rate` is simply an index. */
  async searchGlobal(query: GlobalSearchQuery): Promise<Page<RawMessage, GlobalCursor>> {
    this.note('searchGlobal');
    const hits = [...this.chats.values()]
      .filter((chat) => chat.inDialogs)
      .flatMap((chat) => chat.messages)
      .filter((message) => this.matches(message, query))
      .sort((a, b) => b.date.getTime() - a.date.getTime());
    const start = query.offset?.rate ?? 0;
    const items = hits.slice(start, start + query.limit);
    const end = start + items.length;
    return { items, next: end < hits.length ? { rate: end, peerId: 0, id: 0 } : null };
  }

  async topics(chatId: number, query: { query?: string; limit: number }): Promise<RawTopic[]> {
    this.note('topics', chatId);
    const { topics } = this.chat(chatId);
    if (!topics) throw answered(400, 'CHANNEL_FORUM_MISSING');
    const wanted = query.query?.toLowerCase();
    return topics.filter((topic) => !wanted || topic.title.unsafeRaw().toLowerCase().includes(wanted)).slice(0, query.limit);
  }

  async folders(): Promise<RawFolder[]> {
    this.note('folders');
    return this.folders_;
  }

  /** The stored message itself. Tests also use it to give a message something the fixtures do not have. */
  own(chatId: number, messageId: number): RawMessage {
    const message = this.chat(chatId).messages.find((candidate) => candidate.id === messageId);
    if (!message) throw new TelegramError('not_found', `Message ${messageId} was not found in this chat.`);
    return message;
  }

  /** The stored topic itself, for a test that needs the topic list to say something the fixtures do not. */
  topicOf(chatId: number, topicId: number): RawTopic {
    const topic = this.chat(chatId).topics?.find((candidate) => candidate.id === topicId);
    if (!topic) throw new Error(`the fixtures have no topic ${topicId} in chat ${chatId}`);
    return topic;
  }

  /** What Telegram answers about a chat the account was removed from. */
  refuse(): Promise<never> {
    return Promise.reject(answered(400, 'CHANNEL_PRIVATE'));
  }

  /** What `image()` serves. Tests swap it for bytes that are not a picture. */
  imageBytes: Uint8Array = TINY_JPEG;

  async image(chatId: number, messageId: number): Promise<RawImage | null> {
    this.note('image', chatId);
    const { media } = this.own(chatId, messageId);
    return { data: this.imageBytes, width: media?.width ?? 1, height: media?.height ?? 1 };
  }

  /** Runs after every piece of a file that went out: a test's chance to act in the middle of a transfer. */
  afterChunk: (() => void) | null = null;

  async download(chatId: number, messageId: number, write: (chunk: Uint8Array) => void): Promise<void> {
    this.note('download', chatId);
    this.own(chatId, messageId);
    const bytes = this.chat(chatId).files?.get(messageId) ?? 16;
    const chunk = new Uint8Array(64 * 1024).fill(0x41);
    for (let sent = 0; sent < bytes; sent += chunk.byteLength) {
      write(chunk.subarray(0, Math.min(chunk.byteLength, bytes - sent)));
      this.afterChunk?.();
    }
  }

  async saveDraft(chatId: number, draft: { text: string; replyTo?: number } | null): Promise<void> {
    this.note('saveDraft', chatId);
    this.chat(chatId).draft = draft?.text;
  }

  async sendText(chatId: number, text: string, options: SendOptions): Promise<RawMessage> {
    this.note('sendText', chatId);
    const chat = this.chat(chatId);
    const failure = this.failNextSend;
    this.failNextSend = null;
    if (failure) {
      const [code, message] = SEND_FAILURES[failure];
      throw answered(code, message);
    }

    // New ids continue the right id space: the chat's own for a channel, the account's otherwise.
    const space = isChannel(chatId) ? chat.messages : [...this.chats.values()].filter((other) => !isChannel(other.peer.id)).flatMap((other) => other.messages);
    const id = Math.max(0, ...space.map((message) => message.id)) + 1;
    const message: RawMessage = {
      id,
      chatId,
      chat: chat.peer,
      date: NOW,
      editDate: null,
      outgoing: true,
      sender: this.me_,
      text: Untrusted.of(text),
      links: [],
      replyTo: options.replyTo === undefined ? null : { messageId: options.replyTo, quote: null },
      topicId: options.topicId ?? null,
      forward: null,
      media: null,
      action: null,
      pinned: false,
      mentioned: false,
      views: null,
      reactions: [],
      groupedId: null,
      viaBot: null,
      link: null,
    };
    chat.messages.push(message);
    this.sent.push({ chatId, text, options });
    return message;
  }

  async markRead(chatId: number, options: { maxId?: number; clearMentions?: boolean }): Promise<void> {
    this.note('markRead', chatId);
    this.chat(chatId).unread = 0;
    this.readMarks.push({ chatId, ...options });
  }

  async close(): Promise<void> {
    this.note('close');
  }
}
