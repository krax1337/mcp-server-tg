import { afterEach, describe, expect, it } from 'vitest';
import { chats, checkChatLists, checkReading } from '../src/cli/status.js';
import type { FakeTelegram } from './fake-telegram.js';
import { IDS, INJECTION, LOGIN_CODE_TEXT, extraChat } from './fixtures.js';
import { type Harness, type HarnessOptions, connect } from './harness.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

/** Runs the read checks of `status` over the fake account and returns what they print. */
async function run(options: HarnessOptions = {}, prepare?: (fake: FakeTelegram) => void): Promise<{ passed: boolean; lines: string[] }> {
  h = await connect(options);
  if (!h.service) throw new Error('the harness has no service');
  prepare?.(h.fake);
  const lines: string[] = [];
  const passed = await checkReading(h.service, (line) => lines.push(line));
  return { passed, lines };
}

const starting = (lines: string[], level: string): string[] => lines.filter((line) => line.startsWith(level));
const FLOOD = 'Telegram rate limit: wait 60 s before calling this again. Do not retry sooner.';

describe('status: the ways of reading', () => {
  it('tries each of them and says what it found', async () => {
    const { passed, lines } = await run();
    expect(lines).toEqual([
      'OK    chat list: 8 visible of the 9 most recent chats',
      'OK    chat list, page by page: 8 chats over 2 pages, in the order of the full list',
      'OK    archive: 1 chat listed',
      'OK    message history: 5 messages read',
      'OK    paging back: 3 messages below the newest, the same as before',
      'OK    reading forward: 2 messages above the oldest, the same as before',
      'OK    around a message: 3 messages around one',
      'OK    messages by id: one message fetched by its id',
      'OK    reading up to a date: 3 messages, none newer than the date',
      'OK    chat details: read, 42 members',
      'OK    unread summary: 3 chats with unread messages',
      'OK    search in a chat: 2 hits for a word of a message just read, that message among them',
      'OK    search across chats: 2 hits for the same word',
      'OK    pictures: one image/jpeg of 13 bytes fetched',
      'OK    forum topics: 2 topics listed, 3 messages read from one',
    ]);
    expect(passed).toBe(true);
  });

  it('prints counts only: no chat name, no message text, not the word it searched for', async () => {
    const printed = (await run()).lines.join('\n');
    for (const secret of ['Alice', 'Team', 'Family', 'deploy', 'Headline', LOGIN_CODE_TEXT, INJECTION]) expect(printed).not.toContain(secret);
  });

  it('reports a way of reading that fails, goes on with the others, and does not pass', async () => {
    const { passed, lines } = await run({}, (fake) => fake.flooded.add('history'));
    expect(passed).toBe(false);
    // The unread summary reads history too, and carries on past a chat it cannot read: here that counts.
    expect(starting(lines, 'FAIL')).toEqual([`FAIL  message history: ${FLOOD}`, `FAIL  unread summary: ${FLOOD}`, `FAIL  forum topics: ${FLOOD}`]);
    expect(starting(lines, 'OK').map((line) => line.slice(6).split(':')[0])).toEqual(['chat list', 'chat list, page by page', 'archive', 'chat details', 'pictures']);
  });

  // Ways the code that talks to Telegram could be wrong and still answer, each with the check that has to notice. A count alone would not.
  const broken: [what: string, breakIt: (fake: FakeTelegram) => void, failures: string[]][] = [
    [
      'reading a chat returns nothing',
      (fake) => {
        fake.history = async () => [];
      },
      ['FAIL  message history: the chat list shows a last message in this chat, but reading it returned none'],
    ],
    [
      'reading a chat leaves out its newest message',
      (fake) => {
        const history = fake.history.bind(fake);
        fake.history = async (chatId, query) => (await history(chatId, query)).slice(1);
      },
      ['FAIL  message history: reading the chat did not return the message the chat list shows as its last'],
    ],
    [
      'the message to read back from is dropped',
      (fake) => {
        const history = fake.history.bind(fake);
        fake.history = (chatId, query) => history(chatId, query.addOffset === undefined && query.offsetDate === undefined ? { ...query, offsetId: undefined } : query);
      },
      ['FAIL  paging back: before_id did not return the messages just below it'],
    ],
    [
      'the shift of the window is dropped',
      (fake) => {
        const history = fake.history.bind(fake);
        fake.history = (chatId, query) => history(chatId, { ...query, addOffset: undefined });
      },
      ['FAIL  reading forward: after_id did not return the messages just above it', 'FAIL  around a message: around_id did not return the messages around the one it was given'],
    ],
    [
      'reading starts at the newest end, whatever message it was given',
      (fake) => {
        const history = fake.history.bind(fake);
        fake.history = (chatId, query) => history(chatId, (query.addOffset ?? 0) < 0 ? { limit: query.limit } : query);
      },
      ['FAIL  reading forward: after_id did not return the messages just above it', 'FAIL  around a message: around_id did not return the messages around the one it was given'],
    ],
    [
      'the date to read up to is dropped',
      (fake) => {
        const history = fake.history.bind(fake);
        fake.history = (chatId, query) => history(chatId, { ...query, offsetDate: undefined });
      },
      ['FAIL  reading up to a date: until returned messages newer than the date it was given'],
    ],
    [
      'the place to continue the chat list from is dropped',
      (fake) => {
        const dialogs = fake.dialogs.bind(fake);
        fake.dialogs = (query) => dialogs({ ...query, offset: undefined });
      },
      ['FAIL  chat list, page by page: a later page repeated a chat of an earlier one'],
    ],
    [
      'a topic is read without its newest message',
      (fake) => {
        // The topic list says General ends on a message that reading General does not return.
        fake.topicOf(IDS.team, 1).lastMessage = fake.own(IDS.team, 7);
      },
      ['FAIL  forum topics: reading a topic did not return the newest message of that topic'],
    ],
    [
      'the message that opens a topic is not marked as one',
      (fake) => {
        fake.own(IDS.team, 3).action = null;
      },
      ['FAIL  forum topics: the message that opens a topic was not recognised as one, so sending into topics would be refused'],
    ],
  ];
  it.each(broken)('fails when %s', async (_what, breakIt, failures) => {
    const { passed, lines } = await run({}, breakIt);
    expect(starting(lines, 'FAIL')).toEqual(failures);
    expect(passed).toBe(false);
  });

  it('accepts a topic that ends on the newest message it returns', async () => {
    const { passed, lines } = await run({}, (fake) => {
      fake.topicOf(IDS.team, 1).lastMessage = fake.own(IDS.team, 8);
    });
    expect(lines.at(-1)).toBe('OK    forum topics: 2 topics listed, 3 messages read from one');
    expect(passed).toBe(true);
  });

  it('moves on to the next chat when the first one can no longer be read', async () => {
    // The account was removed from the group; it is still in the chat list.
    const { passed, lines } = await run({}, (fake) => {
      const history = fake.history.bind(fake);
      fake.history = (chatId, query) => (chatId === IDS.team && query.topicId === undefined ? fake.refuse() : history(chatId, query));
    });
    expect(lines).toContain('OK    message history: 5 messages read');
    // It has unread messages, and the summary could read the other two chats that do.
    expect(starting(lines, 'WARN')).toEqual([
      'WARN  unread summary: 1 chat with unread messages could not be read: The account has no access to this channel or group (private, or it was removed from it). (CHANNEL_PRIVATE)',
    ]);
    expect(passed).toBe(true);
  });

  it('skips what the visible chats give it nothing to try on', async () => {
    const { passed, lines } = await run({ env: { TELEGRAM_CHATS: String(IDS.bob) } });
    expect(lines).toEqual([
      'OK    chat list: 1 visible of the 9 most recent chats',
      'SKIP  chat list, page by page: the list fits on one page',
      'OK    archive: 0 chats listed',
      'OK    message history: 2 messages read',
      'OK    paging back: 1 message below the newest, the same as before',
      'OK    reading forward: 1 message above the oldest, the same as before',
      'OK    around a message: 2 messages around one',
      'OK    messages by id: one message fetched by its id',
      'OK    reading up to a date: 1 message, none newer than the date',
      'OK    chat details: read',
      'OK    unread summary: 0 chats with unread messages',
      'OK    search in a chat: 1 hit for a word of a message just read, that message among them',
      'OK    search across chats: 1 hit for the same word',
      'SKIP  pictures: no picture among the latest messages or in the three most recent chats',
      'SKIP  forum topics: none of the visible chats is a forum group',
    ]);
    expect(passed).toBe(true);
  });

  it('raises a doubt, not a failure, when a search finds nothing', async () => {
    // Cleaned, the word reads "paypal". The search knows it only with the zero-width space inside.
    const { passed, lines } = await run({ env: { TELEGRAM_CHATS: '2600' }, extraChats: [extraChat(2600, 'Zed', ['pay\u200Bpal invoice'])] });
    const doubt = 'Telegram matches whole words, so this can be right; try a search yourself before relying on it.';
    expect(starting(lines, 'WARN')).toEqual([
      `WARN  search in a chat: searching a chat for a word of a message just read did not return that message. ${doubt}`,
      `WARN  search across chats: a word of a message just read was not found in any chat. ${doubt}`,
    ]);
    expect(passed).toBe(true);
  });

  it('raises a doubt when the pages of the chat list leave a chat out', async () => {
    const { passed, lines } = await run({}, (fake) => {
      const dialogs = fake.dialogs.bind(fake);
      fake.dialogs = async (query) => (await dialogs(query)).slice(query.offset ? 1 : 0);
    });
    expect(starting(lines, 'WARN')).toEqual([
      'WARN  chat list, page by page: the pages do not add up to the start of the list read in one go. A new message in between moves a chat and does that; run status again.',
    ]);
    expect(passed).toBe(true);
  });
});

describe('status: the chats the configuration names', () => {
  it('names an entry that leads nowhere, and says which chat a username is today', async () => {
    // 3001 is the family group without its minus sign. @open_channel is a public channel the account never joined.
    h = await connect({ env: { TELEGRAM_EXCLUDE_CHATS: '3001, 2100', TELEGRAM_CHATS: `me, @alice_k, @open_channel, @nobody_here, ${IDS.team}` } });
    if (!h.service) throw new Error('the harness has no service');
    const lines: string[] = [];
    await checkChatLists(h.service, (line) => lines.push(line));
    expect(lines).toEqual([
      "WARN  TELEGRAM_EXCLUDE_CHATS: 3001 is none of this account's chats, so it hides none of them. Compare with `mcp-server-telegram chats`.",
      'NOTE  TELEGRAM_CHATS: @alice_k is user 2001 today. Write 2001 instead to keep it that chat: a username can change hands.',
      'NOTE  TELEGRAM_CHATS: @open_channel is channel -1005002000002 today. Write -1005002000002 instead to keep it that chat: a username can change hands.',
      "WARN  TELEGRAM_CHATS: @nobody_here is none of this account's chats. Compare with `mcp-server-telegram chats`.",
    ]);
  });
});

describe('chats', () => {
  it('writes the chat titles to a terminal only, so they do not end up in a pipe', async () => {
    h = await connect();
    // Under a test runner, as under an agent's shell tool, stdout is a pipe.
    await expect(chats(h.config, '0.0.0-test')).rejects.toThrow('only writes to an interactive terminal');
  });
});
