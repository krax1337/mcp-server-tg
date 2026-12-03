import type { DialogCursor, RawChatInfo, RawDialog, RawFolder, RawImage, RawMessage, RawPeer, RawTopic } from './types.js';

export const MEDIA_FILTERS = ['photo', 'video', 'photo_video', 'document', 'link', 'gif', 'voice', 'audio', 'round', 'mention', 'pinned', 'poll'] as const;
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
  /** Only ids above this (exclusive). */
  minId?: number;
  /** Only ids below this (exclusive). */
  maxId?: number;
  /** Read one forum topic instead of the whole chat. */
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
}

/**
 * Everything this server asks of Telegram. The real implementation wraps mtcute; tests use a fake.
 * The interface is deliberately small: a method that is not here cannot be reached by any tool.
 * There is no delete, edit, forward, join, leave, block, contact or account method.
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
  saveDraft(chatId: number, draft: { text: string; replyTo?: number } | null): Promise<void>;
  sendText(chatId: number, text: string, options: SendOptions): Promise<RawMessage>;
  markRead(chatId: number, options: { maxId?: number; clearMentions?: boolean }): Promise<void>;
  close(): Promise<void>;
}
