import type { DialogCursor, RawChatInfo, RawDialog, RawFolder, RawImage, RawMessage, RawPeer, RawTopic, RawTranscript } from './types.js';

export const MEDIA_FILTERS = ['photo', 'video', 'photo_video', 'document', 'link', 'gif', 'voice', 'audio', 'round_video', 'mention', 'pinned', 'poll'] as const;
export type MediaFilter = (typeof MEDIA_FILTERS)[number];

export interface DialogQuery {
  /** `exclude` reads the main list, `only` the archive, `all` both. */
  archived: 'exclude' | 'only' | 'all';
  /** `only` returns the pinned chats, `exclude` everything below them, `include` both in list order. */
  pinned: 'only' | 'exclude' | 'include';
  limit: number;
  offset?: DialogCursor;
}

export interface HistoryQuery {
  /** Telegram returns at most 100 messages per request. */
  limit: number;
  /** Start below this message id (exclusive). */
  offsetId?: number;
  /** Start below this moment (unix seconds). */
  offsetDate?: number;
  /** Shift of the window relative to the offset, in messages; negative moves towards newer ones. */
  addOffset?: number;
  /** Read one forum topic, or the comments under a channel post (the `rootId` of `discussion`), instead of the whole chat. */
  topicId?: number;
}

export interface SearchQuery {
  chatId: number;
  query: string;
  limit: number;
  offsetId?: number;
  /** A hint only: Telegram ignores it in private chats, so the caller filters the result by sender as well. */
  fromId?: number;
  minDate?: Date;
  maxDate?: Date;
  filter?: MediaFilter;
  /** Search only this forum topic. */
  topicId?: number;
}

/** Opaque position in a global search. */
export interface GlobalCursor {
  rate: number;
  peerId: number;
  id: number;
}

export interface GlobalSearchQuery {
  query: string;
  limit: number;
  offset?: GlobalCursor;
  minDate?: Date;
  maxDate?: Date;
  filter?: MediaFilter;
}

export interface Page<T, C> {
  items: T[];
  /** Where the next page starts; `null` when this one is known to be the last. */
  next: C | null;
}

/** Every message goes out as plain text and without a link preview: there is no option for either. */
export interface SendOptions {
  replyTo?: number;
  topicId?: number;
  silent?: boolean;
  /** Schedule the message for this moment instead of sending it: Telegram delivers it by itself then. */
  schedule?: Date;
}

/**
 * A run of history requests for an export. Telegram has an export mode ("takeout") with looser
 * rate limits. It is granted per account and not always at once; without it the same requests
 * go out at the ordinary pace.
 */
export interface ExportSession {
  /** Whether pages come through Telegram's export mode right now. It turns `false` when Telegram withdraws the mode half-way. */
  readonly takeout: boolean;
  /** Seconds Telegram asked to wait before granting its export mode; `null` when it was granted or no time was named. */
  readonly waitSeconds: number | null;
  /** Newest first, like `history`. */
  history(chatId: number, query: HistoryQuery): Promise<RawMessage[]>;
}

/**
 * Everything this server asks of Telegram. The real implementation wraps mtcute; tests use a fake.
 * The interface is deliberately small: a method that is not here cannot be reached by any tool.
 * There is no edit, join, leave, block, contact or account method. The two delete
 * methods are reached only for messages this server process sent or scheduled itself: the
 * service remembers those and refuses every other id.
 *
 * Chat arguments are marked ids. Callers check the access policy first; the gateway does not.
 */
export interface TelegramGateway {
  /** The logged-in account. Connects on first use; throws `TelegramError('not_logged_in')` without a valid session. */
  me(): Promise<RawPeer>;
  dialogs(query: DialogQuery): Promise<RawDialog[]>;
  /** The dialog entry of one chat, or `null` when Telegram has none. */
  peerDialog(chatId: number): Promise<RawDialog | null>;
  /** Resolves a numeric id from what the session has seen before; `null` when Telegram does not know it. */
  resolveId(chatId: number): Promise<RawPeer | null>;
  /** Resolves a public username, asking Telegram if needed. */
  resolveUsername(username: string): Promise<RawPeer | null>;
  chatInfo(chatId: number): Promise<RawChatInfo>;
  /** Newest first. */
  history(chatId: number, query: HistoryQuery): Promise<RawMessage[]>;
  messages(chatId: number, ids: number[]): Promise<(RawMessage | null)[]>;
  /**
   * Where the comments of a channel post live: the chat holding the post's copy, which roots the
   * thread, and that copy's id. Its replies are read with `history` and `topicId: rootId`. `null`
   * when the post has no comment thread. The caller checks that the chat is the channel's
   * discussion group and that the group may be read.
   */
  discussion(channelId: number, postId: number): Promise<{ chatId: number; rootId: number } | null>;
  /** Newest first. */
  search(query: SearchQuery): Promise<Page<RawMessage, number>>;
  searchGlobal(query: GlobalSearchQuery): Promise<Page<RawMessage, GlobalCursor>>;
  topics(chatId: number, query: { query?: string; limit: number }): Promise<RawTopic[]>;
  folders(): Promise<RawFolder[]>;
  /**
   * A still picture of the message's media no larger than `maxBytes`: the photo, or the preview
   * frame of a video, document, sticker or link. `null` when there is none. The caller decides
   * beforehand whether the message may be opened at all.
   */
  image(chatId: number, messageId: number, maxBytes: number): Promise<RawImage | null>;
  /**
   * Streams the file of a message to `write`, in order. An error thrown by `write` stops the
   * transfer. The caller decides beforehand whether the message may be opened, and counts and
   * limits the bytes itself in `write`.
   */
  download(chatId: number, messageId: number, write: (chunk: Uint8Array) => void): Promise<void>;
  /** Starts an export, in Telegram's export mode when Telegram grants it. The caller reads the pages and writes the file. */
  openExport(): Promise<ExportSession>;
  saveDraft(chatId: number, draft: { text: string; replyTo?: number } | null): Promise<void>;
  sendText(chatId: number, text: string, options: SendOptions): Promise<RawMessage>;
  /**
   * Sends `data` as a document named `name`, exactly as given: no compression, no preview picture.
   * The caption goes out as plain text. The caller reads, checks and limits the bytes.
   */
  sendFile(chatId: number, file: { name: string; data: Uint8Array; caption: string | null }, options: Pick<SendOptions, 'replyTo' | 'topicId' | 'schedule'>): Promise<RawMessage>;
  /**
   * Forwards messages of one chat into another, with Telegram's "forwarded from" header. Returns
   * the new messages; the caller checks beforehand that the source messages may be forwarded.
   */
  forward(fromChatId: number, messageIds: number[], toChatId: number, options: Pick<SendOptions, 'topicId' | 'schedule'>): Promise<RawMessage[]>;
  /** The chat's scheduled messages, in no particular order. */
  scheduled(chatId: number): Promise<RawMessage[]>;
  /** Removes scheduled messages before Telegram delivers them. */
  deleteScheduled(chatId: number, ids: number[]): Promise<void>;
  /** Deletes sent messages for everyone in the chat. Outside channels Telegram reads the ids account-wide. */
  deleteMessages(chatId: number, ids: number[]): Promise<void>;
  markRead(chatId: number, options: { maxId?: number; clearMentions?: boolean }): Promise<void>;
  /** Moves a chat into the archive or out of it. Only the account sees where its chats are. */
  setArchived(chatId: number, archived: boolean): Promise<void>;
  /** Notifications of a chat stay off until this moment (unix seconds); `0` turns them back on. */
  setMuteUntil(chatId: number, until: number): Promise<void>;
  /** Sets or clears the manual "unread" mark of a chat. Read receipts are not touched. */
  setMarkedUnread(chatId: number, unread: boolean): Promise<void>;
  /** Asks Telegram for its transcript of a voice message or round video. The caller decides beforehand whether the message may be opened. */
  transcribe(chatId: number, messageId: number): Promise<RawTranscript>;
  /** Sets the account's reaction on a message to one standard emoji, or removes it (`null`). */
  setReaction(chatId: number, messageId: number, emoji: string | null): Promise<void>;
  close(): Promise<void>;
}
