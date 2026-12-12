import { SAVED_MESSAGES, isPersonalChat } from '../telegram/peers.js';
import type { RawChatInfo, RawDialog, RawMedia, RawMessage, RawPeer, RawTopic } from '../telegram/types.js';
import { compact } from './context.js';

/**
 * Raw gateway data to tool output. This is the only place third-party text is turned into
 * plain strings, always through `Untrusted.text()` / `.line()`.
 */

/** Local time with its UTC offset (`2026-12-03T09:15:00+05:00`), so the model reads times as the user sees them. */
export function formatDate(date: Date): string {
  const offset = -date.getTimezoneOffset();
  const local = new Date(date.getTime() + offset * 60_000).toISOString().slice(0, 19);
  const absolute = Math.abs(offset);
  const two = (value: number) => String(Math.floor(value)).padStart(2, '0');
  return `${local}${offset >= 0 ? '+' : '-'}${two(absolute / 60)}:${two(absolute % 60)}`;
}

export function chatView(peer: RawPeer) {
  return compact({
    id: peer.id,
    // A supergroup is a group to the user and to every filter; Telegram's internal split is no concern of the model.
    type: peer.isSelf ? 'saved_messages' : peer.kind === 'supergroup' ? 'group' : peer.kind,
    name: peer.isSelf ? SAVED_MESSAGES : peer.name.line() || '(no name)',
    username: peer.usernames[0],
    flags: peer.flags,
    left: peer.isMember === false ? true : undefined,
  });
}

function senderView(peer: RawPeer) {
  return compact({
    id: peer.id,
    name: peer.name.line(64) || '(no name)',
    username: peer.usernames[0],
    bot: peer.kind === 'bot' ? true : undefined,
    // Telegram's own warning labels are worth repeating next to every message.
    flags: peer.flags.filter((flag) => flag === 'scam' || flag === 'fake' || flag === 'deleted'),
  });
}

export function mediaView(media: RawMedia) {
  const poll = media.poll;
  return compact({
    type: media.kind === 'other' ? (media.label ?? 'other') : media.kind,
    file_name: media.fileName?.line(200),
    mime_type: media.mimeType?.line(80),
    bytes: media.size,
    duration_seconds: media.duration,
    width: media.width,
    height: media.height,
    title: media.title?.line(200),
    performer: media.performer?.line(200),
    emoji: media.emoji?.line(16),
    address: media.address?.line(200),
    value: media.value,
    latitude: media.latitude,
    longitude: media.longitude,
    url: media.url?.line(500),
    description: media.description?.text(500),
    site: media.siteName?.line(80),
    poll: poll
      ? compact({
          question: poll.question.text(500),
          options: poll.options.map((option) =>
            compact({ text: option.text.line(200), voters: option.voters, chosen: option.chosen ? true : undefined }),
          ),
          total_voters: poll.totalVoters,
          closed: poll.closed ? true : undefined,
          quiz: poll.quiz ? true : undefined,
          multiple_choice: poll.multiple ? true : undefined,
        })
      : undefined,
    view_once: media.selfDestructing ? true : undefined,
    spoiler: media.spoiler ? true : undefined,
    viewable: media.viewable ? true : undefined,
  });
}

export interface MessageViewOptions {
  /** Name the chat on every message (results that span chats). */
  withChat?: boolean;
  /** Cut the text to this many characters (previews). */
  textLimit?: number;
  /** For scanning many messages: the text cut to `BRIEF_TEXT` and only what places the message in its chat. */
  brief?: boolean;
}

/** Characters of text a brief message keeps: enough to tell whether it is worth reading in full. */
export const BRIEF_TEXT = 300;

/** Buttons shown per message. A bot can attach a hundred; past a screenful they only crowd the result. */
const MAX_BUTTONS = 20;

export function messageView(message: RawMessage, options: MessageViewOptions = {}) {
  const { sender, replyTo, forward } = message;
  // In a private chat or a channel the sender is the chat itself; repeating it on every message is noise.
  const namedSender = sender && !message.outgoing && sender.id !== message.chatId ? senderView(sender) : undefined;
  const media = message.media ? mediaView(message.media) : undefined;
  const placed = {
    id: message.id,
    chat: options.withChat && message.chat ? chatView(message.chat) : undefined,
    date: formatDate(message.date),
    out: message.outgoing ? true : undefined,
    from: namedSender,
  };
  if (options.brief) {
    return compact({
      ...placed,
      text: message.text.text(BRIEF_TEXT),
      media: media ? compact({ type: media.type, file_name: media.file_name, view_once: media.view_once, viewable: media.viewable }) : undefined,
      service: message.action,
      reply_to: replyTo ? { id: replyTo.messageId } : undefined,
      topic_id: message.topicId,
      forwarded_from: forward ? compact({ name: forward.from.line(64) }) : undefined,
      pinned: message.pinned ? true : undefined,
      mentions_me: message.mentioned ? true : undefined,
    });
  }
  return compact({
    ...placed,
    text: message.text.text(options.textLimit),
    links: message.links.map((link) => ({ text: link.text.line(80), url: link.url.line(500) })),
    media,
    service: message.action,
    reply_to: replyTo ? compact({ id: replyTo.messageId, quote: replyTo.quote?.text(300) }) : undefined,
    topic_id: message.topicId,
    forwarded_from: forward ? compact({ name: forward.from.line(64), date: formatDate(forward.date) }) : undefined,
    edited: message.editDate ? formatDate(message.editDate) : undefined,
    pinned: message.pinned ? true : undefined,
    mentions_me: message.mentioned ? true : undefined,
    views: message.views,
    reactions: message.reactions.map((reaction) => `${reaction.emoji.line(16)} ${reaction.count}`),
    album: message.groupedId,
    via_bot: message.viaBot,
    link: message.link,
    // Shown so the model knows what the sender offers; nothing here can press one.
    buttons: message.buttons.slice(0, MAX_BUTTONS).map((button) => ({ text: button.text.line(64), ...compact({ url: button.url?.line(500) }) })),
  });
}

export function dialogView(dialog: RawDialog, options: { preview?: boolean } = {}) {
  const last = options.preview !== false ? dialog.lastMessage : null;
  return compact({
    ...chatView(dialog.peer),
    unread: dialog.unreadCount || undefined,
    unread_mentions: dialog.unreadMentions || undefined,
    marked_unread: dialog.markedUnread ? true : undefined,
    muted: dialog.muted === true ? true : undefined,
    pinned: dialog.pinned ? true : undefined,
    archived: dialog.archived ? true : undefined,
    last_message: last ? messageView(last, { textLimit: 200 }) : undefined,
    // Whether the other side has read the account's last message. In a group many people read, so it says little there.
    seen: last?.outgoing && isPersonalChat(dialog.peer) ? dialog.readOutboxMaxId >= last.id : undefined,
    my_draft: dialog.draft?.text.text(300),
  });
}

export function chatInfoView(info: RawChatInfo, dialog: RawDialog | null) {
  return compact({
    ...chatView(info.peer),
    about: info.about?.text(1000),
    members: info.membersCount,
    online: info.onlineCount,
    linked_chat_id: info.linkedChatId,
    slow_mode_seconds: info.slowmodeSeconds,
    pinned_message_id: info.pinnedMessageId,
    can_send_messages: info.canSendMessages,
    admin: info.isAdmin ? true : undefined,
    creator: info.isCreator ? true : undefined,
    blocked: info.isBlocked ? true : undefined,
    common_chats: info.commonChatsCount,
    unread: dialog?.unreadCount || undefined,
    unread_mentions: dialog?.unreadMentions || undefined,
    read_up_to_id: dialog?.readInboxMaxId,
    // The other side's read position, for one-to-one chats only: in a group it is whoever read first.
    seen_up_to_id: dialog && isPersonalChat(info.peer) ? dialog.readOutboxMaxId || undefined : undefined,
    muted: dialog?.muted === true ? true : undefined,
    archived: dialog?.archived ? true : undefined,
    my_draft: dialog?.draft?.text.text(1000),
  });
}

export function topicView(topic: RawTopic) {
  return compact({
    id: topic.id,
    title: topic.title.line(),
    unread: topic.unreadCount || undefined,
    unread_mentions: topic.unreadMentions || undefined,
    closed: topic.closed ? true : undefined,
    pinned: topic.pinned ? true : undefined,
    read_up_to_id: topic.readInboxMaxId,
    last_message: topic.lastMessage ? messageView(topic.lastMessage, { textLimit: 200 }) : undefined,
  });
}
