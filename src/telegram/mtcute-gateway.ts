import { dirname } from 'node:path';
import {
  type Chat,
  type ChatType,
  type Dialog,
  type FileLocation,
  type ForumTopic,
  InputMedia,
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
import { LOGIN_HELP, NOT_LOGGED_IN, SWITCH_ACCOUNT_HELP, TelegramError, type TelegramErrorKind, VIEW_ONCE } from '../errors.js';
import { assertPrivate, pathExists } from '../safety/files.js';
import { sniffImage } from '../safety/images.js';
import { Untrusted, cleanLine } from '../safety/untrusted.js';
import { type ClientSettings, createClient } from './client.js';
import type {
  DialogQuery,
  ExportSession,
  GlobalCursor,
  GlobalSearchQuery,
  HistoryQuery,
  MediaFilter,
  Page,
  SearchQuery,
  SendOptions,
  TelegramGateway,
} from './gateway.js';
import type { PeerFlag, PeerKind, RawChatInfo, RawDialog, RawFolder, RawImage, RawMedia, RawMessage, RawPeer, RawTopic, RawTranscript } from './types.js';

export interface GatewaySettings extends ClientSettings {
  /**
   * Account id recorded at login, read again on every connect. `null` until a login has finished:
   * the session file exists before its key is stored, and a server that used it then would store
   * a key of its own.
   */
  account: () => number | null;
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
/**
 * How long a "not now" to export mode stands before Telegram is asked again: this long after
 * the first, twice as long after each further one. Each request can put a notice on the user's
 * other devices.
 */
const TAKEOUT_RETRY_MS = 10 * 60_000;
const TAKEOUT_RETRY_MAX_MS = 2 * 60 * 60_000;

/**
 * Milliseconds to leave Telegram alone after `refusals` in a row. Never longer than the wait
 * Telegram named, and mostly shorter: approving the request on another device ends that wait early.
 */
export function takeoutRetryMs(refusals: number, waitSeconds: number | null): number {
  const backoff = Math.min(TAKEOUT_RETRY_MS * 2 ** (refusals - 1), TAKEOUT_RETRY_MAX_MS);
  return waitSeconds === null ? backoff : Math.min(backoff, waitSeconds * 1000);
}
const NO_ANSWER = 'Telegram did not answer in time.';
const SESSION_GONE = `Telegram no longer accepts the saved session (it was revoked or the account was signed out). ${LOGIN_HELP}`;

type Translation = readonly [kind: TelegramErrorKind, message: string];

/** Telegram error codes worth explaining. Anything else is reported by its code. */
const RPC_ERRORS: Record<string, Translation> = {
  AUTH_KEY_UNREGISTERED: ['not_logged_in', SESSION_GONE],
  AUTH_KEY_INVALID: ['not_logged_in', SESSION_GONE],
  AUTH_KEY_PERM_EMPTY: ['not_logged_in', SESSION_GONE],
  // Telegram saw the same session used from two places at once and dropped it.
  AUTH_KEY_DUPLICATED: ['not_logged_in', SESSION_GONE],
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
  PREMIUM_ACCOUNT_REQUIRED: ['forbidden', 'This needs Telegram Premium on the account. A transcription also ends here when the free ones of the week are used up.'],
  TRANSCRIPTION_FAILED: ['telegram', 'Telegram could not transcribe this recording.'],
  MSG_VOICE_MISSING: ['invalid', 'This message has no voice message or round video to transcribe.'],
  MSG_VOICE_TOO_LONG: ['invalid', 'This recording is too long for Telegram to transcribe.'],
  REACTION_INVALID: ['forbidden', 'This reaction is not allowed in this chat.'],
  REACTION_EMPTY: ['invalid', 'Telegram did not accept an empty reaction.'],
  REACTIONS_TOO_MANY: ['forbidden', 'The message already has as many different reactions as Telegram allows.'],
  // The reaction asked for is already there.
  MESSAGE_NOT_MODIFIED: ['not_modified', 'Nothing changed: it already was that way.'],
  CHAT_FORWARDS_RESTRICTED: ['forbidden', 'This chat protects its content: Telegram does not allow forwarding its messages.'],
  CHAT_SEND_DOCS_FORBIDDEN: ['forbidden', 'Files are not allowed in this chat.'],
  CHAT_SEND_MEDIA_FORBIDDEN: ['forbidden', 'Media and files are not allowed in this chat.'],
  MEDIA_CAPTION_TOO_LONG: ['invalid', 'The caption is longer than Telegram allows for this account.'],
  MESSAGE_IDS_EMPTY: ['invalid', 'There is no message to forward.'],
  FILE_PARTS_INVALID: ['invalid', 'Telegram did not accept the uploaded file.'],
  MEDIA_EMPTY: ['invalid', 'Telegram did not accept the file.'],
  MEDIA_INVALID: ['invalid', 'Telegram did not accept the file.'],
  // What mtcute answers in Telegram's place when a request got no reply within the timeout.
  TIMEOUT: ['timeout', NO_ANSWER],
  // Telegram has seen this very request before: mtcute sent it again after a reconnect, and the first copy had arrived.
  RANDOM_ID_DUPLICATE: ['uncertain', 'Telegram had already received this request, so it was probably carried out.'],
  SCHEDULE_DATE_INVALID: ['invalid', 'Telegram does not accept this send time.'],
  SCHEDULE_DATE_TOO_LATE: ['invalid', 'The send time is further ahead than Telegram allows.'],
  SCHEDULE_TOO_MUCH: ['forbidden', 'This chat already holds as many scheduled messages as Telegram allows.'],
  MESSAGE_DELETE_FORBIDDEN: ['forbidden', 'Telegram does not allow this account to delete this message.'],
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
    if (error.is('TAKEOUT_INIT_DELAY_%d')) {
      return new TelegramError(
        'flood_wait',
        `Telegram grants its export mode after ${error.seconds} s, or sooner once the request is approved on another device.`,
        error.seconds,
      );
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

/**
 * A failure before a file was handed over for sending. The upload comes first and sends nothing
 * by itself, so even a timeout there is a plain refusal: the duplicate guard must not hold back a
 * retry of a file that never went out.
 */
export function uploadNotFinished(error: TelegramError): TelegramError {
  if (!error.outcomeUnknown) return error;
  return new TelegramError('telegram', `The upload did not finish, so nothing was sent (${error.message}) Sending it again is safe.`);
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

/**
 * One thumbnail for each size Telegram lists. mtcute refuses to build some sizes (a copy sent
 * inline with the message) and its own `thumbnails` then fails as a whole, which would hide the
 * good sizes next to it. Each size is built on its own instead.
 */
function thumbnailsFrom(owner: tl.RawPhoto | tl.RawDocument, sizes: readonly tl.TypePhotoSize[]): Thumbnail[] {
  return sizes.flatMap((size) => safe(() => [new Thumbnail(owner, size)], []));
}

function thumbnailsOf(media: MessageMedia): Thumbnail[] {
  if (!media) return [];
  switch (media.type) {
    case 'photo':
      return stillThumbnails(thumbnailsFrom(media.raw, media.raw.sizes));
    case 'video':
    case 'audio':
    case 'voice':
    case 'document':
    case 'sticker':
      return stillThumbnails(thumbnailsFrom(media.raw, media.raw.thumbs ?? []));
    case 'webpage': {
      const photo = safe(() => media.preview.photo?.raw ?? null, null);
      return photo ? stillThumbnails(thumbnailsFrom(photo, photo.sizes)) : [];
    }
    default:
      return [];
  }
}

/**
 * View-once media carries a time to live on Telegram's media object. mtcute exposes it on its
 * photo, video and voice classes only, so it is read from the raw media, which has it for every kind.
 */
function isSelfDestructing(message: Message): boolean {
  const media = message.raw._ === 'message' ? message.raw.media : undefined;
  return media !== undefined && 'ttlSeconds' in media && media.ttlSeconds !== undefined;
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

function mediaToRaw(media: MessageMedia, selfDestructing: boolean): RawMedia | null {
  if (!media) return null;
  const viewable = !selfDestructing && thumbnailsOf(media).length > 0;
  const file = { selfDestructing, spoiler: false, downloadable: !selfDestructing, viewable };

  switch (media.type) {
    case 'photo':
      return { ...file, kind: 'photo', width: media.width, height: media.height, size: media.fileSize ?? null, spoiler: media.hasSpoiler };
    case 'video':
      return {
        ...file,
        kind: media.isRound ? 'round_video' : media.isAnimation ? 'gif' : 'video',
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

const isSelf = (peer: Peer): boolean => peer.type === 'user' && peer.isSelf === true;

/**
 * Telegram marks nothing in Saved Messages as outgoing, the account's own notes included. A
 * message there counts as the account's own when the account sent it and it is not a forward,
 * so undo_send and cancel_scheduled recognise what this server put there.
 */
function writtenInSavedMessages(message: Message): boolean {
  if (message.raw._ !== 'message' || message.raw.fwdFrom !== undefined) return false;
  return safe(() => isSelf(message.chat) && isSelf(message.sender), false);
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
    outgoing: message.isOutgoing === true || writtenInSavedMessages(message),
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
    // The message that opens a topic carries no reply header: its own id is the topic's id.
    topicId: safe(() => (message.action?.type === 'topic_created' ? message.id : message.isTopicMessage ? (reply?.threadId ?? null) : null), null),
    forward: forward ? { from: Untrusted.of(safe(() => forward.sender.displayName, '')), date: forward.date } : null,
    media: safe(() => mediaToRaw(message.media, isSelfDestructing(message)), UNREADABLE_MEDIA),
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
    // Only inline buttons belong to the message; a reply keyboard replaces the user's own keyboard and says nothing about this message.
    buttons: safe(() => {
      const markup = message.markup;
      if (markup?.type !== 'inline') return [];
      return markup.buttons.flat().map((button) => ({
        text: Untrusted.of(button.text),
        url: button.type._ === 'inlineButtonTypeUrl' ? Untrusted.of(button.type.url) : null,
      }));
    }, []),
    scheduled: message.isScheduled,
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
  round_video: SearchFilters.Round,
  mention: SearchFilters.MyMention,
  pinned: SearchFilters.Pinned,
  poll: SearchFilters.Polls,
};

/** Messages that really belong to `chatId`. Ids of private chats are account-wide, so this is checked, not assumed. */
function inChat(messages: readonly (Message | null)[], chatId: number): RawMessage[] {
  return messages.flatMap((message) => (message && message.chat.id === chatId ? [messageToRaw(message)] : []));
}

/** The messages of a raw answer that belong to `chatId`. */
function messagesOf(found: tl.messages.TypeMessages, chatId: number): RawMessage[] {
  if (found._ === 'messages.messagesNotModified') return [];
  const peers = PeersIndex.from(found);
  return inChat(
    found.messages.flatMap((message) => (message._ === 'messageEmpty' ? [] : [new Message(message, peers)])),
    chatId,
  );
}

/**
 * Where the comments of a post live, from what `find` (mtcute's `getDiscussionMessage`) answers.
 * Telegram answers MSG_ID_INVALID for a post that has no comment thread; that is no missing
 * message but a post without comments, so it reads as `null` like an empty answer.
 */
export async function threadRoot(find: () => Promise<Message | null>): Promise<{ chatId: number; rootId: number } | null> {
  try {
    const root = await find();
    return root ? { chatId: root.chat.id, rootId: root.id } : null;
  } catch (error) {
    if (translateError(error).kind === 'not_found') return null;
    throw error;
  }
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
  /** Telegram's export mode, once granted: the id that every request made in it carries. */
  private takeoutId: Long | null = null;
  /** Telegram's last "not now" to export mode: when it came, the wait it named, and how many came in a row. */
  private takeoutRefusal: { at: number; waitSeconds: number | null; count: number } | null = null;
  /** The request for export mode that is on its way. Two exports at once share it. */
  private takeoutRequest: Promise<void> | null = null;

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
    const { sessionFile, callTimeoutMs } = this.settings;
    let expectedUserId: number | null;
    let present: boolean;
    // An unreadable profile or profile directory is a setup problem, not a missing login.
    try {
      expectedUserId = this.settings.account();
      present = pathExists(sessionFile);
    } catch (error) {
      throw new TelegramError('not_configured', error instanceof Error ? error.message : String(error));
    }
    if (expectedUserId === null || !present) throw new TelegramError('not_logged_in', `${NOT_LOGGED_IN} ${LOGIN_HELP}`);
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
      if (user.id !== expectedUserId) {
        throw new TelegramError(
          'not_logged_in',
          `The saved session belongs to a different account than the one this profile was logged in with. ${SWITCH_ACCOUNT_HELP}`,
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
        const messages = await tg.getHistory(chatId, { limit: query.limit, offset, addOffset: query.addOffset });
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
        maxId: 0,
        minId: 0,
        hash: Long.ZERO,
      });
      return messagesOf(found, chatId);
    });
  }

  /**
   * Asks for Telegram's export mode, unless it is held already or was declined a while ago.
   * An answer from Telegram that is not a yes is a "not now", and the export goes on without.
   */
  private async askForTakeout(): Promise<void> {
    const refused = this.takeoutRefusal;
    if (this.takeoutId || (refused && Date.now() - refused.at < takeoutRetryMs(refused.count, refused.waitSeconds))) return;
    try {
      const granted = await this.run((tg) =>
        tg.call({ _: 'account.initTakeoutSession', messageUsers: true, messageChats: true, messageMegagroups: true, messageChannels: true }),
      );
      this.takeoutId = granted.id;
      this.takeoutRefusal = null;
    } catch (error) {
      // No answer at all, or a session Telegram no longer accepts, is a failure like any other.
      if (!(error instanceof TelegramError) || error.outcomeUnknown || error.kind === 'not_logged_in') throw error;
      this.takeoutRefusal = { at: Date.now(), waitSeconds: error.retryAfterSeconds, count: (refused?.count ?? 0) + 1 };
      this.settings.log(`export mode not granted: ${error.message}`);
    }
  }

  async openExport(): Promise<ExportSession> {
    this.takeoutRequest ??= this.askForTakeout().finally(() => {
      this.takeoutRequest = null;
    });
    await this.takeoutRequest;
    const refused = this.takeoutRefusal;
    const granted = () => this.takeoutId !== null;
    return {
      get takeout() {
        return granted();
      },
      // What is left of the wait Telegram named when it was asked.
      waitSeconds: refused?.waitSeconds == null ? null : Math.max(0, refused.waitSeconds - Math.floor((Date.now() - refused.at) / 1000)),
      history: (chatId, query) => this.exportHistory(chatId, query),
    };
  }

  private async exportHistory(chatId: number, query: HistoryQuery): Promise<RawMessage[]> {
    const takeoutId = this.takeoutId;
    if (takeoutId) {
      const page = await this.run(async (tg) => {
        try {
          const found: tl.messages.TypeMessages = await tg.call({
            _: 'invokeWithTakeout',
            takeoutId,
            query: {
              _: 'messages.getHistory',
              peer: await tg.resolvePeer(chatId),
              offsetId: query.offsetId ?? 0,
              offsetDate: query.offsetDate ?? 0,
              addOffset: query.addOffset ?? 0,
              limit: query.limit,
              maxId: 0,
              minId: 0,
              hash: Long.ZERO,
            },
          });
          return messagesOf(found, chatId);
        } catch (error) {
          // Telegram ends an export mode on its own after a while. The export then goes on at the ordinary pace.
          if (tl.RpcError.is(error) && (error.is('TAKEOUT_INVALID') || error.is('TAKEOUT_REQUIRED'))) return null;
          throw error;
        }
      });
      if (page) return page;
      this.takeoutId = null;
    }
    return this.history(chatId, query);
  }

  messages(chatId: number, ids: number[]): Promise<(RawMessage | null)[]> {
    return this.run(async (tg) => {
      const messages = await tg.getMessages(chatId, ids);
      return messages.map((message) => (message && message.chat.id === chatId ? messageToRaw(message) : null));
    });
  }

  discussion(channelId: number, postId: number): Promise<{ chatId: number; rootId: number } | null> {
    // mtcute stores the discussion group from this answer, so `history` resolves it afterwards without asking Telegram.
    return this.run((tg) => threadRoot(() => tg.getDiscussionMessage({ chatId: channelId, message: postId })));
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
      if (isSelfDestructing(message)) throw new TelegramError('forbidden', VIEW_ONCE);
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
      if (isSelfDestructing(message)) throw new TelegramError('forbidden', VIEW_ONCE);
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
          // Telegram keeps a scheduled message on its side and delivers it at this time; the answer is the scheduled message.
          schedule: options.schedule,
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

  async sendFile(chatId: number, file: { name: string; data: Uint8Array; caption: string | null }, options: Pick<SendOptions, 'replyTo' | 'topicId' | 'schedule'>): Promise<RawMessage> {
    // Whether the file was handed over for sending. Until then any failure, the deadline included, means nothing went out.
    let sending = false;
    try {
      return await this.run(async (tg, _me, { signal, alive }) => {
        const peer = await tg.resolvePeer(chatId);
        // The upload sets its own request options, so it is handed the abort signal directly; a long upload may take its time, but not stall.
        const uploaded = await tg.uploadFile({ file: file.data, fileName: file.name, fileSize: file.data.byteLength, abortSignal: signal, progressCallback: alive });
        // The deadline may have passed while the last part went up: then the file is not sent at all.
        signal.throwIfAborted();
        sending = true;
        try {
          // A document, sent as it is: no compression and no preview picture made from it. The caption is plain text, like sendText.
          const sent = await tg.sendMedia(peer, InputMedia.document(uploaded, { fileName: file.name }), {
            caption: file.caption ?? undefined,
            replyTo: options.replyTo,
            threadId: options.topicId,
            // TELEGRAM_SEND_DELAY: Telegram keeps the file scheduled on its side, as it does a text.
            schedule: options.schedule,
            abortSignal: signal,
          });
          return messageToRaw(sent);
        } catch (error) {
          // As in sendText: only an answer from Telegram says the file was refused.
          const translated = translateError(error, this.settings.log);
          if (tl.RpcError.is(error) || translated.outcomeUnknown) throw translated;
          throw new TelegramError('uncertain', 'The client library failed while the file was on its way.');
        }
      });
    } catch (error) {
      if (sending) throw error;
      throw uploadNotFinished(translateError(error, this.settings.log));
    }
  }

  forward(fromChatId: number, messageIds: number[], toChatId: number, options: Pick<SendOptions, 'topicId' | 'schedule'>): Promise<RawMessage[]> {
    return this.run(async (tg) => {
      // Both chats are found first: a failure up to here says for certain that nothing went out.
      const [fromPeer, toPeer] = [await tg.resolvePeer(fromChatId), await tg.resolvePeer(toChatId)];
      let forwarded: Message[];
      try {
        forwarded = await tg.forwardMessagesById({ fromChatId: fromPeer, messages: messageIds, toChatId: toPeer, toThreadId: options.topicId, schedule: options.schedule });
      } catch (error) {
        const translated = translateError(error, this.settings.log);
        if (tl.RpcError.is(error) || translated.outcomeUnknown) throw translated;
        throw new TelegramError('uncertain', 'The client library failed while the messages were on their way.');
      }
      // Whether every message came back is the service's to judge.
      return inChat(forwarded, toChatId);
    });
  }

  scheduled(chatId: number): Promise<RawMessage[]> {
    return this.run(async (tg) => inChat(await tg.getAllScheduledMessages(chatId), chatId));
  }

  deleteScheduled(chatId: number, ids: number[]): Promise<void> {
    return this.run((tg) => tg.deleteScheduledMessages(chatId, ids));
  }

  deleteMessages(chatId: number, ids: number[]): Promise<void> {
    // revoke: gone for the other side too, not only from this account's view of the chat.
    return this.run((tg) => tg.deleteMessagesById(chatId, ids, { revoke: true }));
  }

  markRead(chatId: number, options: { maxId?: number; clearMentions?: boolean }): Promise<void> {
    return this.run((tg) => tg.readHistory(chatId, { maxId: options.maxId, clearMentions: options.clearMentions }));
  }

  setArchived(chatId: number, archived: boolean): Promise<void> {
    return this.run(async (tg) => {
      // Resolved first: mtcute's archive call skips a chat it cannot resolve without saying so.
      const peer = await tg.resolvePeer(chatId);
      await (archived ? tg.archiveChats(peer) : tg.unarchiveChats(peer));
    });
  }

  setMuteUntil(chatId: number, until: number): Promise<void> {
    return this.run(async (tg) => {
      const peer: tl.TypeInputNotifyPeer = { _: 'inputNotifyPeer', peer: await tg.resolvePeer(chatId) };
      // Settings left out of the request go back to their defaults, so the current ones are sent along.
      const current = await tg.call({ _: 'account.getNotifySettings', peer });
      await tg.call({ _: 'account.updateNotifySettings', peer, settings: withMuteUntil(current, until) });
    });
  }

  setMarkedUnread(chatId: number, unread: boolean): Promise<void> {
    return this.run(async (tg) => {
      // mtcute's markChatUnread can only set the mark; the raw call also clears it.
      const peer = await tg.resolvePeer(chatId);
      await tg.call({ _: 'messages.markDialogUnread', peer: { _: 'inputDialogPeer', peer }, unread });
    });
  }

  transcribe(chatId: number, messageId: number): Promise<RawTranscript> {
    return this.run(async (tg) => {
      const message = await this.one(tg, chatId, messageId);
      // The service refuses view-once media before it gets here; this is the second lock.
      if (isSelfDestructing(message)) throw new TelegramError('forbidden', VIEW_ONCE);
      const answer = await tg.call({ _: 'messages.transcribeAudio', peer: await tg.resolvePeer(chatId), msgId: messageId });
      return {
        text: Untrusted.of(answer.text),
        pending: answer.pending === true,
        trialRemaining: answer.trialRemainsNum ?? null,
        trialResetsAt: answer.trialRemainsUntilDate ? new Date(answer.trialRemainsUntilDate * 1000) : null,
      };
    });
  }

  setReaction(chatId: number, messageId: number, emoji: string | null): Promise<void> {
    return this.run(async (tg) => {
      // A raw call: mtcute turns the string "paid" into a paid reaction, and removes with a `reactionEmpty` Telegram can refuse
      // (REACTION_EMPTY). The reaction list is optional in the schema; a request without one takes the reaction back.
      const request: tl.messages.RawSendReactionRequest = { _: 'messages.sendReaction', peer: await tg.resolvePeer(chatId), msgId: messageId };
      if (emoji !== null) request.reaction = [{ _: 'reactionEmoji', emoticon: emoji }];
      await tg.call(request);
    });
  }

  async close(): Promise<void> {
    const { client, takeoutId } = this;
    this.client = null;
    this.session = null;
    this.takeoutId = null;
    if (!client) return;
    // Tells Telegram the export is over. It ends the mode on its own otherwise, so a failure here costs nothing.
    if (takeoutId) {
      const finish = { _: 'invokeWithTakeout', takeoutId, query: { _: 'account.finishTakeoutSession', success: true } } as const;
      await client.call(finish, { timeout: 3000 }).catch(() => undefined);
    }
    await client.destroy().catch(() => undefined);
  }
}

/**
 * The chat's notification settings as they are, with only the mute changed: what is left out of
 * an update goes back to the default. This client counts as "other", so its sound is `otherSound`.
 */
export function withMuteUntil(current: tl.TypePeerNotifySettings, until: number): tl.TypeInputPeerNotifySettings {
  return {
    _: 'inputPeerNotifySettings',
    showPreviews: current.showPreviews,
    silent: current.silent,
    muteUntil: until,
    sound: current.otherSound,
    storiesMuted: current.storiesMuted,
    storiesHideSender: current.storiesHideSender,
    storiesSound: current.storiesOtherSound,
  };
}
