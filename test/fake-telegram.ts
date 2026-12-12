import { tl } from '@mtcute/node';
import { LOGIN_HELP, NOT_LOGGED_IN, TelegramError } from '../src/errors.js';
import { Untrusted } from '../src/safety/untrusted.js';
import type {
  DialogQuery,
  ExportSession,
  GlobalCursor,
  GlobalSearchQuery,
  HistoryQuery,
  Page,
  SearchQuery,
  SendOptions,
  TelegramGateway,
} from '../src/telegram/gateway.js';
import { translateError, uploadNotFinished } from '../src/telegram/mtcute-gateway.js';
import type { RawChatInfo, RawDialog, RawFolder, RawImage, RawMessage, RawPeer, RawTopic, RawTranscript } from '../src/telegram/types.js';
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
  // A chat with protected content refuses forwards.
  restricted: [400, 'CHAT_FORWARDS_RESTRICTED'],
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
  /** Gateway methods that answer with a 60-second flood wait while they are in here. */
  readonly flooded = new Set<string>();
  /** How the next call of a gateway method fails, once, as Telegram would answer: a send, a file, a forward or any other change. */
  readonly failNext = new Map<string, keyof typeof SEND_FAILURES>();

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

  /** Gates by method: a call of a held method waits at its gate until the test opens it. */
  private readonly gates = new Map<string, { arrived: PromiseWithResolvers<void>; open: PromiseWithResolvers<void> }>();

  /**
   * Holds every call of `method`, once recorded, until `release()`: two calls can then be in
   * flight at once, which a fake answering in one microtask never shows. `arrived` settles when
   * the first call waits at the gate.
   */
  hold(method: string): { arrived: Promise<void>; release: () => void } {
    const gate = { arrived: Promise.withResolvers<void>(), open: Promise.withResolvers<void>() };
    this.gates.set(method, gate);
    return {
      arrived: gate.arrived.promise,
      release: () => {
        this.gates.delete(method);
        gate.open.resolve();
      },
    };
  }

  /** The account leaves a chat, or deletes it: it is no longer in the chat list. */
  leave(chatId: number): void {
    this.chat(chatId).inDialogs = false;
  }

  /** The account joins a chat it knew of: from now on it is in the chat list. */
  join(chatId: number): void {
    this.chat(chatId).inDialogs = true;
  }

  /** Records the call, then waits at the method's gate if a test holds it. Like the real client, nothing but `close` works without a session. */
  private async note(method: string, chatId?: number): Promise<void> {
    this.calls.push({ method, chatId });
    this.beforeCall?.(method, chatId);
    const gate = this.gates.get(method);
    if (gate) {
      gate.arrived.resolve();
      await gate.open.promise;
    }
    if (!this.loggedIn && method !== 'close') throw new TelegramError('not_logged_in', `${NOT_LOGGED_IN} ${LOGIN_HELP}`);
    if (this.flooded.has(method)) throw answered(420, 'FLOOD_WAIT_60');
    const failure = this.failNext.get(method);
    if (failure) {
      this.failNext.delete(method);
      const [code, message] = SEND_FAILURES[failure];
      throw answered(code, message);
    }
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
      readOutboxMaxId: chat.readOutboxMaxId ?? 0,
      lastMessage: last,
      draft: chat.draft ? { text: Untrusted.of(chat.draft), date: NOW } : null,
      cursor: last ? { date: Math.floor(last.date.getTime() / 1000), id: last.id, peerId: chat.peer.id } : null,
    };
  }

  // --- TelegramGateway --------------------------------------------------------------------------

  async me(): Promise<RawPeer> {
    await this.note('me');
    return this.me_;
  }

  async dialogs(query: DialogQuery): Promise<RawDialog[]> {
    await this.note('dialogs');
    let list = [...this.chats.values()].filter((chat) => chat.inDialogs);
    if (query.archived === 'exclude') list = list.filter((chat) => !chat.archived);
    if (query.archived === 'only') list = list.filter((chat) => chat.archived);

    // Telegram orders chats by their last message, and a chat that holds only a draft by the draft.
    const top = (chat: SeedChat) => chat.messages.at(-1)?.date.getTime() ?? (chat.draft ? NOW.getTime() : 0);
    const recent = list.filter((chat) => !chat.pinned).sort((a, b) => top(b) - top(a));
    const pinned = list.filter((chat) => chat.pinned);
    const ordered = query.pinned === 'only' ? pinned : query.pinned === 'exclude' ? recent : [...pinned, ...recent];
    // As in the real gateway, a chat without messages has no date of its own and passes on the last one seen.
    let date = 0;
    const listed = ordered.map((chat) => {
      const dialog = this.toDialog(chat);
      dialog.cursor ??= { date, id: 0, peerId: chat.peer.id };
      date = dialog.cursor.date;
      return dialog;
    });
    const { offset } = query;
    let start = 0;
    if (offset) {
      // Telegram goes on below the cursor's date and message id; the peer only tells apart chats that share both.
      // A cursor with a wrong date or id therefore lands somewhere else, as it would with Telegram.
      const exact = listed.findIndex(({ cursor }) => cursor?.date === offset.date && cursor.id === offset.id && cursor.peerId === offset.peerId);
      const below = listed.findIndex(({ cursor }) => cursor !== null && (cursor.date < offset.date || (cursor.date === offset.date && cursor.id < offset.id)));
      start = exact >= 0 ? exact + 1 : below >= 0 ? below : listed.length;
    }
    return listed.slice(start, start + query.limit);
  }

  async peerDialog(chatId: number): Promise<RawDialog | null> {
    await this.note('peerDialog', chatId);
    const chat = this.chats.get(chatId);
    return chat ? this.toDialog(chat) : null;
  }

  async resolveId(chatId: number): Promise<RawPeer | null> {
    await this.note('resolveId', chatId);
    return this.chats.get(chatId)?.peer ?? null;
  }

  async resolveUsername(username: string): Promise<RawPeer | null> {
    await this.note('resolveUsername');
    for (const chat of this.chats.values()) if (chat.peer.usernames.includes(username)) return chat.peer;
    return null;
  }

  async chatInfo(chatId: number): Promise<RawChatInfo> {
    await this.note('chatInfo', chatId);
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
    await this.note('history', chatId);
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
    const page = newestFirst.slice(start, start + Math.min(query.limit, PAGE_CAP));
    return [...page, ...this.historyStrays];
  }

  /** The trap: outside channels a message id is looked up across the whole account. */
  async messages(chatId: number, ids: number[]): Promise<(RawMessage | null)[]> {
    await this.note('messages', chatId);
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

  // --- comments under channel posts --------------------------------------------------------------

  /**
   * Comment threads by `channelId:postId`: the chat holding the post's copy and that copy's id.
   * The comments are the messages of that chat whose `topicId` is the copy's id, read with `history`.
   * A test can name any chat here, the channel's own discussion group or not: the service has to check.
   */
  readonly discussions = new Map<string, { chatId: number; rootId: number }>();

  async discussion(channelId: number, postId: number): Promise<{ chatId: number; rootId: number } | null> {
    await this.note('discussion', channelId);
    this.chat(channelId);
    // Like the real gateway, which reads Telegram's MSG_ID_INVALID for a post without a thread as no thread.
    return this.discussions.get(`${channelId}:${postId}`) ?? null;
  }

  /** Search filters the fake can tell apart. Any other would match everything here and let a wrong filter pass a test. */
  private static readonly MODELLED_FILTERS: readonly string[] = ['photo', 'document', 'link'];

  private matches(message: RawMessage, query: { query: string; minDate?: Date; maxDate?: Date; filter?: string }): boolean {
    if (query.filter !== undefined && !FakeTelegram.MODELLED_FILTERS.includes(query.filter)) {
      throw new Error(`the fake does not model the search filter "${query.filter}": teach it before testing with it`);
    }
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
    await this.note('search', query.chatId);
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
    await this.note('searchGlobal');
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
    await this.note('topics', chatId);
    const { topics } = this.chat(chatId);
    if (!topics) throw answered(400, 'CHANNEL_FORUM_MISSING');
    const wanted = query.query?.toLowerCase();
    return topics.filter((topic) => !wanted || topic.title.unsafeRaw().toLowerCase().includes(wanted)).slice(0, query.limit);
  }

  async folders(): Promise<RawFolder[]> {
    await this.note('folders');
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
    await this.note('image', chatId);
    const { media } = this.own(chatId, messageId);
    return { data: this.imageBytes, width: media?.width ?? 1, height: media?.height ?? 1 };
  }

  /** Runs after every piece of a file that went out: a test's chance to act in the middle of a transfer. */
  afterChunk: (() => void) | null = null;

  async download(chatId: number, messageId: number, write: (chunk: Uint8Array) => void): Promise<void> {
    await this.note('download', chatId);
    this.own(chatId, messageId);
    const bytes = this.chat(chatId).files?.get(messageId) ?? 16;
    const chunk = new Uint8Array(64 * 1024).fill(0x41);
    for (let sent = 0; sent < bytes; sent += chunk.byteLength) {
      write(chunk.subarray(0, Math.min(chunk.byteLength, bytes - sent)));
      this.afterChunk?.();
    }
  }

  /** Seconds Telegram asks to wait before it grants its export mode. `null`: it grants it at once. */
  takeoutDelay: number | null = null;
  /** Telegram withdraws its export mode after this many pages. */
  takeoutPages = Number.POSITIVE_INFINITY;
  /** Runs after every page of an export: a test's chance to act half-way. */
  afterPage: (() => void) | null = null;
  /** Messages Telegram adds to every page of an export though nobody asked for them. */
  strays: RawMessage[] = [];

  async openExport(): Promise<ExportSession> {
    await this.note('openExport');
    let pages = 0;
    const granted = () => this.takeoutDelay === null && pages < this.takeoutPages;
    return {
      get takeout() {
        return granted();
      },
      waitSeconds: this.takeoutDelay,
      history: async (chatId, query) => {
        const page = [...(await this.history(chatId, query)), ...this.strays];
        pages++;
        this.afterPage?.();
        return page;
      },
    };
  }

  async saveDraft(chatId: number, draft: { text: string; replyTo?: number } | null): Promise<void> {
    await this.note('saveDraft', chatId);
    this.chat(chatId).draft = draft?.text;
  }

  async sendText(chatId: number, text: string, options: SendOptions): Promise<RawMessage> {
    await this.note('sendText', chatId);
    const chat = this.chat(chatId);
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
      buttons: [],
      scheduled: false,
    };
    const placed = this.place(message, options.schedule);
    this.sent.push({ chatId, text, options });
    return placed;
  }

  async markRead(chatId: number, options: { maxId?: number; clearMentions?: boolean }): Promise<void> {
    await this.note('markRead', chatId);
    this.chat(chatId).unread = 0;
    this.readMarks.push({ chatId, ...options });
  }

  // --- account tools: organize, transcribe, react ------------------------------------------------

  /** Every change organize_chats asked for, in order. */
  readonly organized: { chatId: number; archived?: boolean; muteUntil?: number; markedUnread?: boolean }[] = [];
  /** Chats whose changes Telegram refuses, and how: by default as it would for a chat it does not recognise. */
  readonly refuseOrganizing = new Set<number>();
  organizeFailure: readonly [number, string] = [400, 'PEER_ID_INVALID'];

  /** Like the archive itself, it changes whatever chat it is given. */
  private async organize(method: string, chatId: number, change: { archived?: boolean; muteUntil?: number; markedUnread?: boolean }): Promise<void> {
    await this.note(method, chatId);
    const chat = this.chat(chatId);
    if (this.refuseOrganizing.has(chatId)) throw answered(...this.organizeFailure);
    if (change.archived !== undefined) chat.archived = change.archived;
    if (change.muteUntil !== undefined) chat.muted = change.muteUntil > 0;
    this.organized.push({ chatId, ...change });
  }

  async setArchived(chatId: number, archived: boolean): Promise<void> {
    await this.organize('setArchived', chatId, { archived });
  }

  async setMuteUntil(chatId: number, until: number): Promise<void> {
    await this.organize('setMuteUntil', chatId, { muteUntil: until });
  }

  async setMarkedUnread(chatId: number, unread: boolean): Promise<void> {
    await this.organize('setMarkedUnread', chatId, { markedUnread: unread });
  }

  /** What Telegram answers to each transcription request, in turn; the last answer repeats. */
  transcripts: { text: string; pending: boolean }[] = [{ text: 'see you at seven', pending: false }];
  /** The free allowance Telegram reports to an account without Premium. */
  transcriptTrial: { remaining: number; resetsAt: Date } | null = null;
  /** How Telegram refuses transcription requests, as code and error on the wire, once it has answered so many. */
  refuseTranscription: readonly [number, string] | null = null;
  transcriptionsBeforeRefusal = 0;
  private transcriptionCalls = 0;
  /** Every transcription request, in order, with the message it named. */
  readonly transcribed: { chatId: number; messageId: number }[] = [];

  /** Transcribes any message, view-once or not, voice or not: the service has to say no. */
  async transcribe(chatId: number, messageId: number): Promise<RawTranscript> {
    await this.note('transcribe', chatId);
    this.chat(chatId);
    this.transcribed.push({ chatId, messageId });
    if (this.refuseTranscription && this.transcriptionCalls >= this.transcriptionsBeforeRefusal) throw answered(...this.refuseTranscription);
    this.transcriptionCalls++;
    const answer = (this.transcripts.length > 1 ? this.transcripts.shift() : this.transcripts[0]) ?? { text: '', pending: true };
    return {
      text: Untrusted.of(answer.text),
      pending: answer.pending,
      trialRemaining: this.transcriptTrial?.remaining ?? null,
      trialResetsAt: this.transcriptTrial?.resetsAt ?? null,
    };
  }

  /** Reactions set, `null` for a removal. */
  readonly reactions: { chatId: number; messageId: number; emoji: string | null }[] = [];
  /** How Telegram refuses reactions, as code and error on the wire: REACTION_INVALID where the chat does not allow it. */
  refuseReactions: readonly [number, string] | null = null;

  /** Reacts to any message id, like `messages()` it does not look at which chat holds it. */
  async setReaction(chatId: number, messageId: number, emoji: string | null): Promise<void> {
    await this.note('setReaction', chatId);
    this.chat(chatId);
    if (this.refuseReactions) throw answered(...this.refuseReactions);
    this.reactions.push({ chatId, messageId, emoji });
  }

  // --- reading-tools additions: things happening while the server waits -----------------------

  /** Runs at every gateway call before it is answered: a test's chance to let something happen between two looks. */
  beforeCall: ((method: string, chatId?: number) => void) | null = null;

  /** A message reaches a chat, with the next id of its id space, dated `date` (NOW unless given). */
  arrive(chatId: number, text: string, options: { outgoing?: boolean; date?: Date; action?: string } = {}): RawMessage {
    const chat = this.chat(chatId);
    const outgoing = options.outgoing ?? false;
    const space = isChannel(chatId) ? chat.messages : [...this.chats.values()].filter((other) => !isChannel(other.peer.id)).flatMap((other) => other.messages);
    const message: RawMessage = {
      id: Math.max(0, ...space.map((existing) => existing.id)) + 1,
      chatId,
      chat: chat.peer,
      date: options.date ?? NOW,
      editDate: null,
      outgoing,
      sender: outgoing ? this.me_ : chat.peer,
      text: Untrusted.of(text),
      links: [],
      replyTo: null,
      topicId: null,
      forward: null,
      media: null,
      action: options.action ?? null,
      pinned: false,
      mentioned: false,
      views: null,
      reactions: [],
      groupedId: null,
      viaBot: null,
      link: null,
      buttons: [],
      scheduled: false,
    };
    chat.messages.push(message);
    return message;
  }

  /** The other side of a chat reads the account's messages up to `messageId`. */
  readOutbox(chatId: number, messageId: number): void {
    this.chat(chatId).readOutboxMaxId = messageId;
  }

  /** Telegram counts unread mentions of the account in a chat. */
  mention(chatId: number, count: number): void {
    this.chat(chatId).unreadMentions = count;
  }

  /** Messages Telegram adds to every plain history page though nobody asked for them: other chats', or below the window. */
  historyStrays: RawMessage[] = [];

  // --- outbox additions: scheduled messages and deleting -----------------------------------------

  /** Scheduled messages by chat. Their ids are a space of their own per chat, as in Telegram. */
  readonly scheduledMessages = new Map<number, RawMessage[]>();
  /** Every deleteMessages call, in order. */
  readonly deleted: { chatId: number; ids: number[] }[] = [];

  /** Telegram delivers a send that was asked to wait at once, as it does when the time has passed by its own clock. */
  scheduleDeliversAtOnce = false;

  /**
   * Where a message that went out lands: in the chat, or, with a send time, in the chat's
   * Scheduled Messages under an id of that list's own, dated with the time it goes out.
   */
  private place(message: RawMessage, at: Date | undefined): RawMessage {
    if (!at || this.scheduleDeliversAtOnce) {
      this.chat(message.chatId).messages.push(message);
      return message;
    }
    const list = this.scheduledMessages.get(message.chatId) ?? [];
    // Telegram keeps dates in whole seconds: the send time it answers with is the one asked for, cut to the second.
    const date = new Date(Math.floor(at.getTime() / 1000) * 1000);
    const scheduled: RawMessage = { ...message, id: Math.max(0, ...list.map((existing) => existing.id)) + 1, date, scheduled: true };
    list.push(scheduled);
    this.scheduledMessages.set(message.chatId, list);
    return scheduled;
  }

  /** Careless on purpose: hands back the scheduled messages of every chat, whatever chat was asked for. */
  async scheduled(chatId: number): Promise<RawMessage[]> {
    await this.note('scheduled', chatId);
    this.chat(chatId);
    return [...this.scheduledMessages.values()].flat();
  }

  async deleteScheduled(chatId: number, ids: number[]): Promise<void> {
    await this.note('deleteScheduled', chatId);
    this.scheduledMessages.set(chatId, (this.scheduledMessages.get(chatId) ?? []).filter((message) => !ids.includes(message.id)));
  }

  /** Like Telegram outside channels, it deletes by id across the whole account, whatever chat was named. */
  async deleteMessages(chatId: number, ids: number[]): Promise<void> {
    await this.note('deleteMessages', chatId);
    this.deleted.push({ chatId, ids });
    for (const chat of this.chats.values()) {
      if (isChannel(chatId) ? chat.peer.id !== chatId : isChannel(chat.peer.id)) continue;
      chat.messages = chat.messages.filter((message) => !ids.includes(message.id));
    }
  }

  // --- media-out additions: sending files and forwarding ------------------------------------------

  /** Every file that went out, as the gateway received it. */
  readonly files: { chatId: number; name: string; data: Uint8Array; caption: string | null; options: Pick<SendOptions, 'replyTo' | 'topicId' | 'schedule'> }[] = [];
  /** Every forward that went out. */
  readonly forwards: { fromChatId: number; ids: number[]; toChatId: number; options: Pick<SendOptions, 'topicId' | 'schedule'> }[] = [];
  /** The next upload stalls past the deadline: the gateway reports it as never finished. */
  stallNextUpload = false;
  /** How many copies Telegram leaves out of its answer to the next forward, though it forwarded them. */
  dropFromNextForward = 0;

  /** The id the next message of a chat gets: the chat's own space for a channel, the account's otherwise. */
  private nextId(chatId: number): number {
    const space = isChannel(chatId) ? this.chat(chatId).messages : [...this.chats.values()].filter((other) => !isChannel(other.peer.id)).flatMap((other) => other.messages);
    return Math.max(0, ...space.map((message) => message.id)) + 1;
  }

  async sendFile(
    chatId: number,
    file: { name: string; data: Uint8Array; caption: string | null },
    options: Pick<SendOptions, 'replyTo' | 'topicId' | 'schedule'>,
  ): Promise<RawMessage> {
    await this.note('sendFile', chatId);
    const chat = this.chat(chatId);
    if (this.stallNextUpload) {
      this.stallNextUpload = false;
      throw uploadNotFinished(answered(400, 'TIMEOUT'));
    }
    const message: RawMessage = {
      id: this.nextId(chatId),
      chatId,
      chat: chat.peer,
      date: NOW,
      editDate: null,
      outgoing: true,
      sender: this.me_,
      text: Untrusted.of(file.caption ?? ''),
      links: [],
      replyTo: options.replyTo === undefined ? null : { messageId: options.replyTo, quote: null },
      topicId: options.topicId ?? null,
      forward: null,
      media: { kind: 'document', fileName: Untrusted.of(file.name), size: file.data.byteLength, selfDestructing: false, spoiler: false, downloadable: true, viewable: false },
      action: null,
      pinned: false,
      mentioned: false,
      views: null,
      reactions: [],
      groupedId: null,
      viaBot: null,
      link: null,
      buttons: [],
      scheduled: false,
    };
    // Copied, so a test sees the bytes as they were handed over even if the caller's buffer changes later.
    this.files.push({ chatId, name: file.name, data: new Uint8Array(file.data), caption: file.caption, options });
    return this.place(message, options.schedule);
  }

  /** Careless on purpose: forwards whatever it is given, view-once media and service messages included, from any chat. */
  async forward(fromChatId: number, messageIds: number[], toChatId: number, options: Pick<SendOptions, 'topicId' | 'schedule'>): Promise<RawMessage[]> {
    await this.note('forward', toChatId);
    const target = this.chat(toChatId);
    const sources = await this.messages(fromChatId, messageIds);
    const copies = sources.flatMap((source) => {
      if (!source) return [];
      const copy: RawMessage = {
        ...source,
        id: this.nextId(toChatId),
        chatId: toChatId,
        chat: target.peer,
        date: NOW,
        // Like the adapter: Telegram marks nothing in Saved Messages as outgoing, and a forward there is not the account's own writing.
        outgoing: toChatId !== this.me_.id,
        sender: this.me_,
        replyTo: null,
        topicId: options.topicId ?? null,
        forward: { from: source.sender?.name ?? Untrusted.of(''), date: source.date },
        link: null,
      };
      // Each copy is placed before the next is made, so each gets an id of its own in either space.
      return [this.place(copy, options.schedule)];
    });
    this.forwards.push({ fromChatId, ids: messageIds, toChatId, options });
    const dropped = this.dropFromNextForward;
    this.dropFromNextForward = 0;
    return copies.slice(0, copies.length - dropped);
  }

  async close(): Promise<void> {
    await this.note('close');
  }
}
