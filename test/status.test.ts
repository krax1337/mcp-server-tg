import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chats, checkChatLists, checkReading, logout } from '../src/cli/status.js';
import { loadConfig } from '../src/config.js';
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
      'OK    waiting in a chat: 1 incoming message above a message just read reported at once',
      'OK    waiting across chats: bearings taken, 0 chats with news on a second look',
      'OK    chat details: read, 42 members',
      'OK    unread summary: 3 chats with unread messages',
      'OK    chats waiting for an answer: 1 chat waiting on me, the newest one-to-one chat among them',
      'OK    search in a chat: 2 hits for a word of a message just read, that message among them',
      'OK    search across chats: 2 hits for the same word',
      'OK    pictures: one image/jpeg of 13 bytes fetched',
      'SKIP  picture previews: no video or document with a preview among the latest messages or in the three most recent chats',
      'SKIP  comments: no comments under the latest posts of the first three visible channels',
      'OK    forum topics: 2 topics listed, 3 messages read from one',
      'SKIP  scheduled messages: none waiting in the chat checked',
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
    expect(starting(lines, 'FAIL')).toEqual([`FAIL  message history: ${FLOOD}`, `FAIL  unread summary: ${FLOOD}`, `FAIL  comments: ${FLOOD}`, `FAIL  forum topics: ${FLOOD}`]);
    expect(starting(lines, 'OK').map((line) => line.slice(6).split(':')[0])).toEqual([
      'chat list',
      'chat list, page by page',
      'archive',
      'waiting across chats',
      'chat details',
      'chats waiting for an answer',
      'pictures',
    ]);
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
      [
        'FAIL  reading forward: after_id did not return the messages just above it',
        'FAIL  around a message: around_id did not return the messages around the one it was given',
        'FAIL  waiting in a chat: waiting from a message just read did not report the incoming messages above it',
      ],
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
      "a chat's own entry cannot be read",
      (fake) => {
        fake.peerDialog = () => fake.refuse();
      },
      ['FAIL  chat details: the chat is in the chat list, but its own entry (unread counts, draft) could not be read'],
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

  /** Post 11 of Daily News is discussed in the Deploys topic of Team (messages 3, 4, 6, 7); the newest post, 12, has no thread. */
  const comments = (fake: FakeTelegram): void => {
    fake.discussions.set(`${IDS.news}:11`, { chatId: IDS.team, rootId: 3 });
  };
  const OK_COMMENTS = 'OK    comments: 4 comments under a recent post, the page below the newest the same as read in one go';

  it('moves past a post without a thread, then reads the page below the newest comment', async () => {
    const { passed, lines } = await run({}, comments);
    expect(lines).toContain(OK_COMMENTS);
    expect(passed).toBe(true);
  });

  it('does not fail when a comment arrives between its two reads', async () => {
    const { lines } = await run({}, (fake) => {
      comments(fake);
      const history = fake.history.bind(fake);
      let arrived = false;
      fake.history = async (chatId, query) => {
        const page = await history(chatId, query);
        if (chatId === IDS.team && query.topicId === 3 && !arrived) {
          arrived = true;
          await fake.sendText(IDS.team, 'late comment', { topicId: 3 });
        }
        return page;
      };
    });
    expect(lines).toContain(OK_COMMENTS);
  });

  it('fails when the place to page comments back from is dropped', async () => {
    const { passed, lines } = await run({}, (fake) => {
      comments(fake);
      const history = fake.history.bind(fake);
      fake.history = (chatId, query) => history(chatId, query.topicId === undefined ? query : { ...query, offsetId: undefined });
    });
    expect(starting(lines, 'FAIL')).toEqual(['FAIL  comments: before_id did not return the comments just below the newest one read']);
    expect(passed).toBe(false);
  });

  it('fetches the preview of a video and checks that it is marked as one', async () => {
    const { passed, lines } = await run({}, (fake) => {
      fake.own(IDS.alice, 106).media = { kind: 'video', selfDestructing: false, spoiler: false, downloadable: true, viewable: true };
    });
    expect(lines).toContain('OK    picture previews: one image/jpeg preview of 13 bytes fetched');
    expect(passed).toBe(true);
  });

  it('accepts a topic that ends on the newest message it returns', async () => {
    const { passed, lines } = await run({}, (fake) => {
      fake.topicOf(IDS.team, 1).lastMessage = fake.own(IDS.team, 8);
    });
    expect(lines).toContain('OK    forum topics: 2 topics listed, 3 messages read from one');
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
      'SKIP  waiting in a chat: no incoming message above another among the messages read',
      'OK    waiting across chats: bearings taken, 0 chats with news on a second look',
      'OK    chat details: read',
      'OK    unread summary: 0 chats with unread messages',
      'OK    chats waiting for an answer: 1 chat waiting on them, the newest one-to-one chat among them',
      'OK    search in a chat: 1 hit for a word of a message just read, that message among them',
      'OK    search across chats: 1 hit for the same word',
      'SKIP  pictures: no picture among the latest messages or in the three most recent chats',
      'SKIP  picture previews: no video or document with a preview among the latest messages or in the three most recent chats',
      'SKIP  comments: no comments under the latest posts of the first three visible channels',
      'SKIP  forum topics: none of the visible chats is a forum group',
      'SKIP  scheduled messages: none waiting in the chat checked',
    ]);
    expect(passed).toBe(true);
  });

  it('does not pass when no visible chat could be read, since then it proved nothing', async () => {
    const { passed, lines } = await run({ env: { TELEGRAM_CHATS: '2600' }, extraChats: [extraChat(2600, 'Zed', [])] });
    expect(lines).toContain('SKIP  message history: no visible chat with messages');
    expect(lines.at(-1)).toBe(
      'FAIL  nothing proven: no chat with messages could be read, so no way of reading messages was tried. Either the access rules hide every such chat (compare them with `mcp-server-tg chats`), or the account has none yet.',
    );
    expect(passed).toBe(false);
  });

  it('reports the incoming message waited for in a chat, also when the account wrote after it', async () => {
    const { passed, lines } = await run({}, (fake) => {
      void fake.sendText(IDS.alice, 'own reply', {});
    });
    expect(lines).toContain('OK    waiting in a chat: 1 incoming message above a message just read reported at once');
    expect(passed).toBe(true);
  });

  it('fails when the newest one-to-one chat is missing from the chats waiting for an answer, or an older one is there', async () => {
    h = await connect();
    const { service } = h;
    if (!service) throw new Error('the harness has no service');
    const unanswered = service.unanswered.bind(service);
    const lines: string[] = [];
    service.unanswered = async (input) => ({ ...(await unanswered(input)), chats: [] });
    expect(await checkReading(service, (line) => lines.push(line))).toBe(false);
    service.unanswered = async (input) => unanswered({ ...input, since: new Date(0) });
    expect(await checkReading(service, (line) => lines.push(line))).toBe(false);
    expect(starting(lines, 'FAIL')).toEqual([
      'FAIL  chats waiting for an answer: the newest one-to-one chat, where the other side wrote last, was not listed',
      'FAIL  chats waiting for an answer: a chat silent since before the date asked for was listed',
    ]);
  });

  it('raises a doubt, not a failure, when the newest one-to-one chat changes sides during the run, and skips a chat beyond the scan', async () => {
    h = await connect();
    const { service, fake } = h;
    if (!service) throw new Error('the harness has no service');
    const unanswered = service.unanswered.bind(service);
    const lines: string[] = [];
    // The owner answers from the phone while status runs.
    service.unanswered = async (input) => {
      const found = await unanswered(input);
      for (const { dialog } of found.chats) await fake.sendText(dialog.peer.id, 'answered meanwhile', {});
      return { ...found, chats: [] };
    };
    expect(await checkReading(service, (line) => lines.push(line))).toBe(true);
    // An allowed chat further down the list than the scan reads.
    service.unanswered = async (input) => ({ ...(await unanswered(input)), chats: [], truncated: true });
    expect(await checkReading(service, (line) => lines.push(line))).toBe(true);
    expect(lines.filter((line) => line.includes('chats waiting for an answer'))).toEqual([
      'WARN  chats waiting for an answer: the newest one-to-one chat got a new message in between; run status again',
      'SKIP  chats waiting for an answer: the newest one-to-one chat lies beyond the chats this scan reads, or past the ten it lists',
    ]);
  });

  it('raises a doubt, not a failure, when the chat read changes between the chat list and the read', async () => {
    const { passed, lines } = await run({}, (fake) => {
      const history = fake.history.bind(fake);
      let changed = false;
      fake.history = async (chatId, query) => {
        if (changed) return history(chatId, query);
        changed = true;
        // Everything in the chat is deleted, and a new message arrives.
        await fake.sendText(chatId, 'new', {});
        return [];
      };
    });
    expect(lines).toContain('WARN  message history: the chat list shows a last message in this chat, but reading it returned none; the chat changed in between, run status again');
    expect(starting(lines, 'FAIL')).toEqual([]);
    expect(passed).toBe(true);
  });

  it('skips, and does not fail, when the only chats there are to read no longer let the account in', async () => {
    const { passed, lines } = await run({ env: { TELEGRAM_CHATS: String(IDS.team) } }, (fake) => {
      fake.history = () => fake.refuse();
    });
    const refusal = 'The account has no access to this channel or group (private, or it was removed from it). (CHANNEL_PRIVATE)';
    expect(lines).toContain(`SKIP  message history: the chats tried no longer let this account read them: ${refusal}`);
    expect(lines).toContain(`WARN  unread summary: 1 chat with unread messages could not be read: ${refusal}`);
    // Only the closing line fails: nothing was read, so nothing was proven.
    expect(starting(lines, 'FAIL').map((line) => line.split(':')[0])).toEqual(['FAIL  nothing proven']);
    expect(passed).toBe(false);
  });

  it("fails when waiting in a chat reports a message of the account's own", async () => {
    h = await connect();
    const { service } = h;
    if (!service) throw new Error('the harness has no service');
    const wait = service.waitForMessages.bind(service);
    service.waitForMessages = async (input) => {
      const found = await wait(input);
      const [first] = found.kind === 'chat' ? found.messages : [];
      return found.kind === 'chat' && first ? { ...found, messages: [...found.messages, { ...first, id: first.id + 1000, outgoing: true }] } : found;
    };
    const lines: string[] = [];
    expect(await checkReading(service, (line) => lines.push(line))).toBe(false);
    expect(starting(lines, 'FAIL')).toEqual(["FAIL  waiting in a chat: waiting reported a message of the account's own"]);
  });

  it('lists the scheduled messages of Saved Messages first', async () => {
    const { passed, lines } = await run({}, (fake) => {
      void fake.sendText(IDS.me, 'reminder', { schedule: new Date('2026-12-04T09:00:00Z') });
    });
    expect(lines).toContain('OK    scheduled messages: 1 scheduled message listed in one chat');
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
      "WARN  TELEGRAM_EXCLUDE_CHATS: 3001 is none of this account's chats, so it hides none of them. Compare with `mcp-server-tg chats`.",
      'NOTE  TELEGRAM_CHATS: @alice_k is user 2001 today. Write 2001 instead to keep it that chat: a username can change hands.',
      'NOTE  TELEGRAM_CHATS: @open_channel is channel -1005002000002 today. Write -1005002000002 instead to keep it that chat: a username can change hands.',
      "WARN  TELEGRAM_CHATS: @nobody_here is none of this account's chats. Compare with `mcp-server-tg chats`.",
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

describe('logout', () => {
  it('deletes a session it cannot end at Telegram, says so, and does not report success', async () => {
    const home = mkdtempSync(join(tmpdir(), 'tgmcp-'));
    const said = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      // No API credentials anywhere, so nothing is sent to Telegram.
      const config = loadConfig(['logout'], { TELEGRAM_MCP_HOME: home });
      expect(await logout(config, '0.0.0-test')).toBe(0);
      mkdirSync(config.profileDir, { recursive: true, mode: 0o700 });
      for (const suffix of ['', '-wal']) writeFileSync(`${config.sessionFile}${suffix}`, '', { mode: 0o600 });
      expect(await logout(config, '0.0.0-test')).toBe(1);
      expect(existsSync(config.sessionFile) || existsSync(`${config.sessionFile}-wal`)).toBe(false);
      const text = said.mock.calls.map(([chunk]) => String(chunk)).join('');
      expect(text).toContain('There was no local session.');
      expect(text).toContain('Without API credentials Telegram cannot be told to end the session.');
      expect(text).toContain('Deleted the local session');
    } finally {
      said.mockRestore();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
