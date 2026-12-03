import type { Config } from '../config.js';
import { COMMAND, TelegramError } from '../errors.js';
import { readProfile, resolveCredentials, writeProfile } from '../profile.js';
import { createRuntime } from '../runtime.js';
import { pathExists, removeIfExists } from '../safety/files.js';
import { AccessPolicy } from '../safety/policy.js';
import { createClient } from '../telegram/client.js';
import { translateError } from '../telegram/mtcute-gateway.js';
import { GENERAL_TOPIC, type TelegramService } from '../telegram/service.js';
import type { RawDialog, RawMessage } from '../telegram/types.js';
import { Terminal } from './terminal.js';

/** A check found nothing to try itself on. */
class Skip extends Error {}
/** A check got an answer that may be right and is worth a look. */
class Doubt extends Error {}

const ids = (messages: readonly RawMessage[]): string => messages.map((message) => message.id).join();
const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`;
/** A chat the account can no longer read stays in its chat list. That is the state of the chat and no fault of this server. */
const closed = (error: unknown): boolean => error instanceof TelegramError && (error.kind === 'forbidden' || error.kind === 'not_found');

/** Runs `probe` on the first of up to three chats that lets itself be read. */
async function onFirstOpen<T>(candidates: readonly RawDialog[], none: string, probe: (dialog: RawDialog) => Promise<T>): Promise<T> {
  let refusal: unknown;
  for (const dialog of candidates.slice(0, 3)) {
    try {
      return await probe(dialog);
    } catch (error) {
      if (!closed(error)) throw error;
      refusal ??= error;
    }
  }
  throw refusal ?? new Skip(none);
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
  const check = async (what: string, probe: () => Promise<string>): Promise<void> => {
    try {
      out(`OK    ${what}: ${await probe()}`);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (error instanceof Skip) out(`SKIP  ${what}: ${reason}`);
      else if (error instanceof Doubt) out(`WARN  ${what}: ${reason}`);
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
        if (messages.length === 0) throw new Error('the chat list shows a last message in this chat, but reading it returned none');
        // The newest message read is the one the chat list shows, or one that came after it.
        if (lastMessage && (messages.at(-1)?.id ?? 0) < lastMessage.id) {
          throw new Error('reading the chat did not return the message the chat list shows as its last');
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

  await check('chat details', () =>
    onFirstOpen(groups.length > 0 ? groups : visible, 'no visible chat', async ({ peer }) => {
      const { info } = await service.chat(peer.id);
      return info.membersCount === null ? 'read' : `read, ${count(info.membersCount, 'member')}`;
    }),
  );
  await check('unread summary', async () => {
    const unread = await service.unread({ limitChats: 3, perChat: 1, includeMuted: false, includeArchived: false });
    // The summary reports a chat it could not read and carries on. One such chat can be a chat that closed its doors; all of them is a failure.
    const errors = unread.chats.flatMap((chat) => (chat.error === undefined ? [] : [chat.error]));
    const [first] = errors;
    if (first !== undefined && errors.length === unread.chats.length) throw new Error(first);
    if (first !== undefined) throw new Doubt(`${count(errors.length, 'chat')} with unread messages could not be read: ${first}`);
    const silent = unread.chats.some(({ dialog, messages }) => !dialog.peer.flags.includes('forum') && dialog.unreadCount > 0 && messages.length === 0);
    if (silent) throw new Doubt('a chat with unread messages returned none of them. That is right if they were just deleted; run status again.');
    return `${count(unread.totalUnreadChats, 'chat')} with unread messages`;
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
  await check('pictures', async () => {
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
  });
  await check('forum topics', async () => {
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
  });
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
      out(`WARN  ${variable}: ${entry} is none of this account's chats${effect}. Compare with \`${COMMAND} chats\`.`);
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
  if (config.capabilities.has('send')) {
    out(`Send to    ${policy.describeSendScope()}`);
    out(`Confirm    ${config.confirmSend}`);
    out(`Limits     ${config.sendPerMinute} per minute, ${config.sendPerDay} per day`);
  }
  if (config.capabilities.has('download')) out(`Downloads  ${config.downloadDir} (up to ${config.maxDownloadBytes / 1_048_576} MB per file)`);
  out(`Audit log  ${config.auditFile ?? 'off'}`);
  if (config.proxy) out('Proxy      configured');

  const { gateway, service } = createRuntime(config, version, (message) => process.stderr.write(`${message}\n`));
  if (!gateway || !service) {
    out(`NOT SET UP  no API credentials yet. Run \`${COMMAND} login\`.`);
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
  const { gateway } = createRuntime(config, version, (message) => process.stderr.write(`${message}\n`));
  if (!gateway) {
    out(`NOT SET UP  no API credentials yet. Run \`${COMMAND} login\`.`);
    return 1;
  }
  try {
    const wanted = config.query?.normalize('NFKC').toLowerCase().replace(/^@/, '');
    const rows = (await gateway.dialogs({ archived: 'all', pinned: 'include', limit: 5000 }))
      .map(({ peer }) => ({ id: String(peer.id), kind: peer.isSelf ? 'saved' : peer.kind, username: peer.usernames[0] ? `@${peer.usernames[0]}` : '', title: peer.name.line() }))
      .filter((row) => !wanted || row.title.normalize('NFKC').toLowerCase().includes(wanted) || row.username.includes(wanted));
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

/** `logout`: ends the session at Telegram, then deletes it locally. API credentials stay for the next login. */
export async function logout(config: Config, version: string): Promise<void> {
  const terminal = new Terminal();
  const credentials = resolveCredentials(config);
  const REMOVE_BY_HAND = 'Remove "mcp-server-telegram" yourself in Telegram -> Settings -> Devices.';
  if (credentials && pathExists(config.sessionFile)) {
    const client = createClient({ ...credentials, sessionFile: config.sessionFile, version, proxy: config.proxy, logLevel: config.logLevel });
    try {
      await client.logOut();
      terminal.say('Telegram ended the session.');
    } catch (error) {
      terminal.say(`Telegram did not confirm the logout (${translateError(error, (detail) => terminal.say(detail)).message})`);
      terminal.say(REMOVE_BY_HAND);
    } finally {
      await client.destroy().catch(() => undefined);
    }
  } else if (pathExists(config.sessionFile)) {
    // Deleting the file alone leaves the device signed in on Telegram's side.
    terminal.say(`Without API credentials Telegram cannot be told to end the session. ${REMOVE_BY_HAND}`);
  }

  let removed = false;
  for (const suffix of ['', '-wal', '-shm']) removed = removeIfExists(`${config.sessionFile}${suffix}`) || removed;
  const profile = readProfile(config.profileFile);
  if (profile?.account) writeProfile(config.profileFile, { ...profile, account: null });
  terminal.say(removed ? `Deleted the local session in ${config.profileDir}. The API credentials are kept for the next login.` : 'There was no local session.');
}
