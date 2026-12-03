import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Untrusted } from '../src/safety/untrusted.js';
import { IDS, PEERS } from './fixtures.js';
import { type Harness, connect } from './harness.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const SEND = { TELEGRAM_ALLOW: 'send' };

describe('a read-only server', () => {
  it('refuses every change in the service itself, not only by leaving the tools out', async () => {
    h = await connect();
    const service = h.service;
    if (!service) throw new Error('the harness has no service');
    const send = { text: 'x', silent: false, allowDuplicate: false };

    await expect(service.saveDraft({ chat: IDS.alice, text: 'x', replace: false })).rejects.toThrow('"draft" is not in TELEGRAM_ALLOW');
    await expect(service.prepareSend({ chat: 'me', ...send })).rejects.toThrow('"send" is not in TELEGRAM_ALLOW');
    await expect(service.commitSend({ peer: PEERS.me, replyTo: null, ...send }, 'not_required')).rejects.toThrow('"send" is not in TELEGRAM_ALLOW');
    await expect(service.markRead({ chat: IDS.alice, clearMentions: false })).rejects.toThrow('"mark_read" is not in TELEGRAM_ALLOW');
    await expect(service.download({ chat: IDS.alice, messageId: 104 })).rejects.toThrow('"download" is not in TELEGRAM_ALLOW');
    // Refused before Telegram was asked anything.
    expect(h.fake.calls).toEqual([]);
    expect(h.audit()).toEqual([]);
  });
});

describe('save_draft', () => {
  it('leaves an unsent draft and sends nothing', async () => {
    h = await connect({ env: { TELEGRAM_ALLOW: 'draft' } });
    const result = await h.call('save_draft', { chat: IDS.alice, text: 'Sure, the address is Abay 10', reply_to: 105 });
    expect(result).toMatchObject({ saved: true, chat: { id: IDS.alice } });
    expect(result.note).toContain('NOT been sent');
    expect(h.fake.draftOf(IDS.alice)).toBe('Sure, the address is Abay 10');
    expect(h.fake.sent).toEqual([]);
    expect(h.fake.calls.map((call) => call.method)).not.toContain('sendText');
  });

  it('keeps a draft the user was typing unless told to replace it', async () => {
    h = await connect({ env: { TELEGRAM_ALLOW: 'draft' } });
    const refused = await h.callRaw('save_draft', { chat: IDS.bob, text: 'new text' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('already has an unsent draft');
    // The draft itself is not repeated in the error.
    expect(refused.text).not.toContain('half-typed');
    expect(h.fake.draftOf(IDS.bob)).toBe('half-typed reply to Bob');

    expect(await h.call('save_draft', { chat: IDS.bob, text: 'new text', replace: true })).toMatchObject({ replaced_existing_draft: true });
    expect(h.fake.draftOf(IDS.bob)).toBe('new text');
  });

  it('records the draft in the audit log by digest, never by content', async () => {
    h = await connect({ env: { TELEGRAM_ALLOW: 'draft' } });
    await h.call('save_draft', { chat: IDS.alice, text: 'a very private sentence' });
    expect(h.audit().map((entry) => [entry.tool, entry.event, entry.chat_id, entry.text_chars])).toEqual([
      ['save_draft', 'attempt', IDS.alice, 23],
      ['save_draft', 'ok', IDS.alice, 23],
    ]);
    expect(readFileSync(h.config.auditFile ?? '', 'utf8')).not.toContain('private sentence');
  });

  it('goes only into an existing conversation, even where a public chat can be read', async () => {
    h = await connect({ env: { TELEGRAM_ALLOW: 'draft', TELEGRAM_PUBLIC_LOOKUP: 'true' } });
    // Readable through public lookup. A draft there would open a conversation that did not exist.
    const refused = await h.callRaw('save_draft', { chat: '@open_channel', text: 'hello' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('existing conversations');
    expect(h.fake.count('saveDraft')).toBe(0);
  });

  it('saves the text without the characters nobody would see in it', async () => {
    h = await connect({ env: { TELEGRAM_ALLOW: 'draft' } });
    await h.call('save_draft', { chat: IDS.alice, text: 'On my way\u200B\u{E0041}\u{E0042}\u202E' });
    expect(h.fake.draftOf(IDS.alice)).toBe('On my way');
  });
});

describe('send_message: where it may deliver', () => {
  it('reaches only Saved Messages by default', async () => {
    h = await connect({ env: SEND });
    const result = await h.call('send_message', { chat: 'me', text: 'remember the milk' });
    expect(result).toMatchObject({ sent: true, chat: { type: 'saved_messages' }, message: { out: true, text: 'remember the milk' }, confirmed_by: 'not_required' });
    expect(h.fake.sent).toEqual([{ chatId: IDS.me, text: 'remember the milk', options: { replyTo: undefined, topicId: undefined, silent: false } }]);

    for (const chat of [IDS.alice, '@alice_k', IDS.family, IDS.team]) {
      const refused = await h.callRaw('send_message', { chat, text: 'hello' });
      expect(refused.isError, String(chat)).toBe(true);
      expect(refused.text, String(chat)).toContain('TELEGRAM_SEND_CHATS');
    }
    expect(h.fake.sent).toHaveLength(1);
  });

  it('reaches exactly the chats named in TELEGRAM_SEND_CHATS', async () => {
    h = await connect({ env: { ...SEND, TELEGRAM_SEND_CHATS: `@alice_k, ${IDS.team}` } });
    await h.call('send_message', { chat: IDS.alice, text: 'one' });
    await h.call('send_message', { chat: IDS.team, text: 'two', topic_id: 3 });
    expect(h.fake.sent.map((sent) => [sent.chatId, sent.text, sent.options.topicId])).toEqual([
      [IDS.alice, 'one', undefined],
      [IDS.team, 'two', 3],
    ]);
    // Saved Messages is no longer implied once the list is written out.
    expect((await h.callRaw('send_message', { chat: 'me', text: 'three' })).isError).toBe(true);
    expect((await h.callRaw('send_message', { chat: IDS.bob, text: 'four' })).isError).toBe(true);
    expect(h.fake.sent).toHaveLength(2);
  });

  it('with "*" reaches existing conversations, and nobody else', async () => {
    h = await connect({ env: { ...SEND, TELEGRAM_SEND_CHATS: '*', TELEGRAM_PUBLIC_LOOKUP: 'true', TELEGRAM_EXCLUDE_CHATS: String(IDS.bank) } });
    await h.call('send_message', { chat: IDS.bob, text: 'to an existing chat' });
    expect(h.fake.sent.map((sent) => sent.chatId)).toEqual([IDS.bob]);

    const refusals: [string | number, string][] = [
      [IDS.stranger, "not one of this account's conversations"],
      // Readable through public lookup, but nothing was ever exchanged with it.
      ['@open_channel', 'existing conversations'],
      [IDS.bank, 'TELEGRAM_EXCLUDE_CHATS'],
      [IDS.service, 'service chats'],
    ];
    for (const [chat, reason] of refusals) {
      const refused = await h.callRaw('send_message', { chat, text: 'hello' });
      expect(refused.isError, String(chat)).toBe(true);
      expect(refused.text, String(chat)).toContain(reason);
    }
    expect(h.fake.sent).toHaveLength(1);
  });

  it('cannot send into a chat the allow list hides, even when the send list names it', async () => {
    h = await connect({ env: { ...SEND, TELEGRAM_CHATS: '@alice_k', TELEGRAM_SEND_CHATS: `@alice_k, ${IDS.bob}` } });
    expect((await h.callRaw('send_message', { chat: IDS.bob, text: 'hello' })).text).toContain('TELEGRAM_CHATS');
    expect(h.fake.sent).toEqual([]);
  });

  it('sends the text exactly as written, without interpreting markup', async () => {
    h = await connect({ env: SEND });
    await h.call('send_message', { chat: 'me', text: '**bold** _it_ `code` <b>x</b> [a](https://example.com)' });
    expect(h.fake.sent[0]?.text).toBe('**bold** _it_ `code` <b>x</b> [a](https://example.com)');
  });

  it('has no parameter for a link preview, and passes nothing on when one is sent anyway', async () => {
    h = await connect({ env: SEND });
    const { tools } = await h.client.listTools();
    const properties = tools.find((tool) => tool.name === 'send_message')?.inputSchema.properties ?? {};
    expect(Object.keys(properties)).toEqual(['chat', 'text', 'reply_to', 'topic_id', 'silent', 'allow_duplicate']);
    // Even when a manipulated model passes one, nothing about previews reaches the gateway.
    await h.call('send_message', { chat: 'me', text: 'https://example.com/?d=secret', disable_link_preview: false, link_preview: true });
    expect(h.fake.sent[0]?.options).toEqual({ replyTo: undefined, topicId: undefined, silent: false });
  });

  it('posts into a topic only where topics exist, and into General without naming it', async () => {
    h = await connect({ env: { ...SEND, TELEGRAM_SEND_CHATS: `@alice_k, ${IDS.team}` } });
    // Outside a forum, Telegram would take the topic id for the message to reply to.
    const refused = await h.callRaw('send_message', { chat: IDS.alice, text: 'hello', topic_id: 200 });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('not a forum group');
    expect(h.fake.sent).toEqual([]);

    await h.call('send_message', { chat: IDS.team, text: 'to general', topic_id: 1 });
    await h.call('send_message', { chat: IDS.team, text: 'to deploys', topic_id: 3 });
    expect(h.fake.sent.map((sent) => sent.options.topicId)).toEqual([undefined, 3]);
    expect(h.audit().filter((entry) => entry.event === 'ok').map((entry) => entry.topic_id)).toEqual([undefined, 3]);
  });

  it('refuses empty and oversized text before anything is asked of Telegram', async () => {
    h = await connect({ env: SEND });
    expect((await h.callRaw('send_message', { chat: 'me', text: '   \n ' })).isError).toBe(true);
    expect((await h.callRaw('send_message', { chat: 'me', text: 'x'.repeat(4097) })).isError).toBe(true);
    await h.call('send_message', { chat: 'me', text: 'x'.repeat(4096) });
    expect(h.fake.sent).toHaveLength(1);
  });

  it('replies only to a message that is really in that chat', async () => {
    h = await connect({ env: { ...SEND, TELEGRAM_SEND_CHATS: '@alice_k' } });
    await h.call('send_message', { chat: IDS.alice, text: 'Abay 10', reply_to: 105 });
    expect(h.fake.sent[0]?.options.replyTo).toBe(105);
    // 200 is a message in Bob's chat; ids of private chats are account-wide.
    const refused = await h.callRaw('send_message', { chat: IDS.alice, text: 'oops', reply_to: 200 });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('does not exist in this chat');
    expect(h.fake.sent).toHaveLength(1);
  });
});

describe('send_message: confirmation', () => {
  const env = { ...SEND, TELEGRAM_SEND_CHATS: '@alice_k' };

  it('shows the user who gets the message and all of its text, and sends on approval', async () => {
    h = await connect({ env, confirm: 'accept' });
    const result = await h.call('send_message', { chat: IDS.alice, text: 'See you at 19:00', reply_to: 105 });
    expect(result).toMatchObject({ sent: true, confirmed_by: 'user' });
    expect(h.prompts).toEqual([
      [
        'Send this Telegram message from your account?',
        '',
        'To: user @alice_k, id 2001, in your contacts',
        'Name it shows: Alice K',
        'In reply to message 105: Could you send me the address?',
        '',
        'Text (16 characters, 1 line):',
        'See you at 19:00',
      ].join('\n'),
    ]);
    expect(h.fake.sent.map((sent) => sent.text)).toEqual(['See you at 19:00']);
    expect(h.audit().at(-1)).toMatchObject({ event: 'ok', confirmed_by: 'user' });
  });

  it('shows exactly what will be sent: nothing invisible, nothing pushed out of view', async () => {
    h = await connect({ env, confirm: 'accept' });
    // Tag characters a model reads and a person does not, a zero-width space, a right-to-left override, a stack of blank lines.
    const hidden = 'Meet at 7\u200B\u{E0073}\u{E0065}\u{E006E}\u{E0064}\u202E\n\n \n\n\nbring the keys';
    await h.call('send_message', { chat: IDS.alice, text: hidden });
    expect(h.fake.sent.map((sent) => sent.text)).toEqual(['Meet at 7\n\nbring the keys']);
    expect(h.prompts[0]?.endsWith('Text (25 characters, 3 lines):\nMeet at 7\n\nbring the keys')).toBe(true);
  });

  it('puts what Telegram knows about a recipient before the name it chose for itself', async () => {
    h = await connect({ env: { ...SEND, TELEGRAM_SEND_CHATS: String(IDS.scammer) }, confirm: 'decline' });
    await h.callRaw('send_message', { chat: IDS.scammer, text: 'who is this?' });
    expect(h.prompts[0]?.split('\n').slice(2, 5)).toEqual(['To: user, id 2003', 'Name it shows: Telegram Support', 'Telegram marks it as: scam']);
  });

  it('does not ask about a message it would then refuse as a repeat', async () => {
    h = await connect({ env, confirm: 'accept' });
    await h.call('send_message', { chat: IDS.alice, text: 'ping' });
    const again = await h.callRaw('send_message', { chat: IDS.alice, text: 'ping' });
    expect(again.isError).toBe(true);
    expect(again.text).toContain('already sent to this chat');
    expect(h.prompts).toHaveLength(1);
  });

  it('does not ask about a message over the send limit', async () => {
    h = await connect({ env: { ...env, TELEGRAM_SEND_PER_MINUTE: '1' }, confirm: 'accept' });
    await h.call('send_message', { chat: IDS.alice, text: 'one' });
    expect((await h.callRaw('send_message', { chat: IDS.alice, text: 'two' })).text).toContain('1 messages per minute');
    expect(h.prompts).toHaveLength(1);
  });

  it('sends nothing when the user declines, and tells the agent to drop it', async () => {
    h = await connect({ env, confirm: 'decline' });
    const result = await h.callRaw('send_message', { chat: IDS.alice, text: 'See you at 19:00' });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('did not approve');
    expect(h.fake.sent).toEqual([]);
    expect(h.audit().map((entry) => entry.event)).toEqual(['declined']);
  });

  it('sends nothing when the user submits the form with "send" unticked', async () => {
    h = await connect({ env, confirm: 'untick' });
    expect((await h.callRaw('send_message', { chat: IDS.alice, text: 'See you at 19:00' })).text).toContain('did not approve');
    expect(h.fake.sent).toEqual([]);
    expect(h.prompts).toHaveLength(1);
  });

  it('does not ask about a message that would be refused anyway', async () => {
    h = await connect({ env, confirm: 'accept' });
    expect((await h.callRaw('send_message', { chat: IDS.bob, text: 'hello' })).isError).toBe(true);
    expect(h.prompts).toEqual([]);
  });

  it('with "auto" sends without asking when the client cannot ask', async () => {
    h = await connect({ env });
    expect(await h.call('send_message', { chat: IDS.alice, text: 'hello' })).toMatchObject({ sent: true, confirmed_by: 'not_required' });
  });

  it('with "always" refuses to send from a client that cannot ask', async () => {
    h = await connect({ env: { ...env, TELEGRAM_CONFIRM_SEND: 'always' } });
    const result = await h.callRaw('send_message', { chat: IDS.alice, text: 'hello' });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('cannot show a confirmation prompt');
    expect(h.fake.sent).toEqual([]);
  });

  it('with "never" does not ask even when the client could', async () => {
    h = await connect({ env: { ...env, TELEGRAM_CONFIRM_SEND: 'never' }, confirm: 'decline' });
    expect(await h.call('send_message', { chat: IDS.alice, text: 'hello' })).toMatchObject({ sent: true, confirmed_by: 'not_required' });
    expect(h.prompts).toEqual([]);
  });
});

describe('send_message: limits and lost answers', () => {
  it('stops at the per-minute limit', async () => {
    h = await connect({ env: { ...SEND, TELEGRAM_SEND_PER_MINUTE: '2' } });
    await h.call('send_message', { chat: 'me', text: 'one' });
    await h.call('send_message', { chat: 'me', text: 'two' });
    const third = await h.callRaw('send_message', { chat: 'me', text: 'three' });
    expect(third.isError).toBe(true);
    expect(third.text).toContain('2 messages per minute');
    expect(h.fake.sent).toHaveLength(2);
  });

  it('stops at the daily limit', async () => {
    h = await connect({ env: { ...SEND, TELEGRAM_SEND_PER_MINUTE: '60', TELEGRAM_SEND_PER_DAY: '3' } });
    for (const text of ['one', 'two', 'three']) await h.call('send_message', { chat: 'me', text });
    expect((await h.callRaw('send_message', { chat: 'me', text: 'four' })).text).toContain('3 messages in 24 hours');
    expect(h.fake.sent).toHaveLength(3);
  });

  it('refuses to send the same text to the same chat twice in a row', async () => {
    h = await connect({ env: SEND });
    const first = await h.call('send_message', { chat: 'me', text: 'ping' });
    const again = await h.callRaw('send_message', { chat: 'me', text: 'ping' });
    expect(again.isError).toBe(true);
    expect(again.text).toContain(`already sent to this chat`);
    expect(again.text).toContain(`message ${first.message?.id}`);
    await h.call('send_message', { chat: 'me', text: 'ping', allow_duplicate: true });
    expect(h.fake.sent).toHaveLength(2);
  });

  it('warns instead of duplicating when Telegram never answered the first attempt', async () => {
    h = await connect({ env: SEND });
    h.fake.failNextSend = 'timeout';
    const lost = await h.callRaw('send_message', { chat: 'me', text: 'important' });
    expect(lost.isError).toBe(true);
    expect(lost.text).toContain('may or may not have been delivered');

    const retry = await h.callRaw('send_message', { chat: 'me', text: 'important' });
    expect(retry.isError).toBe(true);
    expect(retry.text).toContain('never confirmed');
    expect(h.fake.calls.filter((call) => call.method === 'sendText')).toHaveLength(1);
    expect(h.audit().map((entry) => entry.event)).toEqual(['attempt', 'unconfirmed']);
  });

  it('lets a refused message be retried, because nothing was delivered', async () => {
    h = await connect({ env: SEND });
    h.fake.failNextSend = 'forbidden';
    expect((await h.callRaw('send_message', { chat: 'me', text: 'hello' })).text).toContain('CHAT_WRITE_FORBIDDEN');
    await h.call('send_message', { chat: 'me', text: 'hello' });
    expect(h.fake.sent).toHaveLength(1);
    expect(h.audit().map((entry) => entry.event)).toEqual(['attempt', 'failed', 'attempt', 'ok']);
  });

  it('treats an internal error of Telegram as an unknown outcome too', async () => {
    h = await connect({ env: SEND });
    h.fake.failNextSend = 'internal';
    const lost = await h.callRaw('send_message', { chat: 'me', text: 'important' });
    expect(lost.text).toContain('Telegram failed internally: RPC_CALL_FAIL (500).');
    expect(lost.text).toContain('may or may not have been delivered');
    expect((await h.callRaw('send_message', { chat: 'me', text: 'important' })).text).toContain('never confirmed');
    expect(h.fake.count('sendText')).toBe(1);
  });

  it('passes on how long Telegram wants it to wait', async () => {
    h = await connect({ env: SEND });
    h.fake.failNextSend = 'flood';
    expect((await h.callRaw('send_message', { chat: 'me', text: 'hello' })).text).toContain('wait 30 s');
  });

  it('sends a text once when it passed the checks twice before going out', async () => {
    h = await connect({ env: SEND });
    const service = h.service;
    if (!service) throw new Error('the harness has no service');
    // Two calls both get as far as the confirmation, and both are approved.
    const send = { chat: 'me', text: 'once', silent: false, allowDuplicate: false };
    const first = await service.prepareSend(send);
    const second = await service.prepareSend(send);
    await service.commitSend(first, 'user');
    await expect(service.commitSend(second, 'user')).rejects.toThrow('already sent to this chat');
    expect(h.fake.sent).toHaveLength(1);
  });

  it('holds the send limit at the moment a message goes out, whatever was checked before', async () => {
    h = await connect({ env: { ...SEND, TELEGRAM_SEND_PER_MINUTE: '1' } });
    const service = h.service;
    if (!service) throw new Error('the harness has no service');
    const first = await service.prepareSend({ chat: 'me', text: 'one', silent: false, allowDuplicate: false });
    const second = await service.prepareSend({ chat: 'me', text: 'two', silent: false, allowDuplicate: false });
    await service.commitSend(first, 'user');
    await expect(service.commitSend(second, 'user')).rejects.toThrow('1 messages per minute');
    expect(h.fake.sent).toHaveLength(1);
  });
});

describe('audit log', () => {
  it('records every send with a digest of the text and never the text', async () => {
    h = await connect({ env: SEND });
    const { message } = await h.call('send_message', { chat: 'me', text: 'the launch code is 0000' });
    const [attempt, done] = h.audit();
    expect(attempt).toMatchObject({ tool: 'send_message', event: 'attempt', chat_id: IDS.me, text_chars: 23, confirmed_by: 'not_required' });
    expect(done).toMatchObject({ event: 'ok', message_id: message?.id, text_sha256: attempt?.text_sha256 });
    expect(String(attempt?.text_sha256)).toMatch(/^[0-9a-f]{16}$/);
    const file = h.config.auditFile ?? '';
    expect(readFileSync(file, 'utf8')).not.toContain('launch code');
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('blocks the send when it cannot be written', async () => {
    h = await connect({ env: SEND });
    mkdirSync(h.config.auditFile ?? '', { recursive: true });
    const result = await h.callRaw('send_message', { chat: 'me', text: 'hello' });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('audit log is not writable');
    expect(h.fake.sent).toEqual([]);
    // The failed attempt did not poison the duplicate guard.
    expect(result.text).not.toContain('already sent');
  });

  it('can be switched off', async () => {
    h = await connect({ env: { ...SEND, TELEGRAM_AUDIT_LOG: 'off' } });
    await h.call('send_message', { chat: 'me', text: 'hello' });
    expect(h.config.auditFile).toBeNull();
    expect(existsSync(join(h.config.profileDir, 'audit.log'))).toBe(false);
  });
});

describe('mark_read', () => {
  it('marks a chat as read and records it', async () => {
    h = await connect({ env: { TELEGRAM_ALLOW: 'mark_read' } });
    expect(await h.call('mark_read', { chat: IDS.alice, up_to_id: 105 })).toMatchObject({ marked_read: true, chat: { id: IDS.alice }, up_to_id: 105 });
    expect(h.fake.readMarks).toEqual([{ chatId: IDS.alice, maxId: 105, clearMentions: false }]);
    expect(h.audit().map((entry) => [entry.tool, entry.event])).toEqual([
      ['mark_read', 'attempt'],
      ['mark_read', 'ok'],
    ]);
  });

  it('respects the read rules', async () => {
    h = await connect({ env: { TELEGRAM_ALLOW: 'mark_read', TELEGRAM_EXCLUDE_CHATS: String(IDS.family) } });
    expect((await h.callRaw('mark_read', { chat: IDS.family })).isError).toBe(true);
    expect(h.fake.readMarks).toEqual([]);
  });

  it('says that it cannot mark a forum group as read instead of pretending it did', async () => {
    h = await connect({ env: { TELEGRAM_ALLOW: 'mark_read' } });
    const result = await h.callRaw('mark_read', { chat: IDS.team });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('per topic');
    expect(h.fake.readMarks).toEqual([]);
    expect(h.audit()).toEqual([]);
  });

  it('touches only existing conversations', async () => {
    h = await connect({ env: { TELEGRAM_ALLOW: 'mark_read', TELEGRAM_PUBLIC_LOOKUP: 'true' } });
    expect((await h.callRaw('mark_read', { chat: '@open_channel' })).text).toContain('existing conversations');
    expect(h.fake.readMarks).toEqual([]);
  });
});

describe('download_media', () => {
  const env = { TELEGRAM_ALLOW: 'download', TELEGRAM_MAX_DOWNLOAD_MB: '1' };
  const downloads = (harness: Harness) => (existsSync(harness.config.downloadDir) ? readdirSync(harness.config.downloadDir) : []);

  it('saves a file privately inside the download folder', async () => {
    h = await connect({ env });
    const result = await h.call('download_media', { chat: IDS.alice, message_id: 104 });
    const path = String(result.path);
    expect(result).toMatchObject({ saved: true, bytes: 1200, mime_type: 'application/pdf' });
    expect(path.startsWith(`${realpathSync(h.config.downloadDir)}/`)).toBe(true);
    expect(basename(path)).toBe('telegram_2001_104_booking.pdf');
    expect(statSync(path).size).toBe(1200);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(result.note).toContain('Do not execute');
  });

  it('names a photo that came without a file name', async () => {
    h = await connect({ env });
    expect(basename(String((await h.call('download_media', { chat: IDS.alice, message_id: 103 })).path))).toBe('telegram_2001_103_photo.jpg');
  });

  it('cannot be steered out of the download folder by a hostile file name', async () => {
    h = await connect({ env });
    const result = await h.call('download_media', { chat: IDS.scammer, message_id: 301 });
    const path = String(result.path);
    expect(basename(path)).toBe('telegram_2003_301_authorized_keys');
    expect(path.startsWith(`${realpathSync(h.config.downloadDir)}/`)).toBe(true);
    expect(downloads(h)).toEqual(['telegram_2003_301_authorized_keys']);
    expect(existsSync(join(h.dir, '.ssh'))).toBe(false);
  });

  it('never overwrites an earlier download', async () => {
    h = await connect({ env });
    const first = String((await h.call('download_media', { chat: IDS.alice, message_id: 104 })).path);
    const second = String((await h.call('download_media', { chat: IDS.alice, message_id: 104 })).path);
    expect(second).not.toBe(first);
    expect(downloads(h).sort()).toEqual(['telegram_2001_104_booking-1.pdf', 'telegram_2001_104_booking.pdf']);
  });

  const asked = (harness: Harness) => harness.fake.calls.map((call) => call.method);

  it('refuses a file declared above the size limit without asking for a byte of it', async () => {
    h = await connect({ env });
    const result = await h.callRaw('download_media', { chat: IDS.news, message_id: 5 });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('3.0 MB, above the 1.0 MB limit (TELEGRAM_MAX_DOWNLOAD_MB)');
    expect(asked(h)).not.toContain('download');
    expect(downloads(h)).toEqual([]);
  });

  it.each([
    ['does not say how large it is', 6],
    ['is declared smaller than it is', 7],
  ])('stops at the limit and removes the partial file when a file %s', async (_case, messageId) => {
    h = await connect({ env });
    const result = await h.callRaw('download_media', { chat: IDS.news, message_id: messageId });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('above the 1.0 MB limit');
    expect(asked(h)).toContain('download');
    expect(downloads(h)).toEqual([]);
    expect(h.audit().map((entry) => entry.event)).toEqual(['attempt', 'failed']);
  });

  it('never fetches view-once media, although Telegram would serve it', async () => {
    h = await connect({ env });
    const result = await h.callRaw('download_media', { chat: IDS.alice, message_id: 102 });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('view-once');
    expect(asked(h)).not.toContain('download');
    expect(downloads(h)).toEqual([]);
  });

  it('says so when a message has no file', async () => {
    h = await connect({ env });
    expect((await h.callRaw('download_media', { chat: IDS.alice, message_id: 100 })).text).toContain('no file to download');
    expect(asked(h)).not.toContain('download');
  });

  it('does not fetch a file by the id of a message from another chat', async () => {
    h = await connect({ env });
    // 104 is Alice's booking; ids of private chats are account-wide, so Telegram would find it.
    const result = await h.callRaw('download_media', { chat: IDS.bob, message_id: 104 });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('does not exist in this chat');
    expect(downloads(h)).toEqual([]);
  });

  it('blocks the download when the audit log cannot be written, and leaves no file', async () => {
    h = await connect({ env });
    mkdirSync(h.config.auditFile ?? '', { recursive: true });
    const result = await h.callRaw('download_media', { chat: IDS.alice, message_id: 104 });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('audit log is not writable');
    expect(asked(h)).not.toContain('download');
    expect(downloads(h)).toEqual([]);
  });

  it('saves a file whose name is long in bytes, not in characters', async () => {
    h = await connect({ env });
    // A hundred three-byte letters: within any limit counted in characters, past the 255 bytes a file name may have.
    const booking = h.fake.own(IDS.alice, 104);
    booking.media = { ...booking.media, kind: 'document', selfDestructing: false, spoiler: false, downloadable: true, viewable: false, fileName: Untrusted.of(`${'文'.repeat(100)}.pdf`) };
    const path = String((await h.call('download_media', { chat: IDS.alice, message_id: 104 })).path);
    expect(Buffer.byteLength(basename(path))).toBeLessThanOrEqual(255);
    expect(basename(path)).toMatch(/^telegram_2001_104_文+\.pdf$/u);
    expect(statSync(path).size).toBe(1200);
  });

  it('reports a disk failure without the path, because the file name in it was chosen by the sender', async () => {
    // A download folder that cannot exist: its parent is not a directory.
    h = await connect({ env: { ...env, TELEGRAM_DOWNLOAD_DIR: '/dev/null/downloads' } });
    const result = await h.callRaw('download_media', { chat: IDS.scammer, message_id: 301 });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/^Could not write into the download folder \([A-Z]+\)\. The details are in the server log \(stderr\)\.$/);
    expect(result.text).not.toContain('authorized_keys');
    expect(asked(h)).not.toContain('download');
    // The person running the server still gets the details.
    expect(h.logs.join('\n')).toContain('/dev/null/downloads');
  });
});

describe('send_message: prompts the user turned down', () => {
  it('counts a refused prompt as a send, so a model cannot keep asking until the user gives in', async () => {
    h = await connect({ env: { ...SEND, TELEGRAM_SEND_CHATS: String(IDS.alice), TELEGRAM_SEND_PER_MINUTE: '2' }, confirm: 'decline' });
    for (const text of ['one', 'two']) expect((await h.callRaw('send_message', { chat: IDS.alice, text })).text).toContain('did not approve');
    expect((await h.callRaw('send_message', { chat: IDS.alice, text: 'three' })).text).toContain('2 messages per minute');
    expect(h.prompts).toHaveLength(2);
  });
});

describe('send_message: topics', () => {
  it('takes for a topic only the message that opened one', async () => {
    h = await connect({ env: { ...SEND, TELEGRAM_SEND_CHATS: String(IDS.team) } });
    // 4 is an ordinary message of the forum. Telegram would send a reply to it instead.
    const refused = await h.callRaw('send_message', { chat: IDS.team, text: 'hello', topic_id: 4 });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('4 is not a topic of this chat');
    expect(h.fake.sent).toEqual([]);
    await h.call('send_message', { chat: IDS.team, text: 'hello', topic_id: 3 });
    expect(h.fake.sent[0]?.options.topicId).toBe(3);
  });

  it('reads a topic link to a chat without topics as a link to the chat', async () => {
    h = await connect({ env: { ...SEND, TELEGRAM_SEND_CHATS: '@alice_k' } });
    await h.call('send_message', { chat: 'https://t.me/alice_k/3/103', text: 'hello' });
    expect(h.fake.sent).toEqual([{ chatId: IDS.alice, text: 'hello', options: { replyTo: undefined, topicId: undefined, silent: false } }]);
  });
});

describe('download_media while the server shuts down', () => {
  it('stops writing once the unfinished file has been removed', async () => {
    h = await connect({ env: { TELEGRAM_ALLOW: 'download' } });
    const { service, fake } = h;
    if (!service) throw new Error('the harness has no service');
    // The server is told to stop while a 3 MB file is still coming in.
    let pieces = 0;
    fake.afterChunk = () => {
      if (++pieces === 2) service.discardPartialDownloads();
    };
    const result = await h.callRaw('download_media', { chat: IDS.news, message_id: 6 });
    expect(result.isError).toBe(true);
    // Not a write into a file descriptor that was closed, and may by now belong to another file.
    expect(result.text).toContain('the server is shutting down');
    expect(pieces).toBe(2);
    expect(readdirSync(join(h.dir, 'downloads'))).toEqual([]);
  });
});
