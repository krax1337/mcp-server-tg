import type { Untrusted } from '../safety/untrusted.js';

/**
 * Plain data the gateway hands to the rest of the server. Every string another Telegram user
 * controls is an `Untrusted`; ids, dates, counts and library constants are plain values.
 */

export type PeerKind = 'user' | 'bot' | 'group' | 'supergroup' | 'channel' | 'other';
export type PeerFlag = 'contact' | 'verified' | 'scam' | 'fake' | 'deleted' | 'support' | 'forum' | 'restricted';

/** A user, bot, group or channel. `id` is the marked id (users > 0, groups < 0, channels -100…). */
export interface RawPeer {
  id: number;
  kind: PeerKind;
  name: Untrusted;
  /** Active usernames, lowercase, primary first. The gateway keeps only `[a-z0-9_]` names. */
  usernames: string[];
  isSelf: boolean;
  /** `false` when the account left or never joined the chat; `null` for users. */
  isMember: boolean | null;
  flags: PeerFlag[];
}

export type MediaKind =
  | 'photo'
  | 'video'
  | 'gif'
  | 'round_video'
  | 'voice'
  | 'audio'
  | 'document'
  | 'sticker'
  | 'poll'
  | 'contact'
  | 'location'
  | 'venue'
  | 'webpage'
  | 'dice'
  | 'other';

export interface RawPoll {
  question: Untrusted;
  options: { text: Untrusted; voters: number; chosen: boolean }[];
  totalVoters: number;
  closed: boolean;
  quiz: boolean;
  multiple: boolean;
}

export interface RawMedia {
  kind: MediaKind;
  /** Library type name when `kind` is `other` (game, invoice, story, ...). */
  label?: string;
  fileName?: Untrusted | null;
  mimeType?: Untrusted | null;
  size?: number | null;
  /** Seconds. */
  duration?: number | null;
  width?: number | null;
  height?: number | null;
  /** Audio title / performer, venue title, contact name, sticker or dice emoji. */
  title?: Untrusted | null;
  performer?: Untrusted | null;
  emoji?: Untrusted | null;
  address?: Untrusted | null;
  value?: number | null;
  latitude?: number | null;
  longitude?: number | null;
  url?: Untrusted | null;
  description?: Untrusted | null;
  siteName?: Untrusted | null;
  poll?: RawPoll;
  /** View-once / self-destructing media: never fetched by this server. */
  selfDestructing: boolean;
  spoiler: boolean;
  /** The file itself can be saved with download_media. */
  downloadable: boolean;
  /** view_media can return an image for it (the photo, or a thumbnail of a video / document / sticker). */
  viewable: boolean;
}

export interface RawMessage {
  id: number;
  chatId: number;
  /** The chat the message is in; global search needs it to name and filter results. */
  chat: RawPeer | null;
  date: Date;
  editDate: Date | null;
  /**
   * Written by this account. Telegram's outgoing flag, and in Saved Messages also the account's own
   * messages that are not forwards: Telegram flags nothing there as outgoing.
   */
  outgoing: boolean;
  /** `null` when Telegram did not say who sent it. */
  sender: RawPeer | null;
  text: Untrusted;
  /** Links whose target differs from the visible text. */
  links: { text: Untrusted; url: Untrusted }[];
  replyTo: { messageId: number | null; quote: Untrusted | null } | null;
  /** Forum topic the message belongs to. */
  topicId: number | null;
  forward: { from: Untrusted; date: Date } | null;
  media: RawMedia | null;
  /** Service message type (`chat_created`, `message_pinned`, ...), a library constant. */
  action: string | null;
  pinned: boolean;
  mentioned: boolean;
  views: number | null;
  reactions: { emoji: Untrusted; count: number }[];
  /** Album id shared by the messages of one media group. */
  groupedId: string | null;
  viaBot: string | null;
  /** Permalink, only for groups and channels. */
  link: string | null;
  /**
   * Inline buttons under the message, row after row. Labels and links are the sender's own
   * words. They are shown, never pressed: there is no gateway method for that.
   */
  buttons: { text: Untrusted; url: Untrusted | null }[];
  /**
   * Waiting in the chat's Scheduled Messages (its id is a scheduled id). Telegram decides this:
   * a send asked to wait is delivered at once when its time has passed by Telegram's clock.
   */
  scheduled: boolean;
}

/** Position in the dialog list, as Telegram paginates it. */
export interface DialogCursor {
  /** Unix seconds of the dialog's top message. */
  date: number;
  id: number;
  peerId: number;
}

export interface RawDialog {
  peer: RawPeer;
  unreadCount: number;
  unreadMentions: number;
  markedUnread: boolean;
  /** `null`: the account-level default applies. */
  muted: boolean | null;
  archived: boolean;
  pinned: boolean;
  /** Id of the newest incoming message already read. */
  readInboxMaxId: number;
  /** Id of the newest outgoing message the other side has read. */
  readOutboxMaxId: number;
  lastMessage: RawMessage | null;
  /** The account's own unsent draft in this chat. */
  draft: { text: Untrusted; date: Date } | null;
  /** Where the dialog list continues after this dialog; `null` for an empty chat. */
  cursor: DialogCursor | null;
}

export interface RawChatInfo {
  peer: RawPeer;
  about: Untrusted | null;
  membersCount: number | null;
  onlineCount: number | null;
  linkedChatId: number | null;
  slowmodeSeconds: number | null;
  pinnedMessageId: number | null;
  /** `null` when Telegram does not say (private chats). */
  canSendMessages: boolean | null;
  isAdmin: boolean;
  isCreator: boolean;
  isBlocked: boolean;
  commonChatsCount: number | null;
}

export interface RawTopic {
  id: number;
  title: Untrusted;
  unreadCount: number;
  unreadMentions: number;
  closed: boolean;
  pinned: boolean;
  readInboxMaxId: number;
  lastMessage: RawMessage | null;
}

/** A chat folder, reduced to the chats added to it by hand. */
export interface RawFolder {
  id: number;
  title: Untrusted;
  /** Pinned and included chats; category rules ("all groups", "contacts") are not expanded. */
  peerIds: number[];
}

/** A picture as the gateway fetched it. Its format is established from the bytes, by the service. */
export interface RawImage {
  data: Uint8Array;
  width: number;
  height: number;
}

/** Telegram's own transcript of a voice message or round video. */
export interface RawTranscript {
  /** What the speaker said, as Telegram heard it. Possibly partial while `pending`. */
  text: Untrusted;
  /** Telegram is still working on it. */
  pending: boolean;
  /** Free transcriptions left for an account without Premium; `null` when Telegram does not say. */
  trialRemaining: number | null;
  /** When that allowance is refilled. */
  trialResetsAt: Date | null;
}
