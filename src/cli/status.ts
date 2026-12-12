import type { Config } from '../config.js';
import { TelegramError, UserInputError, quotedCommand } from '../errors.js';
import { readProfile, resolveCredentials, writeProfile } from '../profile.js';
import { createRuntime } from '../runtime.js';
import { pathExists, removeIfExists } from '../safety/files.js';
import { AccessPolicy } from '../safety/policy.js';
import { createClient } from '../telegram/client.js';
import { translateError } from '../telegram/mtcute-gateway.js';
import { GENERAL_TOPIC } from '../telegram/peers.js';
import { type TelegramService, sends } from '../telegram/service.js';
import type { RawDialog, RawMessage } from '../telegram/types.js';
import { Terminal } from './terminal.js';

/** A check found nothing to try itself on. */
class Skip extends Error {}
/** A check got an answer that may be right and is worth a look. */
class Doubt extends Error {}

/** How long a check of waiting may wait for what it knows is there. It finds it on the first look; this only bounds a broken one. */
const WAIT_CHECK_MS = 3000;
/** Library and server lines on stderr carry the same prefix as the server's own log. */
const log = (message: string) => process.stderr.write(`[mcp-server-tg] ${message}\n`);

const ids = (messages: readonly RawMessage[]): string => messages.map((message) => message.id).join();
const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`;
/** A chat the account can no longer read stays in its chat list. That is the state of the chat and no fault of this server. */
const closed = (error: unknown): boolean => error instanceof TelegramError && (error.kind === 'forbidden' || error.kind === 'not_found');

const REFUSED = 'the chats tried no longer let this account read them';

/**
 * Runs `probe` on the first of up to three chats that lets itself be read. When all of them
 * refuse, that is the state of those chats, so the check is skipped with `refused`.
 */
async function onFirstOpen<T>(candidates: readonly RawDialog[], none: string, probe: (dialog: RawDialog) => Promise<T>, refused = REFUSED): Promise<T> {
  let refusal: unknown;
  for (const dialog of candidates.slice(0, 3)) {
    try {
      return await probe(dialog);
    } catch (error) {
      if (!closed(error)) throw error;
      refusal ??= error;
    }
  }
  throw new Skip(refusal instanceof Error ? `${refused}: ${refusal.message}` : none);
}

/** A check that reads one chat it picked: when that chat refuses, the check is skipped, for that is the chat's state. */
const inOpenChat =
  (probe: () => Promise<string>) =>
  (): Promise<string> =>
    probe().catch((error: unknown) => {
      throw closed(error) && error instanceof Error ? new Skip(`${REFUSED}: ${error.message}`) : error;
    });

/**
 * Whether `id` is still the newest message of a chat. When it is not, a message came or went
 * between two requests, and a comparison of the two says nothing about this server.
 */
async function stillNewest(service: TelegramService, chatId: number, id: number): Promise<boolean> {
  const { dialog } = await service.chat(chatId);
  return dialog?.lastMessage?.id === id;
}

/**
 * Tries the ways the read tools read, against the real account. The code that talks to Telegram
 * cannot be tested offline, so this is its test. Where a second request has to agree with a
 * first one (the next page, the messages after an id), the two are compared, not just counted.
 * Each check answers with counts; no chat name and no message content is printed. Nothing is
 * changed: drafts, sends, read receipts and downloads are never tried. Returns whether every
 * check passed.
 *
 * A comparison can come out wrong once when a message is deleted between its two requests.
 */
export async function checkReading(service: TelegramService, out: (line: string) => void): Promise<boolean> {
  let passed = true;
  const skipped = new Set<string>();
  const check = async (what: string, probe: () => Promise<string>): Promise<void> => {
    try {
      out(`OK    ${what}: ${await probe()}`);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (error instanceof Skip) {
        skipped.add(what);
        out(`SKIP  ${what}: ${reason}`);
      } else if (error instanceof Doubt) out(`WARN  ${what}: ${reason}`);
      else {
        passed = false;
        out(`FAIL  ${what}: ${reason}`);
      }
    }
  };
  const need = <T>(value: T | undefined, missing: string): T => {
    if (value === undefined) throw new Skip(missing);
    return value;
  };

  let visible: RawDialog[] = [];
  await check('chat list', async () => {
    const list = await service.listChats({ unreadOnly: false, archived: false, limit: 100 });
    visible = list.chats;
    return `${list.chats.length} visible of the ${count(list.scanned, 'most recent chat')}`;
  });
  await check('chat list, page by page', async () => {
    const paged: number[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await service.listChats({ unreadOnly: false, archived: false, limit: 5, cursor });
      for (const { peer } of page.chats) {
        // A chat that shows up twice means a page did not continue where the one before it ended.
        if (paged.includes(peer.id)) throw new Error('a later page repeated a chat of an earlier one');
        paged.push(peer.id);
      }
      cursor = page.nextCursor ?? undefined;
      pages++;
    } while (cursor && pages < 4);
    if (pages < 2) throw new Skip('the list fits on one page');
    // A chat that a page left out shows as a difference from the list read in one go. So does a chat that got a message in between.
    const inOneGo = visible.slice(0, paged.length).map(({ peer }) => peer.id);
    if (paged.join() !== inOneGo.join()) {
      throw new Doubt('the pages do not add up to the start of the list read in one go. A new message in between moves a chat and does that; run status again.');
    }
    return `${count(paged.length, 'chat')} over ${count(pages, 'page')}, in the order of the full list`;
  });
  await check('archive', async () => {
    const { chats: archived } = await service.listChats({ unreadOnly: false, archived: true, limit: 5 });
    return `${count(archived.length, 'chat')} listed`;
  });
  const groups = visible.filter(({ peer }) => peer.kind !== 'user' && peer.kind !== 'bot');
  const forum = visible.find(({ peer }) => peer.flags.includes('forum'))?.peer;

  // The newest messages of one chat, oldest first. The checks after this one read the same messages by other routes.
  let page: RawMessage[] = [];
  await check('message history', () =>
    onFirstOpen(
      visible.filter((dialog) => dialog.lastMessage !== null),
      'no visible chat with messages',
      async ({ peer, lastMessage }) => {
        const { messages } = await service.messages({ chat: peer.id, limit: 5 });
        // The newest message read is the one the chat list shows, or one that came after it.
        const wrong =
          messages.length === 0
            ? 'the chat list shows a last message in this chat, but reading it returned none'
            : lastMessage && (messages.at(-1)?.id ?? 0) < lastMessage.id
              ? 'reading the chat did not return the message the chat list shows as its last'
              : null;
        if (wrong !== null) {
          // A message deleted in between changes the chat's last message, and that is no fault of this server.
          if (lastMessage && !(await stillNewest(service, peer.id, lastMessage.id))) throw new Doubt(`${wrong}; the chat changed in between, run status again`);
          throw new Error(wrong);
        }
        page = messages;
        return `${count(messages.length, 'message')} read`;
      },
    ),
  );
  await check('paging back', async () => {
    const newest = need(page.at(-1), 'no message to start from');
    const expected = page.slice(0, -1).slice(-3);
    if (expected.length === 0) throw new Skip('the chat has a single message');
    const { messages } = await service.messages({ chat: newest.chatId, beforeId: newest.id, limit: expected.length });
    if (ids(messages) !== ids(expected)) throw new Error('before_id did not return the messages just below it');
    return `${count(expected.length, 'message')} below the newest, the same as before`;
  });
  await check('reading forward', async () => {
    const oldest = need(page[0], 'no message to start from');
    // Two, not all of them: an answer served from the newest end, and not from the message given, then shows.
    const expected = page.slice(1, 3);
    if (expected.length === 0) throw new Skip('the chat has a single message');
    const { messages } = await service.messages({ chat: oldest.chatId, afterId: oldest.id, limit: expected.length });
    if (ids(messages) !== ids(expected)) throw new Error('after_id did not return the messages just above it');
    return `${count(expected.length, 'message')} above the oldest, the same as before`;
  });
  await check('around a message', async () => {
    const middle = need(page[Math.floor(page.length / 2)], 'no message to start from');
    const { messages } = await service.messages({ chat: middle.chatId, aroundId: middle.id, limit: 3 });
    // With five messages read, the three around the middle one are known. With fewer, only that it is among them.
    const right = page.length === 5 ? ids(messages) === ids(page.slice(1, 4)) : messages.some((message) => message.id === middle.id);
    if (!right) throw new Error('around_id did not return the messages around the one it was given');
    return `${count(messages.length, 'message')} around one`;
  });
  await check('messages by id', async () => {
    const wanted = need(page.at(-1), 'no message to start from');
    const { messages } = await service.messages({ chat: wanted.chatId, ids: [wanted.id], limit: 1 });
    if (ids(messages) !== String(wanted.id)) throw new Error('message_ids did not return the message it was given');
    return 'one message fetched by its id';
  });
  await check('reading up to a date', async () => {
    const middle = need(page[Math.floor(page.length / 2)], 'no message to start from');
    const { messages } = await service.messages({ chat: middle.chatId, until: middle.date, limit: 3 });
    if (messages.some((message) => message.date > middle.date)) throw new Error('until returned messages newer than the date it was given');
    if (messages.length === 0 && page.some((message) => message.date < middle.date)) throw new Error('until returned nothing, although older messages exist');
    return `${count(messages.length, 'message')}, none newer than the date`;
  });

  await check('waiting in a chat', async () => {
    // The newest incoming message read that has a message below it: waiting from that one has to report it at once.
    const at = page.findLastIndex((message, index) => index > 0 && !message.outgoing);
    if (at < 0) throw new Skip('no incoming message above another among the messages read');
    const expected = page.slice(at).filter((message) => !message.outgoing);
    const after = page[at - 1];
    if (!after) throw new Skip('no message to start from');
    const found = await service.waitForMessages({ chat: after.chatId, afterId: after.id, timeoutMs: WAIT_CHECK_MS });
    if (found.kind !== 'chat') throw new Error('waiting in a chat did not answer for that chat');
    if (found.messages.some((message) => message.outgoing)) throw new Error("waiting reported a message of the account's own");
    // A message that arrived in between comes after the ones read, so the start of the answer is known.
    if (ids(found.messages.slice(0, expected.length)) !== ids(expected)) {
      throw new Error('waiting from a message just read did not report the incoming messages above it');
    }
    return `${count(expected.length, 'incoming message')} above a message just read reported at once`;
  });
  await check('waiting across chats', async () => {
    // Without a cursor the first look only takes its bearings; neither look waits.
    const first = await service.waitForMessages({ timeoutMs: 0 });
    if (first.kind !== 'list') throw new Error('waiting across chats did not answer with a list');
    if (first.chats.length > 0) throw new Error('the first look reported chats; it should only take its bearings');
    const second = await service.waitForMessages({ cursor: first.nextCursor, timeoutMs: 0 });
    if (second.kind !== 'list') throw new Error('waiting across chats did not answer with a list');
    return `bearings taken, ${count(second.chats.length, 'chat')} with news on a second look`;
  });

  await check('chat details', () =>
    onFirstOpen(groups.length > 0 ? groups : visible, 'no visible chat', async ({ peer }) => {
      const { info, dialog } = await service.chat(peer.id);
      // The service carries on without the chat's own entry, but save_draft needs it: a chat from the list has one.
      if (dialog?.peer.id !== peer.id) throw new Error('the chat is in the chat list, but its own entry (unread counts, draft) could not be read');
      return info.membersCount === null ? 'read' : `read, ${count(info.membersCount, 'member')}`;
    }),
  );
  await check('unread summary', async () => {
    const unread = await service.unread({ limitChats: 3, perChat: 1, includeMuted: false, includeArchived: false });
    // The summary reports a chat it could not read and carries on. One such chat can be a chat that closed its doors; all of them is a failure.
    const errors = unread.chats.flatMap((chat) => (chat.error === undefined ? [] : [chat.error]));
    const [first] = errors;
    if (first !== undefined && errors.length === unread.chats.length) {
      // Each chat that has unread messages may be one that closed its doors. Read the first again directly: a refusal there is the chat's state.
      const failed = unread.chats.find((chat) => chat.error !== undefined);
      const refused = failed ? await service.messages({ chat: failed.dialog.peer.id, limit: 1 }).then(() => false, closed) : false;
      if (!refused) throw new Error(first);
    }
    if (first !== undefined) throw new Doubt(`${count(errors.length, 'chat')} with unread messages could not be read: ${first}`);
    const silent = unread.chats.some(({ dialog, messages }) => !dialog.peer.flags.includes('forum') && dialog.unreadCount > 0 && messages.length === 0);
    if (silent) throw new Doubt('a chat with unread messages returned none of them. That is right if they were just deleted; run status again.');
    return `${count(unread.totalUnreadChats, 'chat')} with unread messages`;
  });
  await check('chats waiting for an answer', async () => {
    // The person who wrote last in the newest one-to-one chat: from the date of that message on, the chat has to be among those waiting.
    const personal = visible
      .filter(({ peer, lastMessage }) => peer.kind === 'user' && !peer.isSelf && !peer.flags.includes('deleted') && lastMessage?.action === null)
      .sort((a, b) => (b.lastMessage?.date.getTime() ?? 0) - (a.lastMessage?.date.getTime() ?? 0));
    const newest = personal[0];
    const last = need(newest?.lastMessage ?? undefined, 'no visible one-to-one chat with messages');
    const waitingOn = last.outgoing ? 'them' : 'me';
    const chat = need(newest, 'no visible one-to-one chat with messages').peer.id;
    const { chats, truncated } = await service.unanswered({ waitingOn, since: last.date, limit: 10 });
    if (chats.some((found) => found.last.date < last.date)) throw new Error('a chat silent since before the date asked for was listed');
    if (!chats.some((found) => found.dialog.peer.id === chat)) {
      // The scan for chats waiting for an answer reads fewer chats than the chat list: an allowed chat further down is beyond it.
      if (truncated) throw new Skip('the newest one-to-one chat lies beyond the chats this scan reads, or past the ten it lists');
      // A reply from either side in the meantime moves the chat to the other list.
      if (!(await stillNewest(service, chat, last.id))) throw new Doubt('the newest one-to-one chat got a new message in between; run status again');
      throw new Error(`the newest one-to-one chat, where ${waitingOn === 'me' ? 'the other side' : 'the account'} wrote last, was not listed`);
    }
    return `${count(chats.length, 'chat')} waiting on ${waitingOn}, the newest one-to-one chat among them`;
  });

  // A word of a message just read gives the search something it has to find. It goes to Telegram's search and is never printed.
  const sample = page.flatMap((message) => {
    const word = message.text.line(200).match(/\p{L}{4,}/u)?.[0];
    return word ? [{ message, word }] : [];
  })[0];
  const NO_WORD = 'no word in the messages read to search for';
  const NO_HIT = 'Telegram matches whole words, so this can be right; try a search yourself before relying on it';
  await check('search in a chat', async () => {
    const { message, word } = need(sample, NO_WORD);
    const found = await service.search({ chat: message.chatId, query: word, limit: 5 });
    // The message is among the five newest of its chat, so it has to be among the five newest hits.
    if (!found.messages.some((hit) => hit.id === message.id)) {
      throw new Doubt(`searching a chat for a word of a message just read did not return that message. ${NO_HIT}.`);
    }
    return `${count(found.messages.length, 'hit')} for a word of a message just read, that message among them`;
  });
  await check('search across chats', async () => {
    const found = await service.search({ query: need(sample, NO_WORD).word, limit: 5 });
    if (found.messages.length === 0) throw new Doubt(`a word of a message just read was not found in any chat. ${NO_HIT}.`);
    return `${count(found.messages.length, 'hit')} for the same word`;
  });
  await check('pictures', inOpenChat(async () => {
    // View-once media is never marked viewable, so it is never tried here.
    const showable = (message: RawMessage): boolean => message.media?.viewable === true;
    // A picture already seen costs no request to find: the messages just read, then the last message of each chat.
    let picture = [...page, ...visible.flatMap(({ lastMessage }) => (lastMessage ? [lastMessage] : []))].find(showable);
    if (!picture) {
      // Failing that, the newest photo of one of the three most recent chats. Searching has its own check, so a chat that refuses is passed over.
      for (const { peer } of visible.slice(0, 3)) {
        const found = await service.search({ chat: peer.id, query: '', filter: 'photo', limit: 1 }).catch(() => null);
        picture = found?.messages.find(showable);
        if (picture) break;
      }
    }
    const { chatId, id } = need(picture, 'no picture among the latest messages or in the three most recent chats');
    const { image } = await service.image({ chat: chatId, messageId: id });
    return `one ${image.mimeType} of ${image.data.byteLength} bytes fetched`;
  }));
  await check('picture previews', inOpenChat(async () => {
    // The frame of a video, GIF, round video or document. View-once media is never marked viewable, so it is never tried here.
    const previewable = (message: RawMessage): boolean => message.media?.viewable === true && message.media.kind !== 'photo';
    let candidate = [...page, ...visible.flatMap(({ lastMessage }) => (lastMessage ? [lastMessage] : []))].find(previewable);
    if (!candidate) {
      for (const { peer } of visible.slice(0, 3)) {
        const found = await service.search({ chat: peer.id, query: '', filter: 'video', limit: 3 }).catch(() => null);
        candidate = found?.messages.find(previewable);
        if (candidate) break;
      }
    }
    const { chatId, id } = need(candidate, 'no video or document with a preview among the latest messages or in the three most recent chats');
    const { image } = await service.image({ chat: chatId, messageId: id });
    if (!image.preview) throw new Error('the picture of a video or document was not marked as a preview');
    return `one ${image.mimeType} preview of ${image.data.byteLength} bytes fetched`;
  }));
  await check('comments', async () => {
    for (const { peer } of visible.filter((dialog) => dialog.peer.kind === 'channel').slice(0, 3)) {
      try {
        // No discussion group, or one the configuration hides: nothing to try here.
        if ((await service.chat(peer.id)).info.linkedChatId === null) continue;
        const posts = (await service.messages({ chat: peer.id, limit: 3 })).messages.reverse();
        for (const post of posts) {
          let all: RawMessage[];
          try {
            all = (await service.messages({ chat: peer.id, commentsOf: post.id, limit: 6 })).messages;
          } catch (error) {
            // A post without a comment thread: try the next one.
            if (error instanceof UserInputError) continue;
            throw error;
          }
          const newest = all.at(-1);
          if (!newest) continue;
          if (all.length === 1) return 'one comment read under a recent post';
          // Only a page anchored on a comment already read is compared: a comment arriving in between changes the newest end, not what lies below.
          const below = all.slice(-4, -1);
          const older = (await service.messages({ chat: peer.id, commentsOf: post.id, beforeId: newest.id, limit: below.length })).messages;
          if (ids(older) !== ids(below)) throw new Error('before_id did not return the comments just below the newest one read');
          return `${count(all.length, 'comment')} under a recent post, the page below the newest the same as read in one go`;
        }
      } catch (error) {
        // A channel that closed its doors is passed over.
        if (!closed(error)) throw error;
      }
    }
    throw new Skip('no comments under the latest posts of the first three visible channels');
  });
  await check('forum topics', inOpenChat(async () => {
    const chat = need(forum, 'none of the visible chats is a forum group').id;
    const { topics } = await service.topics({ chat, limit: 5 });
    const topic = need(topics[0], 'the forum has no topics');
    const { messages } = await service.messages({ chat, topicId: topic.id, limit: 3 });
    // A topic that holds nothing but the message that opened it reads as empty. Any other has to return its newest message.
    const last = topic.lastMessage;
    if (last && last.id !== topic.id && !messages.some((message) => message.id === last.id)) {
      throw new Error('reading a topic did not return the newest message of that topic');
    }
    // send_message tells a topic from an ordinary message by the message that opened it.
    const opened = topics.find(({ id }) => id !== GENERAL_TOPIC);
    if (opened) {
      const [root] = (await service.messages({ chat, ids: [opened.id], limit: 1 })).messages;
      if (root?.action !== 'topic_created') throw new Error('the message that opens a topic was not recognised as one, so sending into topics would be refused');
    }
    return `${count(topics.length, 'topic')} listed, ${count(messages.length, 'message')} read from one`;
  }));
  await check('scheduled messages', () =>
    // Saved Messages first: reminders wait there.
    onFirstOpen(
      [...visible.filter(({ peer }) => peer.isSelf), ...visible.filter(({ peer }) => !peer.isSelf)],
      'no visible chat',
      async ({ peer }) => {
        const { messages } = await service.listScheduled({ chat: peer.id });
        if (messages.length === 0) throw new Skip('none waiting in the chat checked');
        return `${count(messages.length, 'scheduled message')} listed in one chat`;
      },
      // Telegram shows a channel's scheduled posts only to those who may post there.
      'Telegram does not show the scheduled messages of the chats tried to this account',
    ),
  );
  if (skipped.has('message history')) {
    // Every check that reads messages had nothing to read: a pass would vouch for nothing.
    passed = false;
    out(
      `FAIL  nothing proven: no chat with messages could be read, so no way of reading messages was tried. Either the access rules hide every such chat (compare them with ${quotedCommand('chats')}), or the account has none yet.`,
    );
  }
  return passed;
}

/**
 * Says what each chat named in the configuration points at: a `WARN` for an entry that leads
 * nowhere, a `NOTE` for a username, which names whoever holds it today.
 */
export async function checkChatLists(service: TelegramService, out: (line: string) => void): Promise<void> {
  for (const { variable, entry, peer } of await service.configuredChats()) {
    if (!peer) {
      const effect = variable === 'TELEGRAM_EXCLUDE_CHATS' ? ', so it hides none of them' : '';
      out(`WARN  ${variable}: ${entry} is none of this account's chats${effect}. Compare with ${quotedCommand('chats')}.`);
    } else if (entry.startsWith('@')) {
      out(`NOTE  ${variable}: ${entry} is ${peer.kind} ${peer.id} today. Write ${peer.id} instead to keep it that chat: a username can change hands.`);
    }
  }
}

/**
 * `status`: prints the access rules this configuration gives the agent, then checks the session
 * and the ways of reading against the real account. Apart from the account's own name it prints
 * counts and ids only. Returns the process exit code.
 */
export async function status(config: Config, version: string): Promise<number> {
  const out = (line: string) => process.stdout.write(`${line}\n`);
  const policy = new AccessPolicy(config.policy);
  out(`Profile    ${config.profile} (${config.profileDir})`);
  out(`Read       ${policy.describeReadScope()}`);
  out(`Changes    ${config.capabilities.size > 0 ? [...config.capabilities].join(', ') : 'none (read-only)'}`);
  if (sends(config.capabilities)) {
    out(`Send to    ${policy.describeSendScope()}`);
    out(`Confirm    ${config.confirmSend}`);
    out(`Limits     ${config.sendPerMinute} per minute, ${config.sendPerDay} per day`);
    out(`Delay      ${config.sendDelayMinutes > 0 ? `${config.sendDelayMinutes} minutes in Scheduled Messages before a message goes out` : 'none'}`);
  }
  if (config.capabilities.has('download') || config.capabilities.has('export')) {
    out(`Downloads  ${config.downloadDir} (up to ${config.maxDownloadBytes / 1_048_576} MB per file)`);
  }
  if (config.capabilities.has('upload')) out(`Uploads    ${config.uploadDir} (only files in here, up to ${config.maxUploadBytes / 1_048_576} MB per file)`);
  out(`Audit log  ${config.auditFile ?? 'off'}`);
  if (config.proxy) out('Proxy      configured');

  const { gateway, service } = createRuntime(config, version, log);
  if (!gateway || !service) {
    out(`NOT SET UP  no API credentials yet. Run ${quotedCommand('login')}.`);
    return 1;
  }
  try {
    const me = await service.me();
    out(`OK    logged in as ${me.name.line()}${me.usernames[0] ? ` (@${me.usernames[0]})` : ''}, id ${me.id}`);
    const passed = await checkReading(service, out);
    await checkChatLists(service, out);
    return passed ? 0 : 1;
  } catch (error) {
    out(`FAIL  ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  } finally {
    await gateway.close();
  }
}

/**
 * `chats [text]`: prints the id of every chat of the account, for the chat lists in the
 * configuration. The ids come from here and not from the agent, so a chat can be excluded
 * without having gone through the model. It writes to a terminal only, which keeps the list out
 * of a pipe. An agent that can open a terminal of its own can still run it, like any other
 * program of the user.
 */
export async function chats(config: Config, version: string): Promise<number> {
  if (!process.stdout.isTTY) {
    throw new Error('chats prints the titles of all your chats, so it only writes to an interactive terminal. Run it yourself in a terminal window.');
  }
  const out = (line: string) => process.stdout.write(`${line}\n`);
  const { gateway } = createRuntime(config, version, log);
  if (!gateway) {
    out(`NOT SET UP  no API credentials yet. Run ${quotedCommand('login')}.`);
    return 1;
  }
  try {
    const wanted = config.query?.normalize('NFKC').toLowerCase().replace(/^@/, '');
    const rows = (await gateway.dialogs({ archived: 'all', pinned: 'include', limit: 5000 }))
      .map(({ peer }) => ({ id: String(peer.id), kind: peer.isSelf ? 'saved' : peer.kind, username: peer.usernames[0] ? `@${peer.usernames[0]}` : '', title: peer.name.line() }))
      // An id finds its chat too, to check what an entry of the chat lists points at.
      .filter((row) => !wanted || row.id === wanted || row.title.normalize('NFKC').toLowerCase().includes(wanted) || row.username.includes(wanted));
    const width = (key: 'id' | 'kind' | 'username') => Math.max(key.length, ...rows.map((row) => row[key].length));
    const [id, kind, username] = [width('id'), width('kind'), width('username')];
    out(`${'ID'.padEnd(id)}  ${'KIND'.padEnd(kind)}  ${'USERNAME'.padEnd(username)}  TITLE`);
    for (const row of rows) out(`${row.id.padEnd(id)}  ${row.kind.padEnd(kind)}  ${row.username.padEnd(username)}  ${row.title}`);
    out(`${rows.length} ${rows.length === 1 ? 'chat' : 'chats'}. Use the ID in TELEGRAM_CHATS, TELEGRAM_EXCLUDE_CHATS and TELEGRAM_SEND_CHATS.`);
    return 0;
  } finally {
    await gateway.close();
  }
}

/**
 * `logout`: ends the session at Telegram, then deletes it locally. API credentials stay for the
 * next login. The local session is deleted whatever Telegram answers; the exit code is 0 only
 * when Telegram ended the session or there was none.
 */
export async function logout(config: Config, version: string): Promise<number> {
  const terminal = new Terminal();
  const credentials = resolveCredentials(config);
  const REMOVE_BY_HAND = 'Remove "mcp-server-tg" yourself in Telegram -> Settings -> Devices.';
  let ended = true;
  if (credentials && pathExists(config.sessionFile)) {
    const client = createClient({ ...credentials, sessionFile: config.sessionFile, version, proxy: config.proxy, logLevel: config.logLevel });
    try {
      // Offline or behind a dead proxy the request would otherwise wait for ever, and the session would never be deleted.
      await client.withParams({ timeout: config.callTimeoutMs }).logOut();
      terminal.say('Telegram ended the session.');
    } catch (error) {
      const translated = translateError(error, (detail) => terminal.say(detail));
      if (translated.kind === 'not_logged_in') {
        terminal.say('Telegram had already ended the session.');
      } else {
        ended = false;
        const unreachable = translated.kind === 'timeout' || translated.kind === 'network';
        terminal.say(unreachable ? `Could not reach Telegram to end the session (${translated.message})` : `Telegram did not confirm the logout (${translated.message})`);
        terminal.say(REMOVE_BY_HAND);
      }
    } finally {
      await client.destroy().catch(() => undefined);
    }
  } else if (pathExists(config.sessionFile)) {
    // Deleting the file alone leaves the device signed in on Telegram's side.
    ended = false;
    terminal.say(`Without API credentials Telegram cannot be told to end the session. ${REMOVE_BY_HAND}`);
  }

  let removed = false;
  for (const suffix of ['', '-wal', '-shm']) removed = removeIfExists(`${config.sessionFile}${suffix}`) || removed;
  const profile = readProfile(config.profileFile);
  if (profile?.account) writeProfile(config.profileFile, { ...profile, account: null });
  terminal.say(removed ? `Deleted the local session in ${config.profileDir}. The API credentials are kept for the next login.` : 'There was no local session.');
  return ended ? 0 : 1;
}
