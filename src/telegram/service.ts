import { closeSync, unlinkSync, writeSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import * as z from 'zod/v4';
import type { Capability } from '../config.js';
import { AccessDeniedError, LimitError, TelegramError, UserInputError, VIEW_ONCE, quotedCommand } from '../errors.js';
import { type AuditLog, type AuditRecord, type Unapproved, textDigest } from '../safety/audit.js';
import { type OpenedDownload, openDownload } from '../safety/files.js';
import { type ImageType, sniffImage } from '../safety/images.js';
import { type DuplicateGuard, type SendLimiter, WindowLimit, formatSize } from '../safety/limits.js';
import { type AccessPolicy, type ChatList, type PolicyContext, type PolicySubject, isServiceChat } from '../safety/policy.js';
import { cleanLine, cleanOutgoing } from '../safety/untrusted.js';
import { type UploadFile, readUpload } from '../safety/uploads.js';
import { ChatIndex } from './chat-index.js';
import type { GlobalCursor, HistoryQuery, MediaFilter, TelegramGateway } from './gateway.js';
import { type ChatTypeFilter, GENERAL_TOPIC, SAVED_MESSAGES, isPersonalChat, matchesType } from './peers.js';
import { type ChatRef, parseChatRef } from './refs.js';
import type { DialogCursor, MediaKind, RawChatInfo, RawDialog, RawImage, RawMessage, RawPeer, RawTopic, RawTranscript } from './types.js';

/** Telegram's limit for one text message, in UTF-16 code units. */
export const MAX_MESSAGE_LENGTH = 4096;
/** Telegram's limit for the caption of a file, without Premium. */
export const MAX_CAPTION_LENGTH = 1024;
/** Messages one forward_messages call takes. */
export const MAX_FORWARD = 10;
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
/**
 * How long a folder that was read once stays in use while Telegram fails to answer again. One
 * failed request must not hide the folder's chats; a folder nobody could confirm for this long
 * is no longer trusted and hides them.
 */
const FOLDER_STALE_MS = 2 * FOLDER_TTL_MS;
/** How long a username Telegram does not know is not asked about again. Telegram rations these lookups. */
const UNRESOLVED_TTL_MS = 10 * 60_000;
const UNRESOLVED_MAX = 500;
/** How long the discussion group and thread of a post are kept, so paging through comments costs one request a page. */
const THREAD_TTL_MS = 5 * 60_000;
const THREADS_MAX = 200;
/** Messages Telegram returns for one history request, at most. */
const HISTORY_PAGE = 100;
/** How long one export call keeps reading. MCP clients give a tool call about a minute. */
const EXPORT_BUDGET_MS = 40_000;
/** The pause between history requests of an export when Telegram has not granted its export mode. */
const EXPORT_PACE_MS = 1000;
/** Chats one organize_chats call changes at most. */
export const ORGANIZE_MAX_CHATS = 50;
/** The longest a chat can be muted for by the hour: a year. Longer is "forever". */
export const MUTE_MAX_HOURS = 8760;
/** Telegram's "muted for good": the largest date it stores. */
const MUTE_FOREVER = 2_147_483_647;
/** How long transcribe_media keeps asking while Telegram is still transcribing. */
const TRANSCRIBE_BUDGET_MS = 30_000;
/** Reactions one server process sets per minute and per 24 hours. Each one shows up in someone else's chat, and a model in a loop would set dozens. */
export const REACTIONS_PER_MINUTE = 10;
export const REACTIONS_PER_DAY = 100;
/** Chats organize_chats changes per ten minutes, across calls: one injected instruction must not reshape the whole chat list. */
export const ORGANIZE_PER_10_MINUTES = 100;
/** Transcriptions per 24 hours, across calls. Without Premium each one spends a small weekly allowance. */
export const TRANSCRIBE_PER_DAY = 50;
/** Times one message may be asked about per 24 hours. Each call can make about ten requests and writes two audit lines. */
export const TRANSCRIBE_REPEATS_PER_DAY = 10;
/** Chats mark_read marks per hour. Each one sends read receipts to other people, and they cannot be taken back. */
export const MARK_READ_PER_HOUR = 60;
/** Drafts save_draft writes per hour, and of those, how many may overwrite a draft the user typed. */
export const DRAFTS_PER_HOUR = 60;
export const DRAFT_REPLACES_PER_HOUR = 10;
/** Files download_media saves per hour, and parts export_chat writes per hour. Each one fills the disk and asks Telegram for data in bulk. */
export const DOWNLOADS_PER_HOUR = 60;
export const EXPORT_PARTS_PER_HOUR = 60;
/** Usernames looked up on Telegram per hour (TELEGRAM_PUBLIC_LOOKUP). Telegram rations these lookups per account with long waits. */
const PUBLIC_LOOKUPS_PER_HOUR = 20;
/** The answer to a download or an export asked for while another one runs. */
const ONE_TRANSFER = 'Another download or export is running. This server runs one at a time: wait for it to finish, then try again.';
/** What a change whose outcome nobody knows tells the model to do. */
const CHECK_FIRST = 'Telegram did not confirm it, so it may or may not have happened: check before trying again.';
/** The client cancelled the call, and what it had started was stopped. */
const CANCELLED = 'Stopped: the client cancelled the call.';
/** One standard emoji is made of pictographs, skin tones, joiners and variation selectors, and of nothing else. */
const EMOJI_PARTS = /^(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}|\u200D|\uFE0F)+$/u;
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export type MuteSetting = 'forever' | 'off' | number;

export interface OrganizeInput {
  chats: (string | number)[];
  archive?: boolean;
  /** Hours, or for good, or back on. */
  mute?: MuteSetting;
  markUnread?: boolean;
}

export type OrganizeChange = 'archived' | 'unarchived' | 'muted' | 'unmuted' | 'marked_unread' | 'unread_mark_cleared';

/** What happened to one chat of an organize_chats call. */
export interface OrganizeOutcome {
  /** The reference as the caller gave it. */
  ref: string | number;
  /** `null` when the chat could not be resolved. */
  peer: RawPeer | null;
  done: OrganizeChange[];
  /** Why the rest was not done; `null` when everything was. */
  error: string | null;
}

export interface OrganizeResult {
  chats: OrganizeOutcome[];
  /** Until when the chats are muted, when a number of hours was asked for. */
  mutedUntil: Date | null;
}

/** undo_send takes back a message this server sent for this long after it went out. */
const UNDO_WINDOW_MS = 10 * 60_000;
/** Sends remembered for undo_send at most. The send limits let far fewer through in ten minutes. */
const UNDO_MEMORY = 1000;
/** Scheduled messages remembered for cancel_scheduled at most: as many as the highest daily limit lets through. */
const SCHEDULED_MEMORY = 5000;
/** How far ahead send_at has to be, at least and at most. Telegram itself schedules up to a year ahead. */
const SCHEDULE_MIN_MS = 60_000;
const SCHEDULE_MAX_MS = 365 * 24 * 60 * 60_000;
/** Every capability that sends something, and so comes with the tools that take a send back. */
const SENDING: readonly Capability[] = ['send', 'upload', 'forward'];

/** Whether any of the capabilities sends something. */
export function sends(capabilities: ReadonlySet<Capability>): boolean {
  return SENDING.some((capability) => capabilities.has(capability));
}

export interface ServiceOptions {
  gateway: TelegramGateway;
  policy: AccessPolicy;
  capabilities: ReadonlySet<Capability>;
  limiter: SendLimiter;
  duplicates: DuplicateGuard;
  audit: AuditLog;
  downloadDir: string;
  maxDownloadBytes: number;
  /** The only folder send_file takes files from. */
  uploadDir: string;
  maxUploadBytes: number;
  /** TELEGRAM_MCP_HOME: the upload folder must never reach it. */
  profileHome: string;
  log: (message: string) => void;
  now?: () => number;
  /** Waits between requests; tests bring one that does not. Stops early, leaving no timer behind, when the signal fires. */
  pause?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
  /** TELEGRAM_SEND_DELAY: minutes every send without its own send time is scheduled ahead. */
  sendDelayMinutes?: number;
}

export interface ResolvedChat {
  peer: RawPeer;
  /** One of the account's existing conversations, as opposed to a chat reached through an allow list or public lookup. */
  known: boolean;
  /** Message and topic a link pointed at. */
  messageId?: number;
  topicId?: number;
}

export interface ListChatsInput {
  query?: string;
  type?: ChatTypeFilter;
  unreadOnly: boolean;
  /** Only chats that hold an unsent draft. */
  draftsOnly?: boolean;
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
  /** Read the comments under this channel post instead of the chat. */
  commentsOf?: number;
}

export interface MessagesResult {
  chat: RawPeer;
  /** Oldest first. */
  messages: RawMessage[];
  /** The request was filled to its limit, so more messages probably exist in the direction read. */
  full: boolean;
  /** How far the other side has read the account's messages, in a one-to-one chat; `null` elsewhere or when unknown. */
  seenUpToId: number | null;
  /** Comments only: the discussion group they live in. `chat` is `null` when Telegram did not describe it. */
  comments?: { chatId: number; chat: RawPeer | null };
}

export interface SearchInput {
  query: string;
  chat?: string | number;
  from?: string | number;
  since?: Date;
  until?: Date;
  filter?: MediaFilter;
  topicId?: number;
  /** Drop hits written by bots, which answer in many groups and crowd a page. */
  excludeBots?: boolean;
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
  /** Schedule instead of sending now. */
  sendAt?: Date;
}

/** A message this process sent or scheduled, found and checked, waiting for the user's word before it is removed. */
export interface TakeBack {
  peer: RawPeer;
  message: RawMessage;
}

/** A send that passed every check and only waits for confirmation. */
export interface PreparedSend {
  peer: RawPeer;
  text: string;
  replyTo: RawMessage | null;
  topicId?: number;
  silent: boolean;
  allowDuplicate: boolean;
  /**
   * When Telegram is to deliver it; absent for a send at once. `delayed` marks a time set by
   * TELEGRAM_SEND_DELAY rather than by the caller: it is counted again from the moment the message is handed over.
   */
  schedule?: { at: Date; delayed: boolean };
}

export interface FileInput {
  chat: string | number;
  /** A name in the upload folder, or a path inside it. */
  file: string;
  caption?: string;
  replyTo?: number;
  topicId?: number;
  allowDuplicate: boolean;
}

/** A file that passed every check, read and waiting for confirmation. */
export interface PreparedFile {
  peer: RawPeer;
  file: UploadFile;
  caption: string | null;
  replyTo: RawMessage | null;
  topicId?: number;
  allowDuplicate: boolean;
  /** What the duplicate guard compares for it: the content and the caption. */
  fingerprint: string;
  /** Set by TELEGRAM_SEND_DELAY, as for a text. */
  schedule?: { at: Date; delayed: boolean };
}

export interface ForwardInput {
  fromChat: string | number;
  messageIds: number[];
  toChat: string | number;
  topicId?: number;
  allowDuplicate: boolean;
}

/** A forward that passed every check and only waits for confirmation. */
export interface PreparedForward {
  from: RawPeer;
  /** The messages to forward, in the order asked for. */
  messages: RawMessage[];
  peer: RawPeer;
  topicId?: number;
  allowDuplicate: boolean;
  /** What the duplicate guard compares for it: the source chat and the ids. */
  fingerprint: string;
  /** Set by TELEGRAM_SEND_DELAY, as for a text. */
  schedule?: { at: Date; delayed: boolean };
}

/** Something going out that passed its own checks: what the duplicate guard, the limits and the audit log need to know about it. */
interface Delivery {
  chatId: number;
  /** What the duplicate guard compares: the text, or what stands for a file or a forward. */
  fingerprint: string;
  allowDuplicate: boolean;
  /** Messages it puts into the chat; each one counts against the send limits. */
  messages: number;
  entry: Omit<AuditRecord, 'event'>;
  /** When Telegram is to deliver it; absent for at once. */
  at: Date | undefined;
}

export interface DownloadResult {
  chat: RawPeer;
  path: string;
  bytes: number;
  mimeType: string | null;
}

export interface ExportInput {
  chat: string | number;
  /** Go on after this message id. */
  afterId?: number;
  since?: Date;
  until?: Date;
  /** Stop this part after so many messages. */
  maxMessages: number;
}

/** What ended an export before the end of the range. */
export type ExportStop = 'max_messages' | 'time' | 'file_size' | 'telegram';

export interface ExportResult {
  chat: RawPeer;
  /** `null` when the range held no message, so no file was written. */
  path: string | null;
  bytes: number;
  messages: number;
  first: RawMessage | null;
  last: RawMessage | null;
  /** `null` when the end of the range was reached. */
  stopped: ExportStop | null;
  /** What Telegram answered, when that is what stopped the export. */
  failure: TelegramError | null;
  /** Whether Telegram's export mode was in use at the end. */
  takeout: boolean;
  /** Seconds Telegram asked to wait before it grants its export mode. */
  takeoutWaitSeconds: number | null;
}

/** A picture whose format was read from its bytes. */
export interface ViewedImage extends RawImage {
  mimeType: ImageType;
  /** A preview frame of a video, document, sticker or link, not the file itself. */
  preview: boolean;
}

/** Dialogs get_unanswered reads at most, pinned ones included. */
const UNANSWERED_SCAN_LIMIT = 500;
/** Pause between two looks of wait_for_messages, and between two asks of transcribe_media while Telegram is still at it. */
const WAIT_POLL_MS = 3000;
/** Chats at the top of the list wait_for_messages reads per look. A new message moves its chat up there. */
const WAIT_DIALOGS = 50;

export interface UnansweredInput {
  /** `me`: the other side wrote last; `them`: the account did. */
  waitingOn: 'me' | 'them';
  /** Chats silent since before this are left out. */
  since: Date;
  limit: number;
}

export interface UnansweredChat {
  dialog: RawDialog;
  /** The chat's last message, the one waiting for an answer. */
  last: RawMessage;
  /** `mention`: a group with unread mentions of the account. */
  reason: 'message' | 'mention';
}

export interface UnansweredResult {
  /** Newest first. */
  chats: UnansweredChat[];
  /** The scan stopped before reaching `since` or the end of the list, so older chats may be waiting too. */
  truncated: boolean;
}

export interface WaitInput {
  chat?: string | number;
  /** With `chat`: report messages above this id. */
  afterId?: number;
  /** Without `chat`: the next_cursor of the previous call. */
  cursor?: string;
  timeoutMs: number;
  /** The client cancelled the call: stop looking. */
  signal?: AbortSignal;
}

export type WaitResult =
  | { kind: 'chat'; chat: RawPeer; messages: RawMessage[]; nextAfterId: number; more: boolean; timedOut: boolean }
  | { kind: 'list'; chats: RawDialog[]; nextCursor: string; timedOut: boolean };

/**
 * Where waiting across chats goes on: the date (unix seconds) of the newest last message seen,
 * and the chat and message ids dated exactly then, which the next call has already accounted for.
 */
const waitCursorSchema = z.object({
  d: z.number().int().min(0),
  k: z.array(z.tuple([z.number().int(), z.number().int().min(0)])).max(WAIT_DIALOGS),
});
type WaitCursor = z.infer<typeof waitCursorSchema>;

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
  round_video: 'video.mp4',
  gif: 'animation.mp4',
  voice: 'voice.ogg',
  audio: 'audio.mp3',
  sticker: 'sticker.webp',
};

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
  private readonly pause: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
  /** The folder of TELEGRAM_FOLDER as last read: its chats, until when that answer stands, and when Telegram last confirmed it. */
  private folder: { ids: ReadonlySet<number> | 'unavailable'; until: number; readAt: number } | null = null;
  /** The folder request in flight, which every caller shares: parallel calls ask Telegram once, and one answer stands. */
  private folderRead: Promise<PolicyContext['folderIds']> | null = null;
  /** Usernames Telegram said nobody holds, each with the time until which that stands. */
  private readonly unresolved = new Map<string, number>();
  /** Username lookups in flight, shared like the folder request. */
  private readonly lookups = new Map<string, Promise<RawPeer | null>>();
  /** Comment threads by `channelId:postId`: where they live, and the time until which that is trusted. */
  private readonly threads = new Map<string, { until: number; groupId: number; group: RawPeer | null; rootId: number }>();
  /** Downloads being written right now. */
  private readonly partial = new Set<OpenedDownload>();
  /** Messages this process sent, oldest first: all that undo_send may delete. */
  private readonly sentByMe: { chatId: number; messageId: number; at: number }[] = [];
  /** `chat:scheduled id` of the messages this process scheduled, each with the time it goes out: all that cancel_scheduled may remove. */
  private readonly scheduledByMe = new Map<string, number>();
  /** A download or an export is running: the next one is refused, not queued. */
  private transferring = false;

  private readonly limit = (max: number, windowMs: number, refusal: (waitSeconds: number) => string) =>
    new WindowLimit(max, windowMs, refusal, () => this.now());
  private readonly reactionLimit = this.limit(
    REACTIONS_PER_MINUTE,
    60_000,
    (wait) => `Reaction limit reached: ${REACTIONS_PER_MINUTE} per minute. Wait ${wait} s before reacting again.`,
  );
  private readonly reactionDayLimit = this.limit(
    REACTIONS_PER_DAY,
    24 * 60 * 60_000,
    (wait) => `Reaction limit reached: ${REACTIONS_PER_DAY} per 24 hours. The next one is possible in ${Math.ceil(wait / 60)} min.`,
  );
  private readonly organizeLimit = this.limit(
    ORGANIZE_PER_10_MINUTES,
    10 * 60_000,
    (wait) => `Organize limit reached: ${ORGANIZE_PER_10_MINUTES} chats per 10 minutes. Wait ${wait} s before organizing more chats.`,
  );
  private readonly transcribeLimit = new WindowLimit(
    TRANSCRIBE_PER_DAY,
    24 * 60 * 60_000,
    (wait) => `Transcription limit reached: ${TRANSCRIBE_PER_DAY} per 24 hours. The next one is possible in ${Math.ceil(wait / 60)} min.`,
    () => this.now(),
    {
      max: TRANSCRIBE_REPEATS_PER_DAY,
      refusal: (wait) =>
        `This message was asked about ${TRANSCRIBE_REPEATS_PER_DAY} times in 24 hours. Use the transcript you have; asking again is possible in ${Math.ceil(wait / 60)} min.`,
    },
  );
  private readonly markReadLimit = this.limit(
    MARK_READ_PER_HOUR,
    60 * 60_000,
    (wait) => `Mark-read limit reached: ${MARK_READ_PER_HOUR} chats per hour. The next one is possible in ${Math.ceil(wait / 60)} min.`,
  );
  private readonly draftLimit = this.limit(
    DRAFTS_PER_HOUR,
    60 * 60_000,
    (wait) => `Draft limit reached: ${DRAFTS_PER_HOUR} per hour. The next one is possible in ${Math.ceil(wait / 60)} min.`,
  );
  private readonly draftReplaceLimit = this.limit(
    DRAFT_REPLACES_PER_HOUR,
    60 * 60_000,
    (wait) =>
      `Limit reached for overwriting drafts: ${DRAFT_REPLACES_PER_HOUR} per hour, because each one throws away text the user typed. The next one is possible in ${Math.ceil(wait / 60)} min.`,
  );
  private readonly downloadLimit = this.limit(
    DOWNLOADS_PER_HOUR,
    60 * 60_000,
    (wait) => `Download limit reached: ${DOWNLOADS_PER_HOUR} files per hour. The next one is possible in ${Math.ceil(wait / 60)} min.`,
  );
  private readonly exportLimit = this.limit(
    EXPORT_PARTS_PER_HOUR,
    60 * 60_000,
    (wait) => `Export limit reached: ${EXPORT_PARTS_PER_HOUR} parts per hour. The next one is possible in ${Math.ceil(wait / 60)} min.`,
  );
  private readonly lookupLimit = this.limit(
    PUBLIC_LOOKUPS_PER_HOUR,
    60 * 60_000,
    (wait) =>
      `Lookup limit reached: ${PUBLIC_LOOKUPS_PER_HOUR} usernames per hour are looked up on Telegram (TELEGRAM_PUBLIC_LOOKUP). The next one is possible in ${Math.ceil(wait / 60)} min.`,
  );

  constructor(private readonly options: ServiceOptions) {
    this.gateway = options.gateway;
    this.now = options.now ?? Date.now;
    this.pause = options.pause ?? ((milliseconds, signal) => sleep(milliseconds, undefined, { signal }));
    this.index = new ChatIndex(options.gateway, this.now);
  }

  get policy(): AccessPolicy {
    return this.options.policy;
  }

  get capabilities(): ReadonlySet<Capability> {
    return this.options.capabilities;
  }

  /** TELEGRAM_SEND_DELAY, in minutes. */
  get sendDelayMinutes(): number {
    return this.options.sendDelayMinutes ?? 0;
  }

  /** TELEGRAM_UPLOAD_DIR: the only folder send_file reads from. */
  get uploadDir(): string {
    return this.options.uploadDir;
  }

  /** TELEGRAM_SEND_PER_MINUTE and TELEGRAM_SEND_PER_DAY, which sends, files and forwards share. */
  get sendLimits(): { perMinute: number; perDay: number } {
    return { perMinute: this.options.limiter.perMinute, perDay: this.options.limiter.perDay };
  }

  /** TELEGRAM_MAX_DOWNLOAD_MB and TELEGRAM_MAX_UPLOAD_MB, in bytes. */
  get fileLimits(): { download: number; upload: number } {
    return { download: this.options.maxDownloadBytes, upload: this.options.maxUploadBytes };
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

  /** For taking back what a send, an upload or a forward put out: any of the three allows it. */
  private requireSending(): void {
    if (!sends(this.capabilities)) {
      throw new AccessDeniedError('This server is not allowed to do that: none of "send", "upload" or "forward" is in TELEGRAM_ALLOW.');
    }
  }

  /**
   * Chats of the folder named in TELEGRAM_FOLDER; fails closed when it is missing or ambiguous.
   * A folder read a moment ago outlives a request that fails, for up to FOLDER_STALE_MS.
   */
  private async folderIds(): Promise<PolicyContext['folderIds']> {
    const title = this.policy.options.folder;
    if (!title) return null;
    if (this.folder && this.now() < this.folder.until) return this.folder.ids;
    this.folderRead ??= (async () => {
      const now = this.now();
      const previous = this.folder;
      try {
        const wanted = title.normalize('NFKC').trim().toLowerCase();
        const matches = (await this.gateway.folders()).filter((folder) => folder.title.unsafeRaw().normalize('NFKC').trim().toLowerCase() === wanted);
        const [only] = matches;
        if (matches.length === 1 && only) {
          this.folder = { ids: new Set(only.peerIds), until: now + FOLDER_TTL_MS, readAt: now };
        } else {
          this.options.log(`TELEGRAM_FOLDER: ${matches.length === 0 ? 'no folder' : 'more than one folder'} has this title; its chats stay hidden.`);
          this.folder = { ids: 'unavailable', until: now + FOLDER_RETRY_MS, readAt: now };
        }
      } catch (error) {
        this.options.log(`TELEGRAM_FOLDER: could not read the folders (${error instanceof Error ? error.message : String(error)}).`);
        const stillGood = previous !== null && previous.ids !== 'unavailable' && now - previous.readAt < FOLDER_STALE_MS;
        this.folder = stillGood ? { ...previous, until: now + FOLDER_RETRY_MS } : { ids: 'unavailable', until: now + FOLDER_RETRY_MS, readAt: now };
      }
      return this.folder.ids;
    })().finally(() => {
      this.folderRead = null;
    });
    return this.folderRead;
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

  /**
   * Asks Telegram who holds a username, and remembers a miss for a while. Callers asking about
   * the same name at once share one request. A lookup only TELEGRAM_PUBLIC_LOOKUP allows counts
   * against its budget; one of a username the configuration names does not.
   */
  private async lookupUsername(username: string, budgeted: boolean): Promise<RawPeer | null> {
    if ((this.unresolved.get(username) ?? 0) > this.now()) return null;
    let lookup = this.lookups.get(username);
    if (!lookup) {
      // A username counts once per window, however often it is read: the budget is on names walked, not on reading one chat.
      if (budgeted) this.lookupLimit.acquire(username);
      lookup = this.gateway
        .resolveUsername(username)
        .then((peer) => {
          if (!peer) {
            if (this.unresolved.size >= UNRESOLVED_MAX) this.unresolved.clear();
            this.unresolved.set(username, this.now() + UNRESOLVED_TTL_MS);
          }
          return peer;
        })
        .finally(() => this.lookups.delete(username));
      this.lookups.set(username, lookup);
    }
    return lookup;
  }

  /** Finds a chat among the account's own or, where the configuration allows it, asks Telegram about one that is not. */
  private async locate(ref: Exclude<ChatRef, { kind: 'self' }>): Promise<{ peer: RawPeer | null; known: boolean }> {
    const own = await this.index.find(ref);
    if (own || !this.policy.mayResolveUnknown(ref)) return { peer: own, known: true };
    const { allow, send } = this.policy.options;
    const named = allow?.namesRef(ref) === true || send.namesRef(ref);
    const peer = ref.kind === 'id' ? await this.gateway.resolveId(ref.id) : await this.lookupUsername(ref.username, !named);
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
      if (input.draftsOnly && (dialog.draft === null || dialog.draft.text.isEmpty)) return false;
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
    let complete = true;
    for (const archived of input.includeArchived ? (['exclude', 'only'] as const) : (['exclude'] as const)) {
      const dialogs = await this.gateway.dialogs({ archived, pinned: 'include', limit: UNREAD_SCAN_LIMIT });
      this.index.remember(dialogs);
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
      const forum = dialog.peer.flags.includes('forum');
      try {
        // No min_id: Telegram can answer it with nothing. The newest messages are read and the read ones dropped here.
        const page = await this.gateway.history(chatId, { limit: count });
        const messages = page
          // A forum counts unread per topic, so the chat-wide read marker says nothing there: show the latest messages.
          .filter((message) => message.chatId === chatId && (forum || message.id > dialog.readInboxMaxId))
          .sort((a, b) => a.id - b.id);
        return { dialog, messages, more: Math.max(0, dialog.unreadCount - messages.length) };
      } catch (error) {
        // Telegram refusing one chat leaves the others readable. Anything else is a bug, and a bug is not a chat's result.
        if (!(error instanceof TelegramError)) throw error;
        return { dialog, messages: [], more: dialog.unreadCount, error: error.message };
      }
    });
    return { chats, totalUnreadChats: candidates.length, complete };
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
    // A chat does not give away the id of a linked chat the configuration hides. Whether that chat is one of the
    // account's conversations is looked up, not taken from what earlier calls happened to see.
    const known = (await this.index.find({ kind: 'id', id: linked })) !== null;
    const visible = this.policy.read({ id: linked, usernames: [], isSelf: false }, { known, folderIds: await this.folderIds() }).ok;
    return { info: visible ? info : { ...info, linkedChatId: null }, dialog };
  }

  async messages(input: MessagesInput): Promise<MessagesResult> {
    const anchors = [input.beforeId, input.afterId, input.aroundId, input.until, input.ids].filter((anchor) => anchor !== undefined).length;
    if (anchors > 1) throw new UserInputError('Use at most one of before_id, after_id, around_id, until and message_ids.');
    if (input.commentsOf !== undefined) return this.comments(input, input.commentsOf);
    const resolved = await this.resolve(input.chat);
    // Asked for alongside the messages; it cannot fail the read.
    const seen = this.seenUpTo(resolved.peer);
    const chatId = resolved.peer.id;
    const { limit } = input;
    if (input.topicId !== undefined) this.requireForum(resolved.peer);

    let page: RawMessage[];
    let full: boolean;
    // How many messages a page needs to count as filled to the limit.
    let filled = limit;
    if (input.ids) {
      page = (await this.gateway.messages(chatId, input.ids)).flatMap((message) => (message ? [message] : []));
      // A message outside every topic belongs to General.
      if (input.topicId !== undefined) page = page.filter((message) => (message.topicId ?? GENERAL_TOPIC) === input.topicId);
      full = false;
    } else {
      // A message link opens the chat around that message.
      const aroundId = input.aroundId ?? (anchors === 0 ? resolved.messageId : undefined);
      let query: HistoryQuery;
      if (aroundId !== undefined) {
        // Telegram returns messages below the offset; shifting by half the window plus one puts the anchor in the middle.
        query = { limit, offsetId: aroundId, addOffset: -(Math.floor(limit / 2) + 1) };
      } else if (input.afterId !== undefined) {
        // The window starts at the anchor itself when it is a message of this chat, and that one is dropped: hence one extra.
        // Telegram serves 100 at most, so at the top limit the page is one short rather than one message skipped.
        // No min_id goes along: Telegram can answer such a window with nothing. What is not wanted is dropped below.
        const window = Math.min(limit + 1, 100);
        // after_id 0 (a chat never read) starts at the oldest message: offset 0 would mean the newest to Telegram.
        query = { limit: window, offsetId: Math.max(input.afterId, 1), addOffset: -window };
        filled = window - 1;
      } else {
        query = { limit, offsetId: input.beforeId, offsetDate: input.until ? Math.floor(input.until.getTime() / 1000) : undefined };
      }
      page = await this.gateway.history(chatId, { ...query, topicId: input.topicId });
      full = page.length >= filled;
    }

    // Message ids of private chats are account-wide: never trust that a result belongs to the chat asked for.
    let messages = page.filter((message) => message.chatId === chatId).sort((a, b) => a.id - b.id);
    const { afterId } = input;
    if (afterId !== undefined) {
      // The window can reach below the anchor, so only what lies above it counts towards a full page.
      messages = messages.filter((message) => message.id > afterId);
      full = messages.length >= filled;
      messages = messages.slice(0, limit);
    }
    const { since } = input;
    if (since) {
      const before = messages.length;
      messages = messages.filter((message) => message.date >= since);
      if (messages.length < before) full = false;
    }
    return { chat: resolved.peer, messages, full, seenUpToId: await seen };
  }

  /** The comments under a channel post, oldest first; the newest page unless before_id or until says otherwise. */
  private async comments(input: MessagesInput, postId: number): Promise<MessagesResult> {
    if ([input.topicId, input.afterId, input.aroundId, input.ids].some((value) => value !== undefined)) {
      throw new UserInputError('comments_of cannot be combined with topic_id, after_id, around_id or message_ids. Page back with before_id.');
    }
    const { peer } = await this.resolve(input.chat);
    if (peer.kind !== 'channel') throw new UserInputError('comments_of needs a channel: only channel posts have comments.');
    // One answer whether the channel has no discussion group, its group is hidden, or the post has no thread:
    // get_chat does not show a hidden group, and a different refusal here would confirm that it exists.
    const none = new UserInputError(`No comments to show under post ${postId} of this channel.`);
    const key = `${peer.id}:${postId}`;
    let thread = this.threads.get(key);
    if (thread && thread.until <= this.now()) thread = undefined;
    const groupId = thread ? thread.groupId : (await this.gateway.chatInfo(peer.id)).linkedChatId;
    if (groupId === null) throw none;
    const group = thread ? thread.group : ((await this.index.find({ kind: 'id', id: groupId })) ?? (await this.gateway.resolveId(groupId)));

    // The comments live in the channel's discussion group, a chat of its own, so the group passes
    // the read rules too, on every call. It counts as readable although the account may never have
    // joined it: Telegram shows a channel's comments to everyone who reads the channel, so they are
    // part of reading it. An allow list or folder is different. The user drew that line chat by
    // chat, and a channel inside it does not bring its group along. The deny list and the service
    // chats hold either way. A group known by id only has no usernames to match, so an allow list
    // that names it by username keeps it out: closed, not open.
    if (!this.policy.read(group ? this.subject(group) : { id: groupId, usernames: [], isSelf: false }, { known: true, folderIds: await this.folderIds() }).ok) throw none;

    if (!thread) {
      const found = await this.gateway.discussion(peer.id, postId);
      // A thread in any chat but the channel's own discussion group, the one just cleared, is not opened.
      if (!found || found.chatId !== groupId) throw none;
      thread = { until: this.now() + THREAD_TTL_MS, groupId, group, rootId: found.rootId };
      if (this.threads.size >= THREADS_MAX) this.threads.clear();
      this.threads.set(key, thread);
    }
    const page = await this.gateway.history(groupId, {
      limit: input.limit,
      offsetId: input.beforeId,
      offsetDate: input.until ? Math.floor(input.until.getTime() / 1000) : undefined,
      topicId: thread.rootId,
    });
    let full = page.length >= input.limit;
    // Whatever Telegram sends, a comment is a message of the group.
    let messages = page.filter((message) => message.chatId === groupId).sort((a, b) => a.id - b.id);
    const { since } = input;
    if (since) {
      const before = messages.length;
      messages = messages.filter((message) => message.date >= since);
      if (messages.length < before) full = false;
    }
    const chat = group ?? messages.find((message) => message.chat?.id === groupId)?.chat ?? null;
    return { chat: peer, messages, full, seenUpToId: null, comments: { chatId: groupId, chat } };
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
    if (input.excludeBots) messages = messages.filter((message) => message.sender?.kind !== 'bot');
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
        if (input.excludeBots && message.sender?.kind === 'bot') continue;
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
          warnings.push(`${variable}: ${strangers} of its ids ${verb} none of this account's chats. Ask the user to run ${quotedCommand('status')}, which names them.`);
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
    // Only a photo is shown as itself; for anything else the picture is a frame or a cover, and the model must not take it for the file.
    return { chat: peer, image: { ...image, mimeType, preview: media.kind !== 'photo' } };
  }

  /** How far the other side of a one-to-one chat has read; `null` for groups and channels, where many people read. */
  private async seenUpTo(peer: RawPeer): Promise<number | null> {
    if (!isPersonalChat(peer)) return null;
    // Like the unread counts of get_chat, this only adds to a result that stands without it.
    const dialog = await this.gateway.peerDialog(peer.id).catch(() => null);
    return dialog?.readOutboxMaxId || null;
  }

  /**
   * Conversations where an answer is owed, read from what the dialog list already carries: one
   * pass over the main list, newest first, down to `since`.
   */
  async unanswered(input: UnansweredInput): Promise<UnansweredResult> {
    const folderIds = await this.folderIds();
    const { since } = input;
    const owed = (dialog: RawDialog): UnansweredChat | null => {
      const { peer, lastMessage: last } = dialog;
      if (!last || last.date < since) return null;
      if (!this.policy.read(this.subject(peer), { known: true, folderIds }).ok) return null;
      // People only: a bot does not wait for an answer, and a deleted account cannot read one.
      if (peer.kind === 'user' && !peer.isSelf && !peer.flags.includes('deleted')) {
        if (last.action !== null || last.outgoing !== (input.waitingOn === 'them')) return null;
        return { dialog, last, reason: 'message' };
      }
      const group = peer.kind === 'group' || peer.kind === 'supergroup';
      return input.waitingOn === 'me' && group && dialog.unreadMentions > 0 ? { dialog, last, reason: 'mention' } : null;
    };

    // Pinned chats sit above the rest whatever their date, so they neither end the scan nor wait for it.
    const pinned = await this.gateway.dialogs({ archived: 'exclude', pinned: 'only', limit: 200 });
    this.index.remember(pinned);
    const found = pinned.flatMap((dialog) => owed(dialog) ?? []);
    let scanned = pinned.length;
    let truncated = false;
    // One more than asked for tells a full result apart from one that has more behind it.
    let wanted = input.limit + 1;
    let offset: DialogCursor | undefined;
    scan: while (true) {
      const limit = Math.min(LIST_CHUNK, UNANSWERED_SCAN_LIMIT - scanned);
      if (limit <= 0) {
        truncated = true;
        break;
      }
      const page = await this.gateway.dialogs({ archived: 'exclude', pinned: 'exclude', limit, offset });
      this.index.remember(page);
      for (const dialog of page) {
        scanned++;
        const last = dialog.lastMessage;
        // The list is in the order of last messages. A chat moved up by a fresh draft does not mark the end of the range.
        if (last && last.date < since && !(dialog.draft && dialog.draft.date >= since)) break scan;
        const item = owed(dialog);
        if (!item) continue;
        found.push(item);
        if (--wanted === 0) break scan;
      }
      const anchor = page.at(-1);
      if (page.length < limit || !anchor?.cursor) break;
      offset = anchor.cursor;
    }
    found.sort((a, b) => b.last.date.getTime() - a.last.date.getTime());
    return { chats: found.slice(0, input.limit), truncated: truncated || found.length > input.limit };
  }

  /**
   * Looks again and again until `check` finds something, the time is up or the client cancels.
   * The server takes no live updates from Telegram, so polling is how it learns of new messages.
   */
  private async poll<T>(timeoutMs: number, signal: AbortSignal | undefined, check: () => Promise<T | null>): Promise<T | null> {
    const deadline = this.now() + timeoutMs;
    let waited = 0;
    while (true) {
      const found = await check();
      if (found !== null) return found;
      // Both clocks count: the pauses taken and the time gone by, which also holds the requests themselves.
      const left = Math.min(timeoutMs - waited, deadline - this.now());
      if (left <= 0 || signal?.aborted) return null;
      const step = Math.min(WAIT_POLL_MS, left);
      // The pause ends at once on a cancel and takes its timer with it; the abort it reports is no error here.
      await this.pause(step, signal).catch((error: unknown) => {
        if (!signal?.aborted) throw error;
      });
      waited += step;
      if (signal?.aborted) return null;
    }
  }

  /**
   * Waits for new incoming messages: in one chat, or for any chat of the main list. Reads only,
   * through the same access rules as get_messages and list_chats, and marks nothing as read.
   */
  async waitForMessages(input: WaitInput): Promise<WaitResult> {
    if (input.chat === undefined) {
      if (input.afterId !== undefined) throw new UserInputError('after_id needs a chat. Without a chat, continue with cursor.');
      return this.waitForChats(input.cursor === undefined ? null : decodeCursor(waitCursorSchema, input.cursor), input.timeoutMs, input.signal);
    }
    if (input.cursor !== undefined) throw new UserInputError('cursor is for waiting without a chat. In a chat, continue with after_id.');
    const { peer } = await this.resolve(input.chat);
    const chatId = peer.id;
    // Message ids of private chats are account-wide: only this chat's messages count, here as everywhere.
    const [newest] = input.afterId === undefined ? (await this.gateway.history(chatId, { limit: 1 })).filter((message) => message.chatId === chatId) : [];
    let after = input.afterId ?? newest?.id ?? 0;
    const found = await this.poll(input.timeoutMs, input.signal, async () => {
      // The hundred messages right above the cursor, as export_chat reads them: a busy chat is read on without a gap.
      const page = (await this.gateway.history(chatId, { limit: HISTORY_PAGE, offsetId: after + 1, addOffset: -HISTORY_PAGE }))
        .filter((message) => message.chatId === chatId && message.id > after)
        .sort((a, b) => a.id - b.id);
      // The account's own messages move the cursor on without being reported.
      after = page.at(-1)?.id ?? after;
      const incoming = page.filter((message) => !message.outgoing);
      return incoming.length > 0 ? { messages: incoming, more: page.length >= HISTORY_PAGE } : null;
    });
    return { kind: 'chat', chat: peer, messages: found?.messages ?? [], nextAfterId: after, more: found?.more ?? false, timedOut: found === null };
  }

  /**
   * Without a cursor, the first look only takes its bearings: Telegram's dates, not the local
   * clock, decide what counts as new, so a clock running fast or slow misses nothing.
   */
  private async waitForChats(start: WaitCursor | null, timeoutMs: number, signal: AbortSignal | undefined): Promise<WaitResult> {
    let mark = start;
    const found = await this.poll(timeoutMs, signal, async () => {
      const folderIds = await this.folderIds();
      const dialogs = await this.gateway.dialogs({ archived: 'exclude', pinned: 'include', limit: WAIT_DIALOGS });
      this.index.remember(dialogs);
      // Hidden chats neither show up nor move the cursor, so the cursor says nothing about them.
      const latest = dialogs.flatMap((dialog) =>
        dialog.lastMessage && this.policy.read(this.subject(dialog.peer), { known: true, folderIds }).ok
          ? [{ dialog, last: dialog.lastMessage, date: Math.floor(dialog.lastMessage.date.getTime() / 1000) }]
          : [],
      );
      const before = mark;
      const fresh = before
        ? latest.filter(
            ({ dialog, last, date }) =>
              !last.outgoing &&
              last.action === null &&
              (date > before.d || (date === before.d && !before.k.some(([chatId, id]) => chatId === dialog.peer.id && id === last.id))),
          )
        : [];
      // The newest date seen, with what is dated exactly then: the next look reports only what came after.
      const d = Math.max(before?.d ?? 0, ...latest.map(({ date }) => date));
      const k: [number, number][] = [];
      for (const { dialog, last, date } of latest) if (date === d) k.push([dialog.peer.id, last.id]);
      mark = { d, k };
      return fresh.length > 0 ? fresh.map(({ dialog }) => dialog) : null;
    });
    const next = Buffer.from(JSON.stringify(mark ?? { d: 0, k: [] })).toString('base64url');
    return { kind: 'list', chats: found ?? [], nextCursor: next, timedOut: found === null };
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
   * Runs one change under the rules every change follows: the `attempt` line first (no line, no
   * change), then one outcome line, whatever `act` throws. A refusal by Telegram is `failed`.
   * Anything that leaves open whether Telegram did it is `unconfirmed`, and the model is told to
   * look before trying again: a timeout, a dropped connection, and a failure of this server's own
   * code, which also goes to stderr. `progress` adds what was done before a later step failed.
   */
  private async audited<T>(
    entry: Omit<AuditRecord, 'event'>,
    act: () => Promise<T>,
    outcome: { ok?: (result: T) => Partial<AuditRecord>; progress?: () => Partial<AuditRecord> } = {},
  ): Promise<T> {
    this.options.audit.write({ ...entry, event: 'attempt' });
    let result: T;
    try {
      result = await act();
    } catch (error) {
      const progress = outcome.progress?.();
      if (error instanceof TelegramError && !error.outcomeUnknown) {
        this.record({ ...entry, ...progress, event: 'failed', error: error.message });
        throw error;
      }
      if (error instanceof TelegramError) {
        this.record({ ...entry, ...progress, event: 'unconfirmed', error: error.message });
        throw new TelegramError(error.kind, `${error.message} ${CHECK_FIRST}`, error.retryAfterSeconds);
      }
      // Not Telegram's answer but a bug here: what reached Telegram is unknown. Not a TelegramError, so no caller takes it for a refusal.
      const name = error instanceof Error ? error.name : 'error';
      this.options.log(`${entry.tool}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
      this.record({ ...entry, ...progress, event: 'unconfirmed', error: name });
      throw new Error(`Unexpected failure (${name}). ${CHECK_FIRST}`);
    }
    this.record({ ...entry, event: 'ok', ...outcome.ok?.(result) });
    return result;
  }

  /**
   * What goes out passes the same filter as what comes in: nothing invisible, nothing that
   * reorders the line, no stack of blank lines. The user approves the text they are shown, so
   * what they are shown has to be all of it.
   */
  private outgoingText(raw: string, field: 'text' | 'caption' = 'text'): string {
    const text = cleanOutgoing(raw);
    if (!text) throw new UserInputError(`${field} is empty.`);
    if (field === 'caption' && text.length > MAX_CAPTION_LENGTH) {
      throw new UserInputError(`caption is ${text.length} characters; Telegram allows ${MAX_CAPTION_LENGTH} under a file. Shorten it, or send the rest with send_message.`);
    }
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
    this.draftLimit.acquire();
    if (occupied) this.draftReplaceLimit.acquire();
    await this.audited(entry, () => this.gateway.saveDraft(peer.id, { text, replyTo: input.replyTo }));
    return { chat: peer, replaced: occupied };
  }

  /** Runs every check a send must pass, without sending. The tool asks the user to confirm in between. */
  async prepareSend(input: SendInput): Promise<PreparedSend> {
    this.require('send');
    const text = this.outgoingText(input.text);
    const schedule = this.sendTime(input.sendAt);
    const { peer, topicId, replyTo } = await this.recipient(input.chat, input.topicId, input.replyTo);
    // The limits are looked at here as well as when the message goes out, so the user is not asked to approve a send that would then be refused.
    this.options.duplicates.check(peer.id, text, input.allowDuplicate);
    this.options.limiter.check();
    return { peer, text, replyTo, topicId, silent: input.silent, allowDuplicate: input.allowDuplicate, schedule };
  }

  /** The checks on where something goes, the same for everything that is sent: the send rules, the topic, the message replied to. */
  private async recipient(
    chat: string | number,
    topic: number | undefined,
    replyToId: number | undefined,
  ): Promise<{ peer: RawPeer; topicId?: number; replyTo: RawMessage | null }> {
    const resolved = await this.resolve(chat);
    const verdict = this.policy.send(this.subject(resolved.peer), { known: resolved.known, folderIds: await this.folderIds() });
    if (!verdict.ok) throw new AccessDeniedError(verdict.reason);
    // A link can name a topic in a chat that has none (any more); it then stands for the chat.
    const topicId = topic ?? (resolved.peer.flags.includes('forum') ? resolved.topicId : undefined);
    if (topicId !== undefined) {
      // Outside a forum, or with the id of an ordinary message, Telegram would send a reply to that message instead.
      this.requireForum(resolved.peer);
      if (topicId !== GENERAL_TOPIC) await this.requireTopic(resolved.peer.id, topicId);
    }
    const replyTo = await this.replyTarget(resolved.peer.id, replyToId);
    // A message without a topic lands in General, which is how Telegram's own apps post there.
    return { peer: resolved.peer, topicId: topicId === GENERAL_TOPIC ? undefined : topicId, replyTo };
  }

  /** When a send goes out: at once, at the caller's send_at, or TELEGRAM_SEND_DELAY ahead. Checks the caller's time. */
  private sendTime(sendAt: Date | undefined): PreparedSend['schedule'] {
    const now = this.now();
    const delay = this.sendDelayMinutes * 60_000;
    if (sendAt === undefined) return delay > 0 ? { at: new Date(now + delay), delayed: true } : undefined;
    const ahead = sendAt.getTime() - now;
    if (ahead < SCHEDULE_MIN_MS) {
      throw new UserInputError(`send_at has to be at least a minute from now${ahead < 0 ? ', and this time has passed' : ''}. Leave it out to send without a set time.`);
    }
    if (ahead > SCHEDULE_MAX_MS) throw new UserInputError('send_at is more than 365 days ahead. Telegram schedules messages up to a year ahead.');
    if (ahead < delay) {
      throw new AccessDeniedError(
        `TELEGRAM_SEND_DELAY holds every message for ${this.sendDelayMinutes} minutes so the user can cancel it, so send_at has to be at least that far ahead.`,
      );
    }
    return { at: sendAt, delayed: false };
  }

  /**
   * The send time handed to Telegram once the user confirmed. A delay is counted from now, so
   * time spent on the prompt does not shorten the user's window to cancel. A set time needs no
   * second look: the confirmation round runs `prepareSend` again, and its one-minute rule with it.
   */
  private commitTime(schedule: PreparedSend['schedule']): Date | undefined {
    if (!schedule) return undefined;
    return schedule.delayed ? new Date(this.now() + this.sendDelayMinutes * 60_000) : schedule.at;
  }

  /** Records that a send the user was asked to confirm got no yes. */
  declineSend(prepared: PreparedSend, event: Unapproved): void {
    // Either way it uses up a send like a send does, or a model could keep asking until the user gives in.
    this.options.limiter.count();
    this.record({ tool: 'send_message', event, chat_id: prepared.peer.id, ...textDigest(prepared.text) });
  }

  async commitSend(prepared: PreparedSend, confirmedBy: 'user' | 'not_required'): Promise<RawMessage> {
    this.require('send');
    const { peer, text } = prepared;
    const at = this.commitTime(prepared.schedule);
    const entry = {
      tool: 'send_message',
      chat_id: peer.id,
      reply_to: prepared.replyTo?.id,
      topic_id: prepared.topicId,
      confirmed_by: confirmedBy,
      send_at: at?.toISOString(),
      ...textDigest(text),
    };
    const delivery = { chatId: peer.id, fingerprint: text, allowDuplicate: prepared.allowDuplicate, messages: 1, entry, at };
    const options = { replyTo: prepared.replyTo?.id, topicId: prepared.topicId, silent: prepared.silent, schedule: at };
    return this.deliver(delivery, () => this.gateway.sendText(peer.id, text, options), (sent) => [sent]);
  }

  /**
   * Hands something that passed its checks to Telegram under the rules every send follows: the
   * duplicate guard and the limits once more, the `attempt` line before it (no line, no send), and
   * an outcome reported as unknown when nothing says whether it went out.
   */
  private async deliver<T>(delivery: Delivery, send: () => Promise<T>, messagesOf: (result: T) => RawMessage[]): Promise<T> {
    const { chatId, entry, at } = delivery;
    const ticket = this.options.duplicates.begin(chatId, delivery.fingerprint, delivery.allowDuplicate);
    try {
      this.options.limiter.acquire(delivery.messages);
      this.options.audit.write({ ...entry, event: 'attempt' });
    } catch (error) {
      ticket.rejected();
      throw error;
    }

    try {
      const result = await send();
      const sent = messagesOf(result);
      ticket.sent(sent[0]?.id ?? 0);
      this.rememberOwn(chatId, sent);
      const [only] = sent;
      this.record({ ...entry, event: 'ok', ...(sent.length === 1 && only ? { message_id: only.id } : { sent_ids: sent.map((message) => message.id) }) });
      return result;
    } catch (error) {
      // A failure of this server's own code: the details go to stderr, the model gets its name and the check below.
      if (!(error instanceof TelegramError)) this.options.log(`${entry.tool}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
      const failure =
        error instanceof TelegramError ? error : new TelegramError('unexpected', `Unexpected failure while sending: ${error instanceof Error ? error.name : 'error'}.`);
      if (!failure.outcomeUnknown) {
        ticket.rejected();
        this.record({ ...entry, event: 'failed', error: failure.message });
        throw failure;
      }
      ticket.unknown();
      this.record({ ...entry, event: 'unconfirmed', error: failure.message });
      const check = at
        ? 'The message may or may not have been scheduled: look with list_scheduled before trying again.'
        : 'The message may or may not have been delivered: read the chat with get_messages before sending it again.';
      throw new TelegramError(failure.kind, `${failure.message} ${check}`);
    }
  }

  /** Runs every check sending a file must pass and reads the file, without sending. The tool asks the user to confirm in between. */
  async prepareFile(input: FileInput): Promise<PreparedFile> {
    this.require('upload');
    const caption = input.caption === undefined ? null : this.outgoingText(input.caption, 'caption');
    const schedule = this.sendTime(undefined);
    const { peer, topicId, replyTo } = await this.recipient(input.chat, input.topicId, input.replyTo);
    // The limit is looked at before the file is read: a send it would refuse costs no reading.
    this.options.limiter.check();
    // Read here, so the user approves these very bytes: the confirmation key carries their digest.
    const { uploadDir, profileHome, downloadDir } = this.options;
    const file = await readUpload({ uploadDir, profileHome, downloadDir }, input.file, this.options.maxUploadBytes);
    // The same file with the same caption to the same chat is a repeat, like the same text is.
    const fingerprint = `file:${file.sha256}:${caption ?? ''}`;
    this.options.duplicates.check(peer.id, fingerprint, input.allowDuplicate);
    return { peer, file, caption, replyTo, topicId, allowDuplicate: input.allowDuplicate, fingerprint, schedule };
  }

  /** The audit fields of a file: its name, size and digest, and the caption by length and digest only. */
  private fileEntry(prepared: PreparedFile): Omit<AuditRecord, 'event' | 'tool'> {
    const { file, caption } = prepared;
    return { chat_id: prepared.peer.id, file: file.name, bytes: file.data.byteLength, file_sha256: file.sha256.slice(0, 16), ...(caption ? textDigest(caption) : {}) };
  }

  /** Records that a file the user was asked to confirm got no yes. Counts against the limits like a send. */
  declineFile(prepared: PreparedFile, event: Unapproved): void {
    this.options.limiter.count();
    this.record({ tool: 'send_file', event, ...this.fileEntry(prepared) });
  }

  async commitFile(prepared: PreparedFile, confirmedBy: 'user' | 'not_required'): Promise<RawMessage> {
    this.require('upload');
    const { peer, file, caption } = prepared;
    const at = this.commitTime(prepared.schedule);
    const entry = {
      tool: 'send_file',
      ...this.fileEntry(prepared),
      reply_to: prepared.replyTo?.id,
      topic_id: prepared.topicId,
      confirmed_by: confirmedBy,
      send_at: at?.toISOString(),
    };
    const delivery = { chatId: peer.id, fingerprint: prepared.fingerprint, allowDuplicate: prepared.allowDuplicate, messages: 1, entry, at };
    const options = { replyTo: prepared.replyTo?.id, topicId: prepared.topicId, schedule: at };
    return this.deliver(delivery, () => this.gateway.sendFile(peer.id, { name: file.name, data: file.data, caption }, options), (sent) => [sent]);
  }

  /**
   * Runs every check a forward must pass, without forwarding. The messages are read from a chat
   * this server may read, each one checked to be there; they go where send_message could write.
   */
  async prepareForward(input: ForwardInput): Promise<PreparedForward> {
    this.require('forward');
    const ids = input.messageIds;
    if (ids.length === 0 || ids.length > MAX_FORWARD) throw new UserInputError(`Forward 1 to ${MAX_FORWARD} messages at a time.`);
    if (new Set(ids).size !== ids.length) throw new UserInputError('message_ids names a message twice.');
    const schedule = this.sendTime(undefined);
    const { peer: from } = await this.resolve(input.fromChat);
    const found = await this.gateway.messages(from.id, ids);
    const messages = ids.map((id, index) => {
      const message = found[index];
      // Ids of private chats are account-wide: a message of another chat is not one of these.
      if (!message || message.chatId !== from.id) throw new UserInputError(`Message ${id} does not exist in the chat to forward from.`);
      if (message.media?.selfDestructing) throw new AccessDeniedError(`Message ${id} is view-once media, which this server never forwards.`);
      if (message.action) throw new UserInputError(`Message ${id} is a service message (a join, a pin and the like), which Telegram does not forward.`);
      return message;
    });
    const { peer, topicId } = await this.recipient(input.toChat, input.topicId, undefined);
    // The same messages into the same chat are a repeat.
    const fingerprint = `forward:${from.id}:${ids.join(',')}`;
    this.options.duplicates.check(peer.id, fingerprint, input.allowDuplicate);
    this.options.limiter.check(messages.length);
    return { from, messages, peer, topicId, allowDuplicate: input.allowDuplicate, fingerprint, schedule };
  }

  /** Records that a forward got no yes. Every message in it counts against the limits. */
  declineForward(prepared: PreparedForward, event: Unapproved): void {
    this.options.limiter.count(prepared.messages.length);
    const ids = prepared.messages.map((message) => message.id);
    this.record({ tool: 'forward_messages', event, chat_id: prepared.peer.id, from_chat_id: prepared.from.id, message_ids: ids });
  }

  async commitForward(prepared: PreparedForward, confirmedBy: 'user' | 'not_required'): Promise<RawMessage[]> {
    this.require('forward');
    const { from, peer } = prepared;
    const ids = prepared.messages.map((message) => message.id);
    const at = this.commitTime(prepared.schedule);
    const entry = {
      tool: 'forward_messages',
      chat_id: peer.id,
      from_chat_id: from.id,
      message_ids: ids,
      topic_id: prepared.topicId,
      confirmed_by: confirmedBy,
      send_at: at?.toISOString(),
    };
    const delivery = { chatId: peer.id, fingerprint: prepared.fingerprint, allowDuplicate: prepared.allowDuplicate, messages: ids.length, entry, at };
    const forward = async () => {
      const copies = await this.gateway.forward(from.id, ids, peer.id, { topicId: prepared.topicId, schedule: at });
      if (copies.length !== ids.length) {
        // Telegram answers with the new messages. Fewer than asked for, and nothing says what became of the rest;
        // the ones it did name are this server's, and undo_send may take them back.
        this.rememberOwn(peer.id, copies);
        throw new TelegramError('uncertain', 'Telegram did not confirm every forwarded message.');
      }
      return copies;
    };
    return this.deliver(delivery, forward, (sent) => sent);
  }

  /** Remembers messages this process put into a chat, for undo_send or, when they wait, for cancel_scheduled. */
  private rememberOwn(chatId: number, messages: readonly RawMessage[]): void {
    // Telegram says whether it waits: a time already past by its clock is delivered at once, under an ordinary id.
    for (const message of messages) {
      if (message.scheduled) this.rememberScheduled(chatId, message.id, message.date.getTime());
      else this.rememberSent(chatId, message.id);
    }
  }

  // --- taking a send back -------------------------------------------------------------------------

  /**
   * Remembers a message this process just put into a chat, so that undo_send may delete it for a
   * while. Reached through `rememberOwn` for every message that went out at once, also those a
   * forward returned before it failed; a scheduled one is remembered for cancel_scheduled instead.
   */
  private rememberSent(chatId: number, messageId: number): void {
    const now = this.now();
    this.forgetOldSends(now);
    if (this.sentByMe.length >= UNDO_MEMORY) this.sentByMe.shift();
    this.sentByMe.push({ chatId, messageId, at: now });
  }

  private forgetOldSends(now: number): void {
    while (this.sentByMe.length > 0 && now - (this.sentByMe[0]?.at ?? now) >= UNDO_WINDOW_MS) this.sentByMe.shift();
  }

  private rememberScheduled(chatId: number, scheduledId: number, at: number): void {
    this.forgetPassedSchedules(this.now());
    if (this.scheduledByMe.size >= SCHEDULED_MEMORY) {
      const [oldest] = this.scheduledByMe.keys();
      if (oldest !== undefined) this.scheduledByMe.delete(oldest);
    }
    this.scheduledByMe.set(`${chatId}:${scheduledId}`, at);
  }

  /** A scheduled message whose time has passed was delivered, and Telegram may give its id to the next one scheduled. */
  private forgetPassedSchedules(now: number): void {
    for (const [key, at] of this.scheduledByMe) if (at <= now) this.scheduledByMe.delete(key);
  }

  /** The messages waiting in a chat's Scheduled Messages, soonest first. Read like any history: through `resolve`. */
  async listScheduled(input: { chat: string | number }): Promise<{ chat: RawPeer; messages: RawMessage[] }> {
    const { peer } = await this.resolve(input.chat);
    const messages = (await this.gateway.scheduled(peer.id))
      .filter((message) => message.chatId === peer.id)
      .sort((a, b) => a.date.getTime() - b.date.getTime() || a.id - b.id);
    return { chat: peer, messages };
  }

  /** Finds a message this process scheduled, still waiting, without removing it. The tool asks the user to confirm in between. */
  async prepareCancel(input: { chat: string | number; scheduledId: number }): Promise<TakeBack> {
    this.requireSending();
    const { peer } = await this.resolve(input.chat);
    const id = input.scheduledId;
    const key = `${peer.id}:${id}`;
    this.forgetPassedSchedules(this.now());
    const at = this.scheduledByMe.get(key);
    const notMine = new AccessDeniedError(
      `Scheduled message ${id} of this chat was not scheduled by this server since it started, so it cannot cancel it. ` +
        "The user can cancel it in Telegram, in the chat's Scheduled Messages.",
    );
    if (at === undefined) throw notMine;
    const message = (await this.gateway.scheduled(peer.id)).find((candidate) => candidate.chatId === peer.id && candidate.id === id);
    if (!message) {
      this.scheduledByMe.delete(key);
      throw new UserInputError(
        `Scheduled message ${id} is no longer waiting in this chat: Telegram has delivered it already, or the user removed it. Read the chat with get_messages.`,
      );
    }
    // Telegram gives a delivered message's scheduled id to the next one scheduled, which may be the user's. Only the message this server scheduled, at its time, is ours.
    // In Saved Messages everything is the account's, and Telegram does not mark a forward there as outgoing: the remembered id and time decide.
    if (!(peer.isSelf || message.outgoing) || message.date.getTime() !== at) {
      this.scheduledByMe.delete(key);
      throw notMine;
    }
    return { peer, message };
  }

  /**
   * Records that a cancel the user was asked to confirm got no yes. A "no" also forgets the
   * message: one refusal is final, or a planted instruction could keep asking until the user
   * gives in. A prompt the client gave up on settles nothing, so the user can still be asked.
   */
  declineCancel(prepared: TakeBack, event: Unapproved): void {
    if (event === 'declined') this.scheduledByMe.delete(`${prepared.peer.id}:${prepared.message.id}`);
    this.record({ tool: 'cancel_scheduled', event, chat_id: prepared.peer.id, message_id: prepared.message.id });
  }

  async commitCancel(prepared: TakeBack, confirmedBy: 'user' | 'not_required'): Promise<void> {
    this.requireSending();
    const { peer, message } = prepared;
    const entry = { tool: 'cancel_scheduled', chat_id: peer.id, message_id: message.id, send_at: message.date.toISOString(), confirmed_by: confirmedBy };
    await this.audited(entry, async () => {
      await this.gateway.deleteScheduled(peer.id, [message.id]);
      this.scheduledByMe.delete(`${peer.id}:${message.id}`);
    });
  }

  /**
   * Finds a message this process sent within the last ten minutes, without deleting it. It is
   * never a general delete: an id the server did not get back from its own send is refused.
   */
  async prepareUndo(input: { chat: string | number; messageId: number }): Promise<TakeBack> {
    this.requireSending();
    const { peer } = await this.resolve(input.chat);
    const id = input.messageId;
    this.forgetOldSends(this.now());
    if (!this.sentByMe.some((sent) => sent.chatId === peer.id && sent.messageId === id)) {
      throw new AccessDeniedError(
        `undo_send only deletes a message this server sent itself in the last 10 minutes, and message ${id} of this chat is not one. ` +
          'This server deletes nothing else; the user can delete it in Telegram.',
      );
    }
    // Still there, and in this chat: outside channels Telegram reads the id account-wide when deleting.
    const message = await this.messageIn(peer.id, id);
    // The account's own, whatever the id list says: an id filed by mistake must not name someone else's message.
    // In Saved Messages everything is the account's, and a forward there is not marked outgoing: the remembered id decides.
    if (!(peer.isSelf || message.outgoing)) {
      throw new AccessDeniedError(`Message ${id} of this chat was not sent by this account, so undo_send will not delete it.`);
    }
    return { peer, message };
  }

  /** Records that an undo the user was asked to confirm got no yes. A "no" also forgets the message, as in `declineCancel`. */
  declineUndo(prepared: TakeBack, event: Unapproved): void {
    if (event === 'declined') this.forgetSent(prepared.peer.id, prepared.message.id);
    this.record({ tool: 'undo_send', event, chat_id: prepared.peer.id, message_id: prepared.message.id });
  }

  private forgetSent(chatId: number, messageId: number): void {
    const index = this.sentByMe.findIndex((sent) => sent.chatId === chatId && sent.messageId === messageId);
    if (index >= 0) this.sentByMe.splice(index, 1);
  }

  /** Deletes the message for everyone in the chat. */
  async commitUndo(prepared: TakeBack, confirmedBy: 'user' | 'not_required'): Promise<void> {
    this.requireSending();
    const { peer, message } = prepared;
    const entry = { tool: 'undo_send', chat_id: peer.id, message_id: message.id, confirmed_by: confirmedBy };
    await this.audited(entry, async () => {
      await this.gateway.deleteMessages(peer.id, [message.id]);
      this.forgetSent(peer.id, message.id);
    });
  }

  async markRead(input: { chat: string | number; upToId?: number; clearMentions: boolean }): Promise<{ chat: RawPeer }> {
    this.require('mark_read');
    const { peer, known } = await this.resolve(input.chat);
    if (!known) throw new AccessDeniedError("Only the account's existing conversations can be marked as read.");
    if (peer.flags.includes('forum')) {
      throw new UserInputError('A forum group keeps its read state per topic, and this server cannot change that. Open the topic in Telegram.');
    }
    const entry = { tool: 'mark_read', chat_id: peer.id, message_id: input.upToId };
    this.markReadLimit.acquire();
    await this.audited(entry, () => this.gateway.markRead(peer.id, { maxId: input.upToId, clearMentions: input.clearMentions }));
    return { chat: peer };
  }

  /**
   * Archives, mutes or marks chats as unread: changes only the account sees, each one undone by
   * its opposite. Every chat is handled on its own, so one that fails does not stop the others.
   */
  async organize(input: OrganizeInput): Promise<OrganizeResult> {
    this.require('organize');
    const { archive, mute, markUnread } = input;
    if (archive === undefined && mute === undefined && markUnread === undefined) {
      throw new UserInputError('Nothing to change: give archive, mute or mark_unread.');
    }
    if (input.chats.length === 0 || input.chats.length > ORGANIZE_MAX_CHATS) throw new UserInputError(`Give between 1 and ${ORGANIZE_MAX_CHATS} chats.`);
    if (typeof mute === 'number' && !(Number.isInteger(mute) && mute >= 1 && mute <= MUTE_MAX_HOURS)) {
      throw new UserInputError(`mute takes "forever", "off" or a whole number of hours from 1 to ${MUTE_MAX_HOURS}.`);
    }

    const until = typeof mute === 'number' ? Math.floor(this.now() / 1000) + mute * 3600 : mute === 'forever' ? MUTE_FOREVER : 0;
    const steps: { change: string; done: OrganizeChange; run: (chatId: number) => Promise<void> }[] = [];
    if (archive !== undefined) {
      steps.push({ change: archive ? 'archive' : 'unarchive', done: archive ? 'archived' : 'unarchived', run: (id) => this.gateway.setArchived(id, archive) });
    }
    if (mute !== undefined) {
      steps.push({ change: `mute:${mute}`, done: mute === 'off' ? 'unmuted' : 'muted', run: (id) => this.gateway.setMuteUntil(id, until) });
    }
    if (markUnread !== undefined) {
      const done = markUnread ? 'marked_unread' : 'unread_mark_cleared';
      steps.push({ change: markUnread ? 'mark_unread' : 'clear_unread_mark', done, run: (id) => this.gateway.setMarkedUnread(id, markUnread) });
    }
    const change = steps.map((step) => step.change).join(',');

    const chats: OrganizeOutcome[] = [];
    let halted = false;
    for (const ref of input.chats) {
      const outcome: OrganizeOutcome = { ref, peer: null, done: [], error: null };
      chats.push(outcome);
      if (halted) {
        outcome.error = 'Not attempted: an earlier chat of this call stopped it (see its error).';
        continue;
      }
      try {
        const { peer, known } = await this.resolve(ref);
        outcome.peer = peer;
        // The same rule as drafts and read receipts: only a conversation the account already has.
        if (!known) throw new AccessDeniedError("Only the account's existing conversations can be organized.");
        const entry = { tool: 'organize_chats', chat_id: peer.id, change };
        this.organizeLimit.acquire();
        await this.audited(
          entry,
          async () => {
            for (const step of steps) {
              await step.run(peer.id);
              outcome.done.push(step.done);
            }
          },
          // When a later step fails, the line says which ones were carried out before it.
          { progress: () => (outcome.done.length > 0 ? { done: outcome.done.join(',') } : {}) },
        );
      } catch (error) {
        // A chat Telegram or the rules refused, or one that is not there, is that chat's result. Anything else is a bug and stops the call.
        const expected = error instanceof TelegramError || error instanceof AccessDeniedError || error instanceof UserInputError || error instanceof LimitError;
        if (!expected) throw error;
        outcome.error = error.message;
        // After a rate limit, a lost session, a dead connection or the budget, every next chat would fail the same way,
        // and with the connection down each would first wait out the whole deadline.
        const telegramStop = error instanceof TelegramError && (error.outcomeUnknown || error.kind === 'flood_wait' || error.kind === 'not_logged_in');
        if (telegramStop || error instanceof LimitError) halted = true;
      }
    }
    return { chats, mutedUntil: typeof mute === 'number' ? new Date(until * 1000) : null };
  }

  /**
   * Telegram's own transcript of a voice message or round video. The server takes no live
   * updates, so while Telegram is still at it the transcript is asked for again after a pause,
   * for about half a minute; after that, or when the client cancels, the caller gets what there
   * is and is told to ask again.
   */
  async transcribe(
    input: { chat: string | number; messageId: number },
    signal?: AbortSignal,
  ): Promise<{ chat: RawPeer; kind: MediaKind; transcript: RawTranscript; stoppedBy: TelegramError | null }> {
    this.require('transcribe');
    const { peer } = await this.resolve(input.chat);
    const { media } = await this.messageIn(peer.id, input.messageId);
    if (media?.selfDestructing) throw new AccessDeniedError(VIEW_ONCE);
    if (media?.kind !== 'voice' && media?.kind !== 'round_video') throw new UserInputError('Only a voice message or a round video can be transcribed.');
    const { kind } = media;

    const entry = { tool: 'transcribe_media', chat_id: peer.id, message_id: input.messageId };
    // Asking again about the same message (still pending, or done) is the same transcription: it counts once.
    this.transcribeLimit.acquire(`${peer.id}:${input.messageId}`);
    const transcribed = async () => {
      // The first answer decides the call: a refusal there is the call's error.
      const state: { transcript: RawTranscript; stoppedBy: TelegramError | null; looked: boolean } = {
        transcript: await this.gateway.transcribe(peer.id, input.messageId),
        stoppedBy: null,
        looked: false,
      };
      await this.poll(TRANSCRIBE_BUDGET_MS, signal, async () => {
        // The answer just read is the first look; every later one is asked for after a pause.
        if (state.looked) {
          try {
            state.transcript = await this.gateway.transcribe(peer.id, input.messageId);
          } catch (error) {
            // Telegram has started on it already: what came so far is worth more than an error, and asking later picks it up.
            if (!(error instanceof TelegramError)) throw error;
            state.stoppedBy = error;
            return state.transcript;
          }
        }
        state.looked = true;
        return state.transcript.pending ? null : state.transcript;
      });
      return { chat: peer, kind, transcript: state.transcript, stoppedBy: state.stoppedBy };
    };
    return this.audited(entry, transcribed, {
      ok: ({ transcript, stoppedBy }) => ({ pending: transcript.pending || undefined, error: stoppedBy?.message }),
    });
  }

  /**
   * Sets the account's reaction on a message to one standard emoji, or removes it (`emoji: null`).
   * The other side sees it, so it goes only where a message could go.
   */
  async react(input: { chat: string | number; messageId: number; emoji: string | null }): Promise<{ chat: RawPeer; emoji: string | null; unchanged: boolean }> {
    this.require('react');
    const typed = input.emoji === null ? null : input.emoji.trim();
    // Custom emoji are ids and paid reactions a word: neither is made of emoji characters, so neither gets through.
    if (typed !== null && !(typed.length <= 16 && EMOJI_PARTS.test(typed) && [...graphemes.segment(typed)].length === 1)) {
      throw new UserInputError('emoji takes one standard emoji, such as 👍 or ❤️. Custom and paid reactions are not supported.');
    }
    // Telegram lists its reactions without the variation selector that "❤️" carries as typed.
    const emoji = typed === null ? null : typed.replace(/\uFE0F/g, '');
    const { peer, known } = await this.resolve(input.chat);
    const verdict = this.policy.send(this.subject(peer), { known, folderIds: await this.folderIds() });
    if (!verdict.ok) throw new AccessDeniedError(verdict.reason);
    if (!known) throw new AccessDeniedError("Reactions can only be set in the account's existing conversations.");
    await this.messageIn(peer.id, input.messageId);

    const entry = { tool: 'send_reaction', chat_id: peer.id, message_id: input.messageId, change: `reaction:${emoji ?? 'none'}` };
    this.reactionLimit.acquire();
    this.reactionDayLimit.acquire();
    const unchanged = await this.audited(entry, async () => {
      try {
        await this.gateway.setReaction(peer.id, input.messageId, emoji);
        return false;
      } catch (error) {
        // The reaction asked for is there already: what the call wanted is true.
        if (error instanceof TelegramError && error.kind === 'not_modified') return true;
        throw error;
      }
    });
    return { chat: peer, emoji, unchanged };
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

  /** Removes what unfinished downloads and exports have written so far. Called when the server shuts down. */
  discardPartialDownloads(): void {
    for (const file of [...this.partial]) this.discard(file);
  }

  /** Shutdown closes and removes unfinished files. Anything that arrives after that has nowhere to go. */
  private stillOpen(file: OpenedDownload): void {
    if (!this.partial.has(file)) throw new Error('Stopped because the server is shutting down.');
  }

  /** Saves the file of a message into the download folder. Stops and removes the file when `signal` fires. */
  async download(input: { chat: string | number; messageId: number }, signal?: AbortSignal): Promise<DownloadResult> {
    this.require('download');
    // One transfer at a time: parallel ones would multiply the disk and the bulk traffic a looping model can cause.
    if (this.transferring) throw new LimitError(ONE_TRANSFER);
    this.transferring = true;
    try {
      const { peer } = await this.resolve(input.chat);
      const { media } = await this.messageIn(peer.id, input.messageId);
      if (media?.selfDestructing) throw new AccessDeniedError(VIEW_ONCE);
      if (!media?.downloadable) throw new UserInputError('This message has no file to download.');
      const limit = this.options.maxDownloadBytes;
      const tooLarge = (bytes: number) => new LimitError(`The file is ${formatSize(bytes)}, above the ${formatSize(limit)} limit (TELEGRAM_MAX_DOWNLOAD_MB).`);
      if (typeof media.size === 'number' && media.size > limit) throw tooLarge(media.size);

      const entry = { tool: 'download_media', chat_id: peer.id, message_id: input.messageId };
      this.downloadLimit.acquire();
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
      // A failure of this side (the limit, the disk, a cancel) is kept apart from whatever the gateway makes of it.
      const local: { failure: unknown } = { failure: null };
      let written = 0;
      try {
        this.options.audit.write({ ...entry, event: 'attempt' });
        await this.gateway.download(peer.id, input.messageId, (chunk) => {
          try {
            // Throwing here is how a transfer is stopped: the gateway ends it and the file is removed below.
            if (signal?.aborted) throw new Error(CANCELLED);
            this.stillOpen(file);
            // Telegram does not always declare a size, and a declared size is a claim: the limit is enforced on what arrives.
            if (written + chunk.byteLength > limit) throw tooLarge(written + chunk.byteLength);
            writeSync(file.fd, chunk);
            written += chunk.byteLength;
          } catch (error) {
            local.failure = this.diskError(error);
            throw local.failure;
          }
        });
        this.stillOpen(file);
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
    } finally {
      this.transferring = false;
    }
  }

  /**
   * Writes the messages of a chat to a file, oldest first, one line per message. One call reads
   * for a limited time and says where it stopped, so a long history is exported in parts.
   * `render` turns a message into its line: the tool's own view, sanitized like any tool result.
   * When `signal` fires the export stops and its file is removed.
   */
  async exportChat(input: ExportInput, render: (message: RawMessage) => string, signal?: AbortSignal): Promise<ExportResult> {
    this.require('export');
    if (input.afterId !== undefined && input.since !== undefined) throw new UserInputError('Give after_id or since as the place to start, not both.');
    if (this.transferring) throw new LimitError(ONE_TRANSFER);
    this.transferring = true;
    try {
      const { peer } = await this.resolve(input.chat);
      const chatId = peer.id;
      const { since, until } = input;
      const entry = { tool: 'export_chat', chat_id: chatId };
      this.exportLimit.acquire();
      let file: OpenedDownload;
      try {
        const stamp = new Date(this.now()).toISOString().replace(/\D/g, '').slice(0, 14);
        file = openDownload(this.options.downloadDir, `telegram_${Math.abs(chatId)}`, `export_${stamp}.jsonl`, 'export.jsonl');
      } catch (error) {
        throw this.diskError(error);
      }
      this.partial.add(file);

      const stopAt = this.now() + EXPORT_BUDGET_MS;
      let after = input.afterId ?? 0;
      let bytes = 0;
      let count = 0;
      let first: RawMessage | null = null;
      let last: RawMessage | null = null;
      let stopped: ExportStop | null = null;
      let failure: TelegramError | null = null;
      try {
        this.options.audit.write({ ...entry, event: 'attempt' });
        // Asked for after the attempt is on record: the request alone can put a notice on the user's devices.
        const session = await this.gateway.openExport();
        reading: for (let page = 0; ; page++) {
          if (signal?.aborted) throw new Error(CANCELLED);
          // Telegram counts back from an offset. A negative shift turns that round: the hundred messages just above it.
          // No min_id goes along: Telegram can answer such a window with nothing. What is not wanted is dropped below.
          // The date is a second early, whether Telegram reads it as "before" or as "up to".
          const query: HistoryQuery =
            page === 0 && since && input.afterId === undefined
              ? { limit: HISTORY_PAGE, offsetDate: Math.floor(since.getTime() / 1000) - 1, addOffset: -HISTORY_PAGE }
              : { limit: HISTORY_PAGE, offsetId: after + 1, addOffset: -HISTORY_PAGE };
          let found: RawMessage[];
          try {
            found = await session.history(chatId, query);
          } catch (error) {
            // What was read so far is worth keeping: the caller is told where to go on.
            if (!(error instanceof TelegramError) || count === 0) throw error;
            stopped = 'telegram';
            failure = error;
            break;
          }
          const candidates = found.filter((message) => message.chatId === chatId && (!since || message.date >= since)).sort((a, b) => a.id - b.id);
          const before = count;
          for (const message of candidates) {
            // Telegram's window can reach below the place the export is at. A message goes in once.
            if (message.id <= after) continue;
            if (until && message.date > until) break reading;
            const line = `${render(message)}\n`;
            const size = Buffer.byteLength(line);
            if (bytes + size > this.options.maxDownloadBytes) {
              stopped = 'file_size';
              break reading;
            }
            this.stillOpen(file);
            writeSync(file.fd, line);
            bytes += size;
            count++;
            after = message.id;
            first ??= message;
            last = message;
            if (count >= input.maxMessages) {
              stopped = 'max_messages';
              break reading;
            }
          }
          // A page with nothing new is the end of the chat.
          if (count === before) break;
          if (this.now() >= stopAt) {
            stopped = 'time';
            break;
          }
          // A cancel ends the pause at once; the next page then stops the export.
          if (!session.takeout) {
            await this.pause(EXPORT_PACE_MS, signal).catch((error: unknown) => {
              if (!signal?.aborted) throw error;
            });
          }
        }
        this.stillOpen(file);
        const result = { chat: peer, bytes, messages: count, first, last, stopped, failure, takeout: session.takeout, takeoutWaitSeconds: session.waitSeconds };
        if (count === 0) {
          // Nothing in the range: no empty file is left behind.
          this.discard(file);
          this.record({ ...entry, event: 'ok', messages: 0 });
          return { ...result, path: null };
        }
        closeSync(file.fd);
        this.partial.delete(file);
        this.record({ ...entry, event: 'ok', file: file.path, bytes, messages: count });
        return { ...result, path: file.path };
      } catch (error) {
        const failed = this.diskError(error);
        this.discard(file);
        this.record({ ...entry, event: 'failed', error: failed instanceof Error ? failed.message : String(failed) });
        throw failed;
      }
    } finally {
      this.transferring = false;
    }
  }
}
