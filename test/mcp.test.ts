import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RawMedia } from '../src/telegram/types.js';
import { PROMPT_OPEN_MS, PromptSlot } from '../src/tools/context.js';
import { PROMPT_BUSY, PROMPT_REPEATED } from '../src/tools/write.js';
import { IDS, NOW, longChannel } from './fixtures.js';
import { type Answer, type Harness, connect } from './harness.js';

const VOICE: RawMedia = { kind: 'voice', duration: 4, selfDestructing: false, spoiler: false, downloadable: true, viewable: false };

let harness: Harness | undefined;
afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

const READ_TOOLS = [
  'get_me',
  'list_chats',
  'get_chat',
  'get_messages',
  'search_messages',
  'get_unread',
  'get_unanswered',
  'wait_for_messages',
  'list_topics',
  'list_scheduled',
  'view_media',
];
/** What each capability adds. Taking a message back comes with any of the three that put one out. */
const TAKE_BACK = ['cancel_scheduled', 'undo_send'];
const WRITE_TOOLS: Record<string, string[]> = {
  draft: ['save_draft'],
  send: ['send_message', ...TAKE_BACK],
  mark_read: ['mark_read'],
  download: ['download_media'],
  export: ['export_chat'],
  organize: ['organize_chats'],
  transcribe: ['transcribe_media'],
  upload: ['send_file', ...TAKE_BACK],
  react: ['send_reaction'],
  forward: ['forward_messages', ...TAKE_BACK],
};

async function toolNames(h: Harness): Promise<string[]> {
  return (await h.client.listTools()).tools.map((tool) => tool.name);
}

describe('MCP surface', () => {
  it('offers only read tools by default', async () => {
    harness = await connect();
    expect((await toolNames(harness)).sort()).toEqual([...READ_TOOLS].sort());
  });

  it('adds exactly the tool of each allowed capability', async () => {
    for (const [capability, added] of Object.entries(WRITE_TOOLS)) {
      harness = await connect({ env: { TELEGRAM_ALLOW: capability } });
      expect((await toolNames(harness)).sort(), capability).toEqual([...READ_TOOLS, ...added].sort());
      await harness.close();
    }

    harness = await connect({ env: { TELEGRAM_ALLOW: Object.keys(WRITE_TOOLS).join(', ') } });
    expect((await toolNames(harness)).sort()).toEqual([...new Set([...READ_TOOLS, ...Object.values(WRITE_TOOLS).flat()])].sort());
  });

  it('cannot be talked into sending when sending is not allowed', async () => {
    harness = await connect({ env: { TELEGRAM_ALLOW: 'draft' } });
    const attempt = await harness.callRaw('send_message', { chat: 'me', text: 'hello' }).catch((error: unknown) => ({ isError: true, text: String(error), content: [] }));
    expect(attempt.isError).toBe(true);
    expect(harness.fake.sent).toEqual([]);
  });

  it('marks read tools read-only and sending as destructive', async () => {
    harness = await connect({ env: { TELEGRAM_ALLOW: Object.keys(WRITE_TOOLS).join(',') } });
    const { tools } = await harness.client.listTools();
    for (const tool of tools.filter((candidate) => READ_TOOLS.includes(candidate.name))) {
      expect(tool.annotations, tool.name).toMatchObject({ readOnlyHint: true });
    }
    const hints = (name: string) => tools.find((tool) => tool.name === name)?.annotations;
    expect(hints('send_message')).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false });
    expect(hints('save_draft')).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(hints('download_media')).toMatchObject({ readOnlyHint: false });
    expect(hints('export_chat')).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    // Others see the read receipt, and nothing takes it back.
    expect(hints('mark_read')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    for (const name of ['send_file', 'forward_messages', 'undo_send', 'cancel_scheduled']) {
      expect(hints(name), name).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    }
    for (const name of ['organize_chats', 'transcribe_media', 'send_reaction']) {
      expect(hints(name), name).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    }
  });

  it('tells the agent in its instructions what it may do', async () => {
    harness = await connect();
    // Who wrote a message is read from `out` and `from`; the model is told how.
    expect(harness.client.getInstructions()).toContain('`out: true` marks one the user sent');
    expect(harness.client.getInstructions()).toContain('read-only');
    expect(harness.client.getInstructions()).not.toContain('send_message');
    await harness.close();

    harness = await connect({ env: { TELEGRAM_ALLOW: 'send' } });
    expect(harness.client.getInstructions()).toContain('send_message with send_at');
    expect(harness.client.getInstructions()).not.toContain('read-only');
    await harness.close();

    // Without `send` there is no send_message, and no line may point the agent at it.
    harness = await connect({ env: { TELEGRAM_ALLOW: 'upload,forward' } });
    expect(harness.client.getInstructions()).toContain('Scheduled Messages');
    expect(harness.client.getInstructions()).not.toContain('send_message');
  });

  it('offers the workflows as prompts and keeps drafting and organizing out of them when they are off', async () => {
    harness = await connect();
    const { prompts } = await harness.client.listPrompts();
    expect(prompts.map((prompt) => prompt.name).sort()).toEqual(['catch_up', 'draft_reply', 'find_message', 'summarize_chat', 'tidy_chats', 'who_is_waiting']);
    const text = async (name: string, args: Record<string, string> = {}) => JSON.stringify((await harness?.client.getPrompt({ name, arguments: args }))?.messages);
    expect(await text('draft_reply', { chat: 'Alice' })).not.toContain('save_draft');
    expect(await text('who_is_waiting')).not.toContain('save_draft');
    expect(await text('tidy_chats')).not.toContain('organize_chats');
    await harness.close();

    // Sending on and drafts off: the server can write, it only cannot save a draft.
    harness = await connect({ env: { TELEGRAM_ALLOW: 'send' } });
    expect(await text('draft_reply', { chat: 'Alice' })).toContain('cannot save drafts');
    expect(await text('who_is_waiting')).toContain('cannot save drafts');
    await harness.close();

    harness = await connect({ env: { TELEGRAM_ALLOW: 'draft,organize' } });
    expect(await text('who_is_waiting')).toContain('save_draft');
    expect(await text('tidy_chats')).toContain('organize_chats');
  });

  it('explains how to set up instead of failing to start without credentials', async () => {
    harness = await connect({ withoutCredentials: true });
    const result = await harness.callRaw('get_me');
    expect(result.isError).toBe(true);
    expect(result.text).toContain('mcp-server-tg login');
    // The login is the user's: the agent neither runs it nor collects the code.
    expect(result.text).toContain('Ask the user to run');
    expect(result.text).toContain('in their own terminal');
    expect(result.text).toContain('never ask for the login code or the password in chat');
  });

  it('explains that a login is needed when there is no session', async () => {
    harness = await connect();
    harness.fake.loggedIn = false;
    const result = await harness.callRaw('list_chats');
    expect(result.isError).toBe(true);
    expect(result.text).toContain('not logged in');
    expect(result.text).toContain('Do not run it yourself');
  });

  it('describes the account, the local time and its own limits', async () => {
    harness = await connect();
    expect(await harness.call('get_me')).toEqual({
      account: { id: 1000, name: 'Owner', username: 'owner_acc' },
      now: '2026-12-03T10:00:00+00:00',
      time_zone: 'UTC',
      access: {
        read: "Existing conversations only. Telegram's service chats are always hidden.",
        read_only: true,
        changes: [],
      },
      server: { version: '0.0.0-test', profile: 'default' },
    });
  });

  it('spells out where and how much it may send once sending is allowed', async () => {
    harness = await connect({ env: { TELEGRAM_ALLOW: 'draft,send', TELEGRAM_SEND_CHATS: 'me, @alice_k', TELEGRAM_EXCLUDE_CHATS: '2100' }, confirm: 'accept' });
    const { access } = await harness.call('get_me');
    expect(access).toEqual({
      read: "Existing conversations only. 1 chat(s) excluded. Telegram's service chats are always hidden.",
      read_only: false,
      changes: ['draft', 'send'],
      send: 'Sending is limited to 1 listed chat(s) and Saved Messages.',
      send_limits: { per_minute: 5, per_day: 100 },
      confirm_send: 'auto',
    });
  });

  it('says when sends go out unasked because the client has no confirmation form', async () => {
    harness = await connect({ env: { TELEGRAM_ALLOW: 'send', TELEGRAM_SEND_PER_MINUTE: '3' } });
    expect((await harness.call('get_me')).access).toMatchObject({
      send_limits: { per_minute: 3, per_day: 100 },
      confirm_send: 'auto',
      confirm_note: 'This MCP client cannot show a confirmation form, so sends go out without the user being asked.',
    });
  });

  it('names the send scope and limits for reactions alone', async () => {
    harness = await connect({ env: { TELEGRAM_ALLOW: 'react' } });
    const { access } = await harness.call('get_me');
    expect(access).toMatchObject({ changes: ['react'], send: expect.any(String), send_limits: { per_minute: 5, per_day: 100 } });
    expect(access).not.toHaveProperty('confirm_send');
  });

  it('tells the model that a chat list names a stranger, without saying which entry', async () => {
    // 3001 is the family group without its minus sign: an id that names nobody, so nothing is hidden.
    harness = await connect({ env: { TELEGRAM_EXCLUDE_CHATS: '3001, 2100', TELEGRAM_ALLOW: 'send', TELEGRAM_SEND_CHATS: '@alice_k, @nobody_here, 4242, 4343' } });
    const { access } = await harness.call('get_me');
    expect(access).toMatchObject({
      config_warnings: [
        "TELEGRAM_EXCLUDE_CHATS: 1 of its ids is none of this account's chats. Ask the user to run `mcp-server-tg status`, which names them.",
        "TELEGRAM_SEND_CHATS: 2 of its ids are none of this account's chats. Ask the user to run `mcp-server-tg status`, which names them.",
      ],
    });
    // Which chat the user tried to hide is not the model's to know.
    expect(JSON.stringify(access)).not.toContain('3001');
  });

  it('still describes the account when the chat list cannot be read', async () => {
    harness = await connect({ env: { TELEGRAM_EXCLUDE_CHATS: '3001' } });
    harness.fake.flooded.add('dialogs');
    const result = await harness.call('get_me');
    expect(result).toMatchObject({ account: { id: 1000 }, access: { read_only: true, changes: [] } });
    expect(result.access).not.toHaveProperty('config_warnings');
  });

  it('does not take the account itself for a stranger before it has a Saved Messages chat', async () => {
    harness = await connect({ withoutChats: [1000], env: { TELEGRAM_ALLOW: 'send', TELEGRAM_SEND_CHATS: '1000' } });
    expect((await harness.call('get_me')).access).not.toHaveProperty('config_warnings');
  });
});

describe('tool parameters', () => {
  it('refuses a parameter the tool does not have, and names it, instead of dropping it', async () => {
    harness = await connect({ env: { TELEGRAM_ALLOW: 'send,mark_read' } });
    const refusals: [string, Record<string, unknown>, string][] = [
      // Dropped, this one would send at once what was meant to wait.
      ['send_message', { chat: 'me', text: 'later', schedule_at: '2027-01-01T09:00' }, 'schedule_at'],
      // Dropped, this one would mark the whole chat read, with receipts nobody can take back.
      ['mark_read', { chat: IDS.alice, message_id: 105 }, 'message_id'],
      // The name get_unread had before 0.1.0.
      ['get_unread', { limit_chats: 1 }, 'limit_chats'],
    ];
    for (const [tool, args, key] of refusals) {
      const result = await harness.callRaw(tool, args);
      expect(result.isError, tool).toBe(true);
      expect(result.text, tool).toContain(key);
    }
    expect(harness.fake.sent).toEqual([]);
    expect(harness.fake.readMarks).toEqual([]);
  });

  it('declares every input schema closed', async () => {
    harness = await connect({ env: { TELEGRAM_ALLOW: Object.keys(WRITE_TOOLS).join(',') } });
    for (const tool of (await harness.client.listTools()).tools.filter((candidate) => candidate.name !== 'get_me')) {
      expect(tool.inputSchema, tool.name).toMatchObject({ additionalProperties: false });
    }
  });

  it('keeps the regex out of the emitted date schemas and still rejects a malformed date', async () => {
    harness = await connect();
    const { tools } = await harness.client.listTools();
    expect(JSON.stringify(tools)).not.toContain('"pattern"');
    expect((await harness.callRaw('get_messages', { chat: IDS.alice, since: '3 Dec' })).text).toContain('Use YYYY-MM-DD');
  });

  it('waits at most 45 seconds', async () => {
    harness = await connect();
    expect((await harness.callRaw('wait_for_messages', { timeout_seconds: 46 })).isError).toBe(true);
  });

  it('takes no place to read on from that Telegram could not go one past', async () => {
    harness = await connect({ env: { TELEGRAM_ALLOW: 'export' } });
    const largest = 2_147_483_647;
    expect((await harness.callRaw('get_messages', { chat: IDS.alice, after_id: largest })).isError).toBe(true);
    expect((await harness.callRaw('wait_for_messages', { chat: IDS.alice, after_id: largest, timeout_seconds: 5 })).isError).toBe(true);
    expect((await harness.callRaw('export_chat', { chat: IDS.alice, after_id: largest })).isError).toBe(true);
    expect((await harness.callRaw('get_messages', { chat: IDS.alice, after_id: largest - 1 })).isError).toBe(false);
  });

  it('takes a chat as a short string or a whole number, and nothing else', async () => {
    harness = await connect();
    for (const chat of ['', 'x'.repeat(301), 1.5]) {
      expect((await harness.callRaw('get_chat', { chat })).text, String(chat).slice(0, 8)).toContain('Not a chat reference');
    }
    expect((await harness.callRaw('get_chat', { chat: IDS.alice })).isError).toBe(false);
  });
});

describe('result shapes', () => {
  it('keeps the list of an empty result, without a note when nobody else wrote anything in it', async () => {
    harness = await connect();
    expect(JSON.parse((await harness.callRaw('search_messages', { query: 'zzzzzz' })).text)).toEqual({ messages: [] });
    expect(JSON.parse((await harness.callRaw('list_chats', { query: 'zzzzzz' })).text)).toEqual({ chats: [] });
    const scheduled = JSON.parse((await harness.callRaw('list_scheduled', { chat: 'me' })).text);
    expect(scheduled).toMatchObject({ chat: { id: IDS.me, type: 'saved_messages' }, messages: [] });
    expect(scheduled).not.toHaveProperty('note');
    // Other people's words: the note comes first.
    expect((await harness.callRaw('get_messages', { chat: IDS.alice })).text.startsWith('{"note":')).toBe(true);
  });

  it('reads a chat never opened from its start: read_up_to_id 0 and after_id 0', async () => {
    harness = await connect();
    const unread = await harness.call('get_unread', { include_muted: true, per_chat: 2 });
    const news = unread.chats?.find((chat) => chat.id === IDS.news);
    expect(news).toMatchObject({ read_up_to_id: 0, more_unread: 10 });
    const first = await harness.call('get_messages', { chat: IDS.news, after_id: 0, limit: 3 });
    expect(first.messages?.map((message) => message.id)).toEqual([1, 2, 3]);
    // The other tools that show the read position say 0 the same way, and export starts there too.
    expect((await harness.call('get_chat', { chat: IDS.news })).chat).toMatchObject({ read_up_to_id: 0 });
    await harness.close();
    harness = await connect({ env: { TELEGRAM_ALLOW: 'export' } });
    expect(await harness.call('export_chat', { chat: IDS.news, after_id: 0 })).toMatchObject({ message_count: 12, first: { id: 1 } });
  });

  it('shows a supergroup as a group, the type its filter takes', async () => {
    harness = await connect();
    const groups = await harness.call('list_chats', { type: 'group' });
    expect(groups.chats?.find((chat) => chat.id === IDS.team)).toMatchObject({ type: 'group' });
  });

  it('says when the topic limit cut the list', async () => {
    harness = await connect();
    expect(await harness.call('list_topics', { chat: IDS.team, limit: 1 })).toMatchObject({ more: true });
    expect(await harness.call('list_topics', { chat: IDS.team })).not.toHaveProperty('more');
  });
});

describe('confirmation prompts', () => {
  const SEND = { TELEGRAM_ALLOW: 'send' };

  /** A user who answers only when the test says so. `shown` resolves at each prompt. */
  function heldUser() {
    const answer = Promise.withResolvers<Answer>();
    let shown = Promise.withResolvers<void>();
    return {
      answer,
      shown: () => shown.promise,
      confirm: async (): Promise<Answer> => {
        shown.resolve();
        shown = Promise.withResolvers<void>();
        return answer.promise;
      },
    };
  }

  it('keeps one open at a time, and asks again once the user has answered', async () => {
    const user = heldUser();
    harness = await connect({ env: SEND, confirm: user.confirm });
    const shown = user.shown();
    const first = harness.callRaw('send_message', { chat: 'me', text: 'one' });
    await shown;
    expect(await harness.callRaw('send_message', { chat: 'me', text: 'two' })).toMatchObject({ isError: true, text: PROMPT_BUSY });
    // Reading goes on meanwhile.
    expect((await harness.callRaw('get_me')).isError).toBe(false);
    expect(harness.prompts).toHaveLength(1);

    user.answer.resolve('accept');
    expect((await first).isError).toBe(false);
    expect((await harness.callRaw('send_message', { chat: 'me', text: 'two' })).isError).toBe(false);
    expect(harness.fake.sent.map((message) => message.text)).toEqual(['one', 'two']);
    expect(harness.prompts).toHaveLength(2);
  });

  it('opens one prompt for two sends prepared at the same moment', async () => {
    const user = heldUser();
    harness = await connect({ env: SEND, confirm: user.confirm });
    // Both pass the first check while the slot is still free; only one may take it.
    const both = Promise.all([harness.callRaw('send_message', { chat: 'me', text: 'one' }), harness.callRaw('send_message', { chat: 'me', text: 'two' })]);
    await user.shown();
    user.answer.resolve('accept');
    const results = await both;
    expect(results.filter((result) => result.text === PROMPT_BUSY)).toHaveLength(1);
    expect(harness.prompts).toHaveLength(1);
    expect(harness.fake.sent).toHaveLength(1);
  });

  it('frees the slot when the client gives up on the call, and counts that prompt against the send limit', async () => {
    const user = heldUser();
    harness = await connect({ env: { ...SEND, TELEGRAM_SEND_PER_MINUTE: '2' }, confirm: user.confirm });
    const cancel = new AbortController();
    const shown = user.shown();
    const call = harness.client.callTool({ name: 'send_message', arguments: { chat: 'me', text: 'one' } }, { signal: cancel.signal }).catch(() => 'cancelled');
    await shown;
    cancel.abort();
    expect(await call).toBe('cancelled');
    // The cancel has reached the server once a later request has been answered.
    await harness.client.ping();
    // Not `declined`: the user never said no.
    expect(harness.audit()).toMatchObject([{ tool: 'send_message', event: 'cancelled' }]);

    const next = user.shown();
    const second = harness.callRaw('send_message', { chat: 'me', text: 'two' });
    await next;
    expect(harness.prompts).toHaveLength(2);
    user.answer.resolve('accept');
    expect((await second).isError).toBe(false);
    // The prompt nobody answered used up one of the two sends a minute.
    expect((await harness.callRaw('send_message', { chat: 'me', text: 'three' })).text).toContain('Send limit reached: 2 messages per minute');
  });

  it('frees the slot as soon as the answer comes back, even when the send then fails', async () => {
    let now = NOW.getTime();
    const user = heldUser();
    harness = await connect({ env: SEND, confirm: user.confirm, now: () => now });
    const shown = user.shown();
    // 90 seconds ahead when asked; by the time the user approves, under a minute is left.
    const late = harness.callRaw('send_message', { chat: 'me', text: 'soon', send_at: '2026-12-03T10:01:30Z' });
    await shown;
    now += 60_000;
    user.answer.resolve('accept');
    expect((await late).text).toContain('minute');

    const next = user.shown();
    const second = harness.callRaw('send_message', { chat: 'me', text: 'two' });
    await next;
    expect((await second).isError).toBe(false);
    expect(harness.fake.sent.map((message) => message.text)).toEqual(['two']);
  });

  it('lets the same call ask again when the client lost its form, three times at most, and refuses any other call', async () => {
    harness = await connect({
      env: SEND,
      confirm: async () => {
        throw new Error('the form could not be shown');
      },
    });
    const same = { chat: 'me', text: 'one' };
    expect((await harness.callRaw('send_message', same)).isError).toBe(true);
    expect(await harness.callRaw('send_message', { chat: 'me', text: 'two' })).toMatchObject({ isError: true, text: PROMPT_BUSY });
    await harness.callRaw('send_message', same);
    await harness.callRaw('send_message', same);
    expect(harness.prompts).toHaveLength(3);
    expect(await harness.callRaw('send_message', same)).toMatchObject({ isError: true, text: PROMPT_REPEATED });
    expect(harness.prompts).toHaveLength(3);
    expect(harness.fake.sent).toEqual([]);
  });

  it('asks about taking a message back while a send prompt is open', async () => {
    const held = Promise.withResolvers<Answer>();
    const shown = Promise.withResolvers<void>();
    harness = await connect({
      env: SEND,
      confirm: async (message) => {
        if (message.startsWith('Delete')) return 'accept';
        if (message.includes('two')) {
          shown.resolve();
          return held.promise;
        }
        return 'accept';
      },
    });
    const sent = await harness.call('send_message', { chat: 'me', text: 'one' });
    const pending = harness.callRaw('send_message', { chat: 'me', text: 'two' });
    await shown.promise;
    expect(await harness.callRaw('undo_send', { chat: 'me', message_id: sent.message?.id })).toMatchObject({ isError: false });
    held.resolve('decline');
    await pending;
  });

  it('can still take a message back after the client gave up on the prompt, which a "no" would have ruled out', async () => {
    const user = heldUser();
    let asked = 0;
    harness = await connect({
      env: SEND,
      // The send is approved at once. The first prompt about deleting it is left unanswered, the second approved.
      confirm: async (message) => {
        if (!message.startsWith('Delete')) return 'accept';
        asked += 1;
        return asked === 1 ? user.confirm() : 'accept';
      },
    });
    const sent = await harness.call('send_message', { chat: 'me', text: 'one' });
    const undo = { chat: 'me', message_id: sent.message?.id };
    const cancel = new AbortController();
    const shown = user.shown();
    const call = harness.client.callTool({ name: 'undo_send', arguments: undo }, { signal: cancel.signal }).catch(() => 'cancelled');
    await shown;
    cancel.abort();
    expect(await call).toBe('cancelled');
    await harness.client.ping();
    expect(harness.audit().at(-1)).toMatchObject({ tool: 'undo_send', event: 'cancelled' });

    expect(await harness.call('undo_send', undo)).toMatchObject({ deleted: true });
    expect(harness.fake.deleted).toHaveLength(1);
  });

  it('frees the slot on a cancel (counting it as a no) or after ten minutes, and never for an answer to another call', () => {
    let now = NOW.getTime();
    const slot = new PromptSlot(() => new Date(now));
    const declines: string[] = [];
    const call = new AbortController();
    expect(slot.take('a', call.signal, () => declines.push('a'))).toBe('taken');
    expect(slot.heldByOther('b')).toBe(true);
    call.abort();
    expect(slot.heldByOther('b')).toBe(false);
    expect(declines).toEqual(['a']);

    // A call cancelled before its prompt takes nothing.
    expect(slot.take('a', call.signal, () => declines.push('again'))).toBe('cancelled');
    expect(slot.heldByOther('b')).toBe(false);

    expect(slot.take('a', new AbortController().signal, () => declines.push('late'))).toBe('taken');
    now += PROMPT_OPEN_MS - 1;
    expect(slot.heldByOther('b')).toBe(true);
    now += 1;
    expect(slot.heldByOther('b')).toBe(false);

    // A late answer to the expired prompt of `a` leaves the newer prompt of `b` in place.
    expect(slot.take('b', new AbortController().signal, () => declines.push('b'))).toBe('taken');
    slot.answered('a');
    expect(slot.heldByOther('a')).toBe(true);
    slot.answered('b');
    expect(slot.heldByOther('a')).toBe(false);
    // Expiry is free; only the cancel counted.
    expect(declines).toEqual(['a']);
  });
});

describe('cancelling a long call', () => {
  /** The service held in its first pause until the test has cancelled the call. */
  interface HeldPause {
    reached: Promise<void>;
    release: () => void;
    pause: () => Promise<void>;
  }

  function heldPause(): HeldPause {
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let count = 0;
    return {
      reached: reached.promise,
      release: () => release.resolve(),
      pause: async () => {
        count += 1;
        if (count > 1) return;
        reached.resolve();
        await release.promise;
      },
    };
  }

  async function cancelAt(h: Harness, held: HeldPause, name: string, args: Record<string, unknown>, tool: string) {
    const cancel = new AbortController();
    const call = h.client.callTool({ name, arguments: args }, { signal: cancel.signal }).catch(() => 'cancelled');
    await held.reached;
    cancel.abort();
    expect(await call).toBe('cancelled');
    await h.client.ping();
    held.release();
    // The call goes on in the server after the client stopped listening; its last audit line says it is over.
    await vi.waitFor(() => expect(h.audit().filter((entry) => entry.tool === tool && entry.event !== 'attempt')).toHaveLength(1));
  }

  it('stops waiting for a transcript', async () => {
    const held = heldPause();
    harness = await connect({ env: { TELEGRAM_ALLOW: 'transcribe' }, pause: held.pause });
    harness.fake.own(IDS.alice, 100).media = VOICE;
    harness.fake.transcripts = [{ text: '', pending: true }];
    await cancelAt(harness, held, 'transcribe_media', { chat: IDS.alice, message_id: 100 }, 'transcribe_media');
    // One look before the pause, none after the cancel.
    expect(harness.fake.count('transcribe')).toBe(1);
  });

  it('stops an export and removes its file', async () => {
    const held = heldPause();
    harness = await connect({ env: { TELEGRAM_ALLOW: 'export' }, extraChats: [longChannel(260, 50)], pause: held.pause });
    harness.fake.takeoutDelay = 86_400;
    await cancelAt(harness, held, 'export_chat', { chat: '@long_read' }, 'export_chat');
    expect(harness.audit().at(-1)).toMatchObject({ event: 'failed' });
    expect(existsSync(join(harness.dir, 'downloads')) ? readdirSync(join(harness.dir, 'downloads')) : []).toEqual([]);
  });
});
