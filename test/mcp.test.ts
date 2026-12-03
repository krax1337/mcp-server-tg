import { afterEach, describe, expect, it } from 'vitest';
import { type Harness, connect } from './harness.js';

let harness: Harness | undefined;
afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

const READ_TOOLS = ['get_me', 'list_chats', 'get_chat', 'get_messages', 'search_messages', 'get_unread', 'list_topics', 'view_media'];

async function toolNames(h: Harness): Promise<string[]> {
  return (await h.client.listTools()).tools.map((tool) => tool.name);
}

describe('MCP surface', () => {
  it('offers only read tools by default', async () => {
    harness = await connect();
    expect((await toolNames(harness)).sort()).toEqual([...READ_TOOLS].sort());
  });

  it('adds exactly the tool of each allowed capability', async () => {
    harness = await connect({ env: { TELEGRAM_ALLOW: 'draft' } });
    expect((await toolNames(harness)).sort()).toEqual([...READ_TOOLS, 'save_draft'].sort());
    await harness.close();

    harness = await connect({ env: { TELEGRAM_ALLOW: 'draft, send, mark_read, download' } });
    expect((await toolNames(harness)).sort()).toEqual([...READ_TOOLS, 'save_draft', 'send_message', 'mark_read', 'download_media'].sort());
  });

  it('cannot be talked into sending when sending is not allowed', async () => {
    harness = await connect({ env: { TELEGRAM_ALLOW: 'draft' } });
    const attempt = await harness.callRaw('send_message', { chat: 'me', text: 'hello' }).catch((error: unknown) => ({ isError: true, text: String(error), content: [] }));
    expect(attempt.isError).toBe(true);
    expect(harness.fake.sent).toEqual([]);
  });

  it('marks read tools read-only and sending as destructive', async () => {
    harness = await connect({ env: { TELEGRAM_ALLOW: 'draft,send,mark_read,download' } });
    const { tools } = await harness.client.listTools();
    for (const tool of tools.filter((candidate) => READ_TOOLS.includes(candidate.name))) {
      expect(tool.annotations, tool.name).toMatchObject({ readOnlyHint: true });
    }
    const hints = (name: string) => tools.find((tool) => tool.name === name)?.annotations;
    expect(hints('send_message')).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false });
    expect(hints('save_draft')).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(hints('download_media')).toMatchObject({ readOnlyHint: false });
  });

  it('tells the agent in its instructions what it may do', async () => {
    harness = await connect();
    expect(harness.client.getInstructions()).toContain('read-only');
    expect(harness.client.getInstructions()).not.toContain('send_message');
    await harness.close();

    harness = await connect({ env: { TELEGRAM_ALLOW: 'send' } });
    expect(harness.client.getInstructions()).toContain('send_message');
    expect(harness.client.getInstructions()).not.toContain('read-only');
  });

  it('offers the workflows as prompts and keeps drafting out of them when it is off', async () => {
    harness = await connect();
    const { prompts } = await harness.client.listPrompts();
    expect(prompts.map((prompt) => prompt.name).sort()).toEqual(['catch_up', 'draft_reply', 'find_message', 'summarize_chat']);
    const prompt = await harness.client.getPrompt({ name: 'draft_reply', arguments: { chat: 'Alice' } });
    expect(JSON.stringify(prompt.messages)).not.toContain('save_draft');
  });

  it('explains how to set up instead of failing to start without credentials', async () => {
    harness = await connect({ withoutCredentials: true });
    const result = await harness.callRaw('get_me');
    expect(result.isError).toBe(true);
    expect(result.text).toContain('mcp-server-telegram login');
  });

  it('explains that a login is needed when there is no session', async () => {
    harness = await connect();
    harness.fake.loggedIn = false;
    const result = await harness.callRaw('list_chats');
    expect(result.isError).toBe(true);
    expect(result.text).toContain('not logged in');
  });

  it('describes the account, the local time and its own limits', async () => {
    harness = await connect();
    expect(await harness.call('get_me')).toEqual({
      account: { id: 1000, name: 'Owner', username: 'owner_acc' },
      now: '2026-12-03T10:00:00+00:00',
      time_zone: 'UTC',
      access: {
        read: "Existing conversations only. Telegram's service chats are always hidden.",
        changes: 'none: this server is read-only',
      },
      server: { version: '0.0.0-test', profile: 'default' },
    });
  });

  it('spells out where it may send once sending is allowed', async () => {
    harness = await connect({ env: { TELEGRAM_ALLOW: 'draft,send', TELEGRAM_SEND_CHATS: 'me, @alice_k', TELEGRAM_EXCLUDE_CHATS: '2100' } });
    const { access } = await harness.call('get_me');
    expect(access).toEqual({
      read: "Existing conversations only. 1 chat(s) excluded. Telegram's service chats are always hidden.",
      changes: ['draft', 'send'],
      send: 'Sending is limited to 1 listed chat(s) and Saved Messages.',
      confirm_send: 'auto',
    });
  });

  it('tells the model that a chat list names a stranger, without saying which entry', async () => {
    // 3001 is the family group without its minus sign: an id that names nobody, so nothing is hidden.
    harness = await connect({ env: { TELEGRAM_EXCLUDE_CHATS: '3001, 2100', TELEGRAM_ALLOW: 'send', TELEGRAM_SEND_CHATS: '@alice_k, @nobody_here, 4242, 4343' } });
    const { access } = await harness.call('get_me');
    expect(access).toMatchObject({
      config_warnings: [
        "TELEGRAM_EXCLUDE_CHATS: 1 of its ids is none of this account's chats. Ask the user to run `mcp-server-telegram status`, which names them.",
        "TELEGRAM_SEND_CHATS: 2 of its ids are none of this account's chats. Ask the user to run `mcp-server-telegram status`, which names them.",
      ],
    });
    // Which chat the user tried to hide is not the model's to know.
    expect(JSON.stringify(access)).not.toContain('3001');
  });

  it('still describes the account when the chat list cannot be read', async () => {
    harness = await connect({ env: { TELEGRAM_EXCLUDE_CHATS: '3001' } });
    harness.fake.flooded.add('dialogs');
    const result = await harness.call('get_me');
    expect(result).toMatchObject({ account: { id: 1000 }, access: { changes: 'none: this server is read-only' } });
    expect(result.access).not.toHaveProperty('config_warnings');
  });

  it('does not take the account itself for a stranger before it has a Saved Messages chat', async () => {
    harness = await connect({ withoutChats: [1000], env: { TELEGRAM_ALLOW: 'send', TELEGRAM_SEND_CHATS: '1000' } });
    expect((await harness.call('get_me')).access).not.toHaveProperty('config_warnings');
  });
});
