import { dirname } from 'node:path';
import {
  type Chat,
  type ChatType,
  type Dialog,
  type FileLocation,
  type ForumTopic,
  Long,
  Message,
  type MessageMedia,
  MtArgumentError,
  MtPeerNotFoundError,
  MtTimeoutError,
  type Peer,
  PeersIndex,
  SearchFilters,
  type TelegramClient,
  Thumbnail,
  tl,
} from '@mtcute/node';
import { getMarkedPeerId } from '@mtcute/node/utils.js';
import { COMMAND, LOGIN_HELP, NOT_LOGGED_IN, TelegramError, type TelegramErrorKind, VIEW_ONCE } from '../errors.js';
import { assertPrivate, pathExists } from '../safety/files.js';
import { sniffImage } from '../safety/images.js';
import { Untrusted, cleanLine } from '../safety/untrusted.js';
import { type ClientSettings, createClient } from './client.js';
import type {
  DialogQuery,
  GlobalCursor,
  GlobalSearchQuery,
  HistoryQuery,
  MediaFilter,
  Page,
  SearchQuery,
  SendOptions,
  TelegramGateway,
} from './gateway.js';
import type { PeerFlag, PeerKind, RawChatInfo, RawDialog, RawFolder, RawImage, RawMedia, RawMessage, RawPeer, RawTopic } from './types.js';

export interface GatewaySettings extends ClientSettings {
  /** Account id recorded at login; a session that belongs to another account is refused. */
  expectedUserId: number | null;
  /** Milliseconds a single Telegram request may take. */
  callTimeoutMs: number;
  /** Receives the details of failures that are reported to the model only in general terms. */
  log: (message: string) => void;
}

/**
 * An operation (one gateway method, which can be several requests) may take this many request
 * timeouts. A transfer or a long scan may take longer, as long as something keeps arriving.
 * mtcute retries Telegram's internal errors for as long as it takes, so without a limit of its
 * own a tool call could hang for good.
 */
const DEADLINE_FACTOR = 4;
const NO_ANSWER = 'Telegram did not answer in time.';
const SESSION_GONE = `Telegram no longer accepts the saved session (it was revoked or the account was signed out). ${LOGIN_HELP}`;

type Translation = readonly [kind: TelegramErrorKind, message: string];

/** Telegram error codes worth explaining. Anything else is reported by its code. */
const RPC_ERRORS: Record<string, Translation> = {
  AUTH_KEY_UNREGISTERED: ['not_logged_in', SESSION_GONE],
  AUTH_KEY_INVALID: ['not_logged_in', SESSION_GONE],
  AUTH_KEY_PERM_EMPTY: ['not_logged_in', SESSION_GONE],
  SESSION_REVOKED: ['not_logged_in', SESSION_GONE],
  SESSION_EXPIRED: ['not_logged_in', SESSION_GONE],
  USER_DEACTIVATED: ['not_logged_in', 'This Telegram account is deactivated.'],
  USER_DEACTIVATED_BAN: ['not_logged_in', 'This Telegram account is banned.'],
  PEER_ID_INVALID: ['not_found', 'Telegram does not recognise this chat.'],
  CHANNEL_INVALID: ['not_found', 'Telegram does not recognise this channel or group.'],
  CHAT_ID_INVALID: ['not_found', 'Telegram does not recognise this group.'],
  USER_ID_INVALID: ['not_found', 'Telegram does not recognise this user.'],
  USERNAME_NOT_OCCUPIED: ['not_found', 'Nobody uses this username.'],
  USERNAME_INVALID: ['not_found', 'This is not a valid username.'],
  MSG_ID_INVALID: ['not_found', 'There is no such message in this chat.'],
  MESSAGE_ID_INVALID: ['not_found', 'There is no such message in this chat.'],
  TOPIC_ID_INVALID: ['not_found', 'There is no such topic in this chat.'],
  CHANNEL_PRIVATE: ['forbidden', 'The account has no access to this channel or group (private, or it was removed from it).'],
  CHAT_FORBIDDEN: ['forbidden', 'The account has no access to this chat.'],
  CHAT_WRITE_FORBIDDEN: ['forbidden', 'The account is not allowed to write in this chat.'],
  CHAT_SEND_PLAIN_FORBIDDEN: ['forbidden', 'Text messages are not allowed in this chat.'],
  CHAT_ADMIN_REQUIRED: ['forbidden', 'This needs admin rights in the chat.'],
  CHAT_RESTRICTED: ['forbidden', 'This chat is restricted.'],
  USER_BANNED_IN_CHANNEL: ['forbidden', 'The account is banned from writing in groups and channels.'],
  USER_IS_BLOCKED: ['forbidden', 'This user has blocked the account.'],
  YOU_BLOCKED_USER: ['forbidden', 'The account has blocked this user.'],
  USER_PRIVACY_RESTRICTED: ['forbidden', "This user's privacy settings do not allow it."],
  PRIVACY_PREMIUM_REQUIRED: ['forbidden', 'This user only accepts messages from Premium accounts or contacts.'],
  ALLOW_PAYMENT_REQUIRED: ['forbidden', 'This chat charges for messages; this server never pays.'],
  'ALLOW_PAYMENT_REQUIRED_%d': ['forbidden', 'This chat charges for messages; this server never pays.'],
  PEER_FLOOD: ['forbidden', 'Telegram is limiting this account for messaging people it does not know. Stop sending for now.'],
  MESSAGE_TOO_LONG: ['invalid', 'The message is longer than Telegram allows.'],
  MESSAGE_EMPTY: ['invalid', 'The message is empty.'],
  REPLY_MESSAGE_ID_INVALID: ['invalid', 'The message to reply to does not exist in this chat.'],
  TOPIC_CLOSED: ['invalid', 'This topic is closed.'],
  TOPIC_DELETED: ['invalid', 'This topic was deleted.'],
  CHANNEL_FORUM_MISSING: ['invalid', 'This chat has no topics.'],
  SEARCH_QUERY_EMPTY: ['invalid', 'The search needs a query or a media filter.'],
  FILTER_NOT_SUPPORTED: ['invalid', 'This media filter is not supported for this kind of search.'],
  // What mtcute answers in Telegram's place when a request got no reply within the timeout.
  TIMEOUT: ['timeout', NO_ANSWER],
  // Telegram has seen this very request before: mtcute sent it again after a reconnect, and the first copy had arrived.
  RANDOM_ID_DUPLICATE: ['uncertain', 'Telegram had already received this request, so it was probably carried out.'],
};

const NETWORK_CODES: Record<string, true> = {
  ECONNREFUSED: true,
  ECONNRESET: true,
  ENOTFOUND: true,
  ETIMEDOUT: true,
  EHOSTUNREACH: true,
  ENETUNREACH: true,
  EAI_AGAIN: true,
  EPIPE: true,
};

/**
 * Turns whatever mtcute threw into an error whose message is safe to show the model.
 *
 * Telegram's own error codes are passed on (reduced to their identifier alphabet). Free-text
 * messages of the client library or of Node are not: they go to `log`, and the model gets a
 * fixed sentence, so nothing a third party controls can ride into the conversation on an error.
 */
export function translateError(error: unknown, log?: (message: string) => void): TelegramError {
  if (error instanceof TelegramError) return error;
  if (tl.RpcError.is(error)) {
    if (error.is('FLOOD_WAIT_%d') || error.is('FLOOD_PREMIUM_WAIT_%d')) {
      return new TelegramError('flood_wait', `Telegram rate limit: wait ${error.seconds} s before calling this again. Do not retry sooner.`, error.seconds);
    }
    if (error.is('SLOWMODE_WAIT_%d')) {
      return new TelegramError('flood_wait', `This chat is in slow mode: wait ${error.seconds} s before sending again.`, error.seconds);
    }
    const code = String(error.text).replace(/[^A-Za-z0-9_%]/g, '?').slice(0, 64);
    const known = Object.hasOwn(RPC_ERRORS, code) ? RPC_ERRORS[code] : undefined;
    if (known) return new TelegramError(known[0], `${known[1]} (${code})`);
    if (error.code === 401) return new TelegramError('not_logged_in', `${SESSION_GONE} (${code})`);
    // An internal error on Telegram's side says nothing about whether the request was carried out.
    if (error.code >= 500 || error.code < 0) return new TelegramError('uncertain', `Telegram failed internally: ${code} (${error.code}).`);
    return new TelegramError('telegram', `Telegram refused the request: ${code} (${error.code}).`);
  }
  if (error instanceof MtPeerNotFoundError) return new TelegramError('not_found', 'Telegram does not know this chat from the current session.');
  if (error instanceof MtTimeoutError) return new TelegramError('timeout', NO_ANSWER);
  const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : null;
  if (code && Object.hasOwn(NETWORK_CODES, code)) return new TelegramError('network', `Could not reach Telegram (${code}).`);

  const name = error instanceof Error ? error.name : typeof error;
  log?.(`${name}: ${cleanLine(error instanceof Error ? error.message : String(error), 500)}`);
  if (error instanceof MtArgumentError) {
    return new TelegramError('invalid', 'The Telegram client library rejected this request as invalid. The details are in the server log (stderr).');
  }
  return new TelegramError('unexpected', `Unexpected failure talking to Telegram (${cleanLine(name, 40)}). The details are in the server log (stderr).`);
}

// --- mtcute objects -> plain data -------------------------------------------------------------

const CHAT_KINDS: Record<ChatType, PeerKind> = {
  group: 'group',
  supergroup: 'supergroup',
  gigagroup: 'supergroup',
  monoforum: 'supergroup',
  channel: 'channel',
  community: 'other',
};

const USERNAME = /^[a-z0-9_]{1,32}$/;

/** A lazy mtcute getter can throw on an unusual object; one odd field must not sink a whole page. */
function safe<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

function usernamesOf(peer: Peer): string[] {
  const names = [peer.username, ...(peer.usernames ?? []).filter((entry) => entry.active).map((entry) => entry.username)];
  const clean = names.flatMap((name) => (name && USERNAME.test(name.toLowerCase()) ? [name.toLowerCase()] : []));
  return [...new Set(clean)];
}

export function peerToRaw(peer: Peer): RawPeer {
  const flags: PeerFlag[] = [];
  if (peer.isVerified) flags.push('verified');
  if (peer.isScam) flags.push('scam');
  if (peer.isFake) flags.push('fake');
  if (peer.isRestricted) flags.push('restricted');

  if (peer.type === 'user') {
    if (peer.isContact) flags.push('contact');
    if (peer.isDeleted) flags.push('deleted');
    if (peer.isSupport) flags.push('support');
    return {
      id: peer.id,
      kind: peer.isBot ? 'bot' : 'user',
      name: Untrusted.of(peer.displayName),
      usernames: usernamesOf(peer),
      // mtcute hands a flag through as it found it, and on the objects it builds itself (a just-sent
      // message, for one) an unset flag is `undefined`, not `false`. Every flag is pinned down here.
      isSelf: peer.isSelf === true,
      isMember: null,
      flags,
    };
  }
  if (peer.isForum) flags.push('forum');
  return {
    id: peer.id,
    kind: CHAT_KINDS[peer.chatType] ?? 'other',
    name: Untrusted.of(peer.displayName),
    usernames: usernamesOf(peer),
    isSelf: false,
    isMember: peer.isMember,
    flags,
  };
}

const NO_MEDIA_FLAGS = { selfDestructing: false, spoiler: false, downloadable: false, viewable: false } as const;

/** Thumbnails that are real images: not the inline blur strip, the vector outline or a video preview. */
function stillThumbnails(thumbnails: readonly Thumbnail[]): Thumbnail[] {
  const usable = thumbnails.filter(
    (thumbnail) =>
      !thumbnail.isVideo &&
      thumbnail.type !== Thumbnail.THUMB_STRIP &&
      thumbnail.type !== Thumbnail.THUMB_OUTLINE &&
      thumbnail.width > 0 &&
      thumbnail.height > 0,
  );
  const edge = (thumbnail: Thumbnail) => Math.max(thumbnail.width, thumbnail.height);
  // Best first: the largest that fits 1280 px, then the smallest above it.
  const fits = usable.filter((thumbnail) => edge(thumbnail) <= 1280).sort((a, b) => edge(b) - edge(a));
  const larger = usable.filter((thumbnail) => edge(thumbnail) > 1280).sort((a, b) => edge(a) - edge(b));
  return [...fits, ...larger];
}

function thumbnailsOf(media: MessageMedia): Thumbnail[] {
  if (!media) return [];
  switch (media.type) {
    case 'photo':
    case 'video':
    case 'audio':
    case 'voice':
    case 'document':
    case 'sticker':
      return stillThumbnails(safe(() => media.thumbnails, []));
    case 'webpage':
      return stillThumbnails(safe(() => media.preview.photo?.thumbnails ?? [], []));
    default:
      return [];
  }
}

function isSelfDestructing(media: MessageMedia): boolean {
  if (!media) return false;
  if (media.type === 'photo' || media.type === 'video' || media.type === 'voice') return media.ttlSeconds !== null;
  return false;
}

/** The file of a message that can be saved, and the size Telegram declares for it, if it declares one. */
function fileOf(media: MessageMedia): { location: FileLocation; size: number | null } | null {
  if (!media) return null;
  switch (media.type) {
    case 'photo':
    case 'video':
    case 'audio':
    case 'voice':
    case 'document':
    case 'sticker':
      return { location: media, size: media.fileSize ?? null };
    default:
      return null;
  }
}

function mediaToRaw(media: MessageMedia): RawMedia | null {
  if (!media) return null;
  const selfDestructing = isSelfDestructing(media);
  const viewable = !selfDestructing && thumbnailsOf(media).length > 0;
  const file = { selfDestructing, spoiler: false, downloadable: !selfDestructing, viewable };

  switch (media.type) {
    case 'photo':
      return { ...file, kind: 'photo', width: media.width, height: media.height, size: media.fileSize ?? null, spoiler: media.hasSpoiler };
    case 'video':
      return {
        ...file,
        kind: media.isRound ? 'video_note' : media.isAnimation ? 'animation' : 'video',
        fileName: Untrusted.orNull(media.fileName),
        mimeType: Untrusted.orNull(media.mimeType),
        size: media.fileSize ?? null,
        duration: media.duration,
        width: media.width,
        height: media.height,
        spoiler: media.hasSpoiler,
      };
    case 'voice':
      return { ...file, kind: 'voice', mimeType: Untrusted.orNull(media.mimeType), size: media.fileSize ?? null, duration: media.duration };
    case 'audio':
      return {
        ...file,
        kind: 'audio',
        fileName: Untrusted.orNull(media.fileName),
        mimeType: Untrusted.orNull(media.mimeType),
        size: media.fileSize ?? null,
        duration: media.duration,
        title: Untrusted.orNull(media.title),
        performer: Untrusted.orNull(media.performer),
      };
    case 'document':
      return {
        ...file,
        kind: 'document',
        fileName: Untrusted.orNull(media.fileName),
        mimeType: Untrusted.orNull(media.mimeType),
        size: media.fileSize ?? null,
      };
    case 'sticker':
      return {
        ...file,
        kind: 'sticker',
        emoji: Untrusted.orNull(media.emoji),
        mimeType: Untrusted.orNull(media.mimeType),
        size: media.fileSize ?? null,
        width: media.width,
        height: media.height,
      };
    case 'poll':
      return {
        ...NO_MEDIA_FLAGS,
        kind: 'poll',
        poll: {
          question: Untrusted.of(media.question),
          options: media.answers.map((answer) => ({ text: Untrusted.of(answer.text), voters: answer.voters, chosen: answer.chosen === true })),
          totalVoters: media.voters,
          closed: media.isClosed === true,
          quiz: media.isQuiz === true,
          multiple: media.isMultiple === true,
        },
      };
    case 'contact':
      // The phone number of a shared contact stays out on purpose.
      return { ...NO_MEDIA_FLAGS, kind: 'contact', title: Untrusted.of(`${media.firstName} ${media.lastName}`) };
    case 'location':
    case 'live_location':
      return { ...NO_MEDIA_FLAGS, kind: 'location', latitude: media.latitude, longitude: media.longitude };
    case 'venue':
      return {
        ...NO_MEDIA_FLAGS,
        kind: 'venue',
        title: Untrusted.orNull(media.title),
        address: Untrusted.orNull(media.address),
        latitude: media.location.latitude,
        longitude: media.location.longitude,
      };
    case 'webpage':
      return {
        ...NO_MEDIA_FLAGS,
        viewable,
        kind: 'webpage',
        url: Untrusted.orNull(media.preview.url),
        title: Untrusted.orNull(media.preview.title),
        description: Untrusted.orNull(media.preview.description),
        siteName: Untrusted.orNull(media.preview.siteName),
      };
    case 'dice':
      return { ...NO_MEDIA_FLAGS, kind: 'dice', emoji: Untrusted.orNull(media.emoji), value: media.value };
    default:
      return { ...NO_MEDIA_FLAGS, kind: 'other', label: cleanLine(String(media.type), 40) };
  }
}

const UNREADABLE_MEDIA: RawMedia = { ...NO_MEDIA_FLAGS, kind: 'other', label: 'unreadable' };

export function messageToRaw(message: Message): RawMessage {
  const reply = safe(() => message.replyToMessage, null);
  const forward = safe(() => message.forward, null);
  return {
    id: message.id,
    chatId: message.chat.id,
    chat: safe(() => peerToRaw(message.chat), null),
    date: message.date,
    editDate: safe(() => message.editDate, null),
    outgoing: message.isOutgoing === true,
    sender: safe(() => peerToRaw(message.sender), null),
    text: Untrusted.of(safe(() => message.text, '')),
    links: safe(
      () =>
        message.entities.flatMap((entity) =>
          entity.is('text_link') ? [{ text: Untrusted.of(entity.text), url: Untrusted.of(entity.params.url) }] : [],
        ),
      [],
    ),
    replyTo: reply ? { messageId: reply.id, quote: reply.isQuote ? Untrusted.orNull(safe(() => reply.quoteText, '')) : null } : null,
    topicId: safe(() => (message.isTopicMessage ? (reply?.threadId ?? null) : null), null),
    forward: forward ? { from: Untrusted.of(safe(() => forward.sender.displayName, '')), date: forward.date } : null,
    media: safe(() => mediaToRaw(message.media), UNREADABLE_MEDIA),
    action: safe(() => (message.action ? cleanLine(String(message.action.type), 40) : null), 'unreadable'),
    pinned: message.isPinned === true,
    mentioned: message.isMention === true,
    views: message.views,
    reactions: safe(
      () =>
        (message.reactions?.reactions ?? []).map((reaction) => ({
          emoji: Untrusted.of(typeof reaction.emoji === 'string' ? reaction.emoji : 'custom emoji'),
          count: reaction.count,
        })),
      [],
    ),
    groupedId: safe(() => message.groupedIdUnique, null),
    viaBot: safe(() => {
      const name = message.viaBot?.username?.toLowerCase();
      return name && USERNAME.test(name) ? name : null;
    }, null),
    // Private chats have no permalinks; the getter throws for them. mtcute builds the link from the chat's username, so its shape is checked.
    link: safe(() => (/^https:\/\/t\.me\/(?:c\/\d+|\w{1,32})\/\d+$/.test(message.link) ? message.link : null), null),
  };
}

function dialogToRaw(dialog: Dialog): RawDialog {
  const last = safe(() => dialog.lastMessage, null);
  const draft = safe(() => dialog.draftMessage, null);
  return {
    peer: peerToRaw(dialog.peer),
    unreadCount: dialog.unreadCount,
    unreadMentions: dialog.unreadMentionsCount,
    markedUnread: dialog.isManuallyUnread === true,
    muted: dialog.isMuted === true,
    archived: dialog.isArchived,
    pinned: dialog.isPinned === true,
    readInboxMaxId: dialog.lastReadIngoing,
    readOutboxMaxId: dialog.lastReadOutgoing,
    lastMessage: last ? safe(() => messageToRaw(last), null) : null,
    draft: draft?.text ? { text: Untrusted.of(draft.text), date: draft.date } : null,
    cursor: last ? { date: Math.floor(last.date.getTime() / 1000), id: dialog.raw.topMessage, peerId: dialog.peer.id } : null,
  };
}

function topicToRaw(topic: ForumTopic): RawTopic {
  const last = safe(() => topic.lastMessage, null);
  return {
    id: topic.id,
    title: Untrusted.of(topic.title),
    unreadCount: topic.unreadCount,
    unreadMentions: topic.unreadMentionsCount,
    closed: topic.isClosed === true,
    pinned: topic.isPinned === true,
    readInboxMaxId: topic.lastReadIngoing,
    lastMessage: last ? safe(() => messageToRaw(last), null) : null,
  };
}

/** Whether the account may post in a group or channel, as far as the chat object tells. */
function canSend(chat: Chat): boolean | null {
  if (!chat.isMember || chat.isBanned) return false;
  if (chat.isCreator) return true;
  if (chat.chatType === 'channel') return Boolean(chat.adminRights?.postMessages);
  if (chat.isAdmin) return true;
  const permissions = chat.permissions ?? chat.defaultPermissions;
  return permissions ? permissions.canSendMessages : null;
}

const SEARCH_FILTERS: Record<MediaFilter, tl.TypeMessagesFilter> = {
  photo: SearchFilters.Photo,
  video: SearchFilters.Video,
  photo_video: SearchFilters.PhotoAndVideo,
  document: SearchFilters.Document,
  link: SearchFilters.Url,
  gif: SearchFilters.Gif,
  voice: SearchFilters.Voice,
  audio: SearchFilters.Audio,
  round: SearchFilters.Round,
  mention: SearchFilters.MyMention,
  pinned: SearchFilters.Pinned,
  poll: SearchFilters.Polls,
};

/** Messages that really belong to `chatId`. Ids of private chats are account-wide, so this is checked, not assumed. */
function inChat(messages: readonly (Message | null)[], chatId: number): RawMessage[] {
  return messages.flatMap((message) => (message && message.chat.id === chatId ? [messageToRaw(message)] : []));
}

interface Session {
  client: TelegramClient;
  me: RawPeer;
}

/** What an operation gets besides the client. */
export interface Deadline {
  /** Aborted when the operation ran out of time. Calls made through the client it was given follow it already. */
  signal: AbortSignal;
  /** Pushes the deadline out again: a long transfer may take its time, but it may not stall. */
  alive: () => void;
}

/**
 * Runs `work` under a deadline of `limitMs`. When it passes, the requests still open are aborted
 * and the caller gets a timeout, which for a write means "outcome unknown".
 */
export async function withDeadline<T>(limitMs: number, work: (deadline: Deadline) => Promise<T>): Promise<T> {
  const abort = new AbortController();
  const expired = Promise.withResolvers<never>();
  // The rejection must not go unhandled when the work wins the race.
  expired.promise.catch(() => undefined);
  const expire = () => {
    const error = new TelegramError('timeout', NO_ANSWER);
    abort.abort(error);
    expired.reject(error);
  };
  let timer = setTimeout(expire, limitMs);
  const alive = () => {
    if (abort.signal.aborted) return;
    clearTimeout(timer);
    timer = setTimeout(expire, limitMs);
  };
  try {
    const running = work({ signal: abort.signal, alive });
    // Nor may the work's own failure, when the deadline wins.
    running.catch(() => undefined);
    return await Promise.race([running, expired.promise]);
  } finally {
    clearTimeout(timer);
  }
}

/** The real Telegram behind the gateway interface, on mtcute. */
export class MtcuteGateway implements TelegramGateway {
  private session: Promise<Session> | null = null;
  private client: TelegramClient | null = null;

  constructor(private readonly settings: GatewaySettings) {}

  private open(): Promise<Session> {
    this.session ??= this.connect().catch((error: unknown) => {
      this.session = null;
      throw error;
    });
    return this.session;
  }

  /** Connects on first use, so the MCP server starts instantly and offline. */
  private async connect(): Promise<Session> {
    const { sessionFile, callTimeoutMs, expectedUserId } = this.settings;
    if (!pathExists(sessionFile)) throw new TelegramError('not_logged_in', `${NOT_LOGGED_IN} ${LOGIN_HELP}`);
    try {
      assertPrivate(dirname(sessionFile), 'directory');
      assertPrivate(sessionFile, 'file');
    } catch (error) {
      throw new TelegramError('not_configured', error instanceof Error ? error.message : String(error));
    }

    let client: TelegramClient | null = null;
    try {
      const created = createClient(this.settings);
      client = created;
      const user = await withDeadline(callTimeoutMs * DEADLINE_FACTOR, ({ signal }) => created.withParams({ timeout: callTimeoutMs, abortSignal: signal }).getMe());
      if (expectedUserId !== null && user.id !== expectedUserId) {
        throw new TelegramError(
          'not_logged_in',
          `The saved session belongs to a different account than the one this profile was logged in with. Run \`${COMMAND} logout\`, then \`${COMMAND} login\`.`,
        );
      }
      this.client = created;
      return { client: created, me: peerToRaw(user) };
    } catch (error) {
      await client?.destroy().catch(() => undefined);
      throw translateError(error, this.settings.log);
    }
  }

  /** Runs one operation against Telegram, under a deadline, and translates whatever it throws. */
  private async run<T>(operation: (tg: TelegramClient, me: RawPeer, deadline: Deadline) => Promise<T>): Promise<T> {
    const { client, me } = await this.open();
    const { callTimeoutMs, log } = this.settings;
    try {
      const limit = callTimeoutMs * DEADLINE_FACTOR;
      return await withDeadline(limit, (deadline) => operation(client.withParams({ timeout: callTimeoutMs, abortSignal: deadline.signal }), me, deadline));
    } catch (error) {
      const translated = translateError(error, log);
      // A session revoked while the server runs: drop the connection so the next call reports it cleanly.
      if (translated.kind === 'not_logged_in') await this.close();
      throw translated;
    }
  }

  private async one(tg: TelegramClient, chatId: number, messageId: number): Promise<Message> {
    const [message] = await tg.getMessages(chatId, [messageId]);
    if (!message || message.chat.id !== chatId) throw new TelegramError('not_found', `Message ${messageId} was not found in this chat.`);
    return message;
  }

  async me(): Promise<RawPeer> {
    return (await this.open()).me;
  }

  dialogs(query: DialogQuery): Promise<RawDialog[]> {
    return this.run(async (tg, _me, { alive }) => {
      const offset = query.offset
        ? { offsetDate: new Date(query.offset.date * 1000), offsetId: query.offset.id, offsetPeer: await tg.resolvePeer(query.offset.peerId) }
        : {};
      const dialogs: RawDialog[] = [];
      const iterator = tg.iterDialogs({
        archived: query.archived === 'all' ? 'keep' : query.archived,
        pinned: query.pinned,
        limit: query.limit,
        chunkSize: Math.min(Math.max(query.limit, 1), 100),
        ...offset,
      });
      let date = query.offset?.date ?? 0;
      for await (const dialog of iterator) {
        // A long list takes many requests. Each chat that arrives shows the scan is still moving.
        alive();
        const raw = dialogToRaw(dialog);
        // A chat without messages has no date of its own. Like mtcute, the next page then continues from the last date seen.
        raw.cursor ??= { date, id: dialog.raw.topMessage, peerId: raw.peer.id };
        date = raw.cursor.date;
        dialogs.push(raw);
      }
      return dialogs;
    });
  }

  peerDialog(chatId: number): Promise<RawDialog | null> {
    return this.run(async (tg) => {
      const [dialog] = await tg.getPeerDialogs(chatId);
      return dialog ? dialogToRaw(dialog) : null;
    });
  }

  private lookup(target: number | string): Promise<RawPeer | null> {
    return this.run(async (tg) => {
      try {
        return peerToRaw(await tg.getPeer(target));
      } catch (error) {
        if (translateError(error).kind === 'not_found') return null;
        throw error;
      }
    });
  }

  resolveId(chatId: number): Promise<RawPeer | null> {
    return this.lookup(chatId);
  }

  resolveUsername(username: string): Promise<RawPeer | null> {
    return this.lookup(username);
  }

  chatInfo(chatId: number): Promise<RawChatInfo> {
    return this.run(async (tg) => {
      if (chatId > 0) {
        const user = await tg.getFullUser(chatId);
        return {
          peer: peerToRaw(user),
          about: Untrusted.orNull(user.bio),
          membersCount: null,
          onlineCount: null,
          linkedChatId: safe(() => user.personalChannel?.id ?? null, null),
          slowmodeSeconds: null,
          pinnedMessageId: user.pinnedMsgId,
          canSendMessages: null,
          isAdmin: false,
          isCreator: false,
          isBlocked: user.isBlocked === true,
          commonChatsCount: user.commonChatsCount,
        };
      }
      const chat = await tg.getFullChat(chatId);
      // mtcute reports 0 for what the full chat object does not carry: a basic group keeps its member count on the chat itself.
      const members = chat.membersCount || ('participantsCount' in chat.raw ? (chat.raw.participantsCount ?? 0) : 0);
      return {
        peer: peerToRaw(chat),
        about: Untrusted.orNull(chat.bio),
        membersCount: members > 0 ? members : null,
        onlineCount: chat.onlineCount > 0 ? chat.onlineCount : null,
        linkedChatId: safe(() => chat.linkedChat?.id ?? null, null),
        slowmodeSeconds: chat.slowmodeSeconds,
        pinnedMessageId: chat.pinnedMsgId,
        canSendMessages: canSend(chat),
        isAdmin: chat.isAdmin === true,
        isCreator: chat.isCreator === true,
        isBlocked: chat.isBlocked === true,
        commonChatsCount: null,
      };
    });
  }

  history(chatId: number, query: HistoryQuery): Promise<RawMessage[]> {
    return this.run(async (tg) => {
      const offset = { id: query.offsetId ?? 0, date: query.offsetDate ?? 0 };
      if (query.topicId === undefined) {
        const messages = await tg.getHistory(chatId, { limit: query.limit, offset, addOffset: query.addOffset, minId: query.minId, maxId: query.maxId });
        return inChat(messages, chatId);
      }
      // mtcute has no method for the history of one forum topic. This is the request Telegram's own apps make for it.
      const found = await tg.call({
        _: 'messages.getReplies',
        peer: await tg.resolvePeer(chatId),
        msgId: query.topicId,
        offsetId: offset.id,
        offsetDate: offset.date,
        addOffset: query.addOffset ?? 0,
        limit: query.limit,
        maxId: query.maxId ?? 0,
        minId: query.minId ?? 0,
        hash: Long.ZERO,
      });
      if (found._ === 'messages.messagesNotModified') return [];
      const peers = PeersIndex.from(found);
      return inChat(
        found.messages.flatMap((message) => (message._ === 'messageEmpty' ? [] : [new Message(message, peers)])),
        chatId,
      );
    });
  }

  messages(chatId: number, ids: number[]): Promise<(RawMessage | null)[]> {
    return this.run(async (tg) => {
      const messages = await tg.getMessages(chatId, ids);
      return messages.map((message) => (message && message.chat.id === chatId ? messageToRaw(message) : null));
    });
  }

  search(query: SearchQuery): Promise<Page<RawMessage, number>> {
    return this.run(async (tg) => {
      const found = await tg.searchMessages({
        chatId: query.chatId,
        query: query.query,
        limit: query.limit,
        offset: query.offsetId,
        minDate: query.minDate,
        maxDate: query.maxDate,
        threadId: query.topicId,
        filter: query.filter ? SEARCH_FILTERS[query.filter] : undefined,
        fromUser: query.fromId,
      });
      // mtcute names a next page after every page that is not empty. A page shorter than asked for is the last one.
      const last = found.length < query.limit || found.total <= found.length;
      return { items: inChat(found, query.chatId), next: last ? null : (found.next ?? null) };
    });
  }

  searchGlobal(query: GlobalSearchQuery): Promise<Page<RawMessage, GlobalCursor>> {
    return this.run(async (tg, me) => {
      const peerId = (peer: tl.TypeInputPeer): number => {
        if (peer._ === 'inputPeerEmpty') return 0;
        if (peer._ === 'inputPeerSelf') return me.id;
        return getMarkedPeerId(peer);
      };
      const offset = query.offset
        ? {
            rate: query.offset.rate,
            id: query.offset.id,
            peer: query.offset.peerId === 0 ? ({ _: 'inputPeerEmpty' } as const) : await tg.resolvePeer(query.offset.peerId),
          }
        : undefined;
      const found = await tg.searchGlobal({
        query: query.query,
        limit: query.limit,
        offset,
        minDate: query.minDate,
        maxDate: query.maxDate,
        filter: query.filter ? SEARCH_FILTERS[query.filter] : undefined,
      });
      // Telegram may answer a global search with fewer hits than asked for, so only an exhausted total ends it early.
      const next = found.next && found.total > found.length ? { rate: found.next.rate, id: found.next.id, peerId: peerId(found.next.peer) } : null;
      return { items: found.map((message) => messageToRaw(message)), next };
    });
  }

  topics(chatId: number, query: { query?: string; limit: number }): Promise<RawTopic[]> {
    return this.run(async (tg) => {
      const topics = await tg.getForumTopics(chatId, { query: query.query, limit: query.limit });
      return topics.map(topicToRaw);
    });
  }

  folders(): Promise<RawFolder[]> {
    return this.run(async (tg, me) => {
      const { filters } = await tg.getFolders();
      const folders: RawFolder[] = [];
      for (const filter of filters) {
        if (filter._ === 'dialogFilterDefault') continue;
        const peerIds = [...filter.pinnedPeers, ...filter.includePeers].flatMap((peer) => {
          if (peer._ === 'inputPeerEmpty') return [];
          if (peer._ === 'inputPeerSelf') return [me.id];
          return [getMarkedPeerId(peer)];
        });
        folders.push({ id: filter.id, title: Untrusted.of(filter.title.text), peerIds: [...new Set(peerIds)] });
      }
      return folders;
    });
  }

  image(chatId: number, messageId: number, maxBytes: number): Promise<RawImage | null> {
    return this.run(async (tg, _me, { signal }) => {
      const message = await this.one(tg, chatId, messageId);
      const media = message.media;
      if (!media) return null;
      // The service refuses view-once media before it gets here; this is the second lock.
      if (isSelfDestructing(media)) throw new TelegramError('forbidden', VIEW_ONCE);
      for (const thumbnail of thumbnailsOf(media)) {
        if (thumbnail.fileSize !== undefined && thumbnail.fileSize > maxBytes) continue;
        const data = await tg.downloadAsBuffer(thumbnail, { abortSignal: signal });
        if (data.byteLength <= maxBytes && sniffImage(data)) return { data, width: thumbnail.width, height: thumbnail.height };
      }
      return null;
    });
  }

  download(chatId: number, messageId: number, write: (chunk: Uint8Array) => void): Promise<void> {
    return this.run(async (tg, _me, { signal, alive }) => {
      const message = await this.one(tg, chatId, messageId);
      const media = message.media;
      if (isSelfDestructing(media)) throw new TelegramError('forbidden', VIEW_ONCE);
      const file = fileOf(media);
      if (!file) throw new TelegramError('invalid', 'This message has no file to download.');
      // The transfer sets its own request options, so it is handed the abort signal directly.
      for await (const chunk of tg.downloadAsIterable(file.location, { fileSize: file.size ?? undefined, abortSignal: signal })) {
        alive();
        write(chunk);
      }
    });
  }

  saveDraft(chatId: number, draft: { text: string; replyTo?: number } | null): Promise<void> {
    return this.run(async (tg) => {
      const replyTo = draft?.replyTo ? ({ _: 'inputReplyToMessage', replyToMsgId: draft.replyTo } as const) : undefined;
      // No link preview: building one would make Telegram fetch whatever URL the text holds.
      await tg.saveDraft(chatId, draft ? { message: draft.text, replyTo, noWebpage: true } : null);
    });
  }

  sendText(chatId: number, text: string, options: SendOptions): Promise<RawMessage> {
    return this.run(async (tg, _me, { signal }) => {
      // The chat is found first: a failure up to here says for certain that nothing went out.
      const peer = await tg.resolvePeer(chatId);
      try {
        // A plain string is sent verbatim: no markdown or HTML parsing, no entities.
        // No link preview, ever: for a preview Telegram's servers fetch the URL, and a URL can carry anything the model has read.
        const sent = await tg.sendText(peer, text, {
          replyTo: options.replyTo,
          threadId: options.topicId,
          silent: options.silent,
          disableWebPreview: true,
          // mtcute gives this request options of its own, so the deadline is handed over here.
          abortSignal: signal,
        });
        return messageToRaw(sent);
      } catch (error) {
        // Only an answer from Telegram says the message was refused. The library keeps working after the
        // request went through (it builds the message it returns), and a failure there is not a refusal.
        const translated = translateError(error, this.settings.log);
        if (tl.RpcError.is(error) || translated.outcomeUnknown) throw translated;
        throw new TelegramError('uncertain', 'The client library failed while the message was on its way.');
      }
    });
  }

  markRead(chatId: number, options: { maxId?: number; clearMentions?: boolean }): Promise<void> {
    return this.run((tg) => tg.readHistory(chatId, { maxId: options.maxId, clearMentions: options.clearMentions }));
  }

  async close(): Promise<void> {
    const client = this.client;
    this.client = null;
    this.session = null;
    if (client) await client.destroy().catch(() => undefined);
  }
}
