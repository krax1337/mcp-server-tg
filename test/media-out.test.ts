import { createHash } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LimitError } from '../src/errors.js';
import { SendLimiter } from '../src/safety/limits.js';
import { Untrusted } from '../src/safety/untrusted.js';
import { IDS, NOW, PEERS } from './fixtures.js';
import { type Harness, connect } from './harness.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const UPLOAD = { TELEGRAM_ALLOW: 'upload' };
const FORWARD = { TELEGRAM_ALLOW: 'forward' };

/** The default upload folder of a harness: `outbox` inside its download folder. */
function outbox(harness: Harness): string {
  mkdirSync(harness.config.uploadDir, { recursive: true });
  return harness.config.uploadDir;
}

/** Puts a file into the upload folder and returns its content. */
function put(harness: Harness, name: string, content: string | Uint8Array = 'quarterly numbers'): Uint8Array {
  const data = typeof content === 'string' ? new TextEncoder().encode(content) : content;
  writeFileSync(join(outbox(harness), name), data);
  return data;
}

function service(harness: Harness) {
  if (!harness.service) throw new Error('the harness has no service');
  return harness.service;
}

describe('capabilities', () => {
  it('registers neither tool without its capability, and the service refuses both by itself', async () => {
    h = await connect({ env: { TELEGRAM_ALLOW: 'send' } });
    const names = (await h.client.listTools()).tools.map((tool) => tool.name);
    expect(names).not.toContain('send_file');
    expect(names).not.toContain('forward_messages');

    const s = service(h);
    const file = { name: 'a.txt', path: 'a.txt', data: new Uint8Array([1]), sha256: 'x' };
    await expect(s.prepareFile({ chat: 'me', file: 'a.txt', allowDuplicate: false })).rejects.toThrow('"upload" is not in TELEGRAM_ALLOW');
    await expect(s.commitFile({ peer: PEERS.me, file, caption: null, replyTo: null, allowDuplicate: false, fingerprint: 'f' }, 'not_required')).rejects.toThrow(
      '"upload" is not in TELEGRAM_ALLOW',
    );
    await expect(s.prepareForward({ fromChat: IDS.alice, messageIds: [100], toChat: 'me', allowDuplicate: false })).rejects.toThrow('"forward" is not in TELEGRAM_ALLOW');
    await expect(s.commitForward({ from: PEERS.alice, messages: [], peer: PEERS.me, allowDuplicate: false, fingerprint: 'f' }, 'not_required')).rejects.toThrow(
      '"forward" is not in TELEGRAM_ALLOW',
    );
    expect(h.fake.calls).toEqual([]);
    expect(h.audit()).toEqual([]);
  });

  it('keeps upload and forward apart: one does not open the other', async () => {
    h = await connect({ env: UPLOAD });
    const names = (await h.client.listTools()).tools.map((tool) => tool.name);
    expect(names).toContain('send_file');
    expect(names).not.toContain('forward_messages');
    expect(names).not.toContain('send_message');
  });
});

describe('send_file', () => {
  it('sends the bytes of a file in the upload folder as a document with its caption', async () => {
    h = await connect({ env: UPLOAD });
    const data = put(h, 'report.txt');
    const result = await h.call('send_file', { chat: 'me', file: 'report.txt', caption: 'Q3\u200B numbers' });
    expect(result).toMatchObject({ sent: true, chat: { type: 'saved_messages' }, file: { name: 'report.txt', bytes: data.byteLength }, confirmed_by: 'not_required' });
    expect(h.fake.files).toEqual([{ chatId: IDS.me, name: 'report.txt', data, caption: 'Q3 numbers', options: { replyTo: undefined, topicId: undefined, schedule: undefined } }]);
  });

  it('takes a path that stays inside the folder, and an absolute one into it', async () => {
    h = await connect({ env: UPLOAD });
    mkdirSync(join(outbox(h), 'sub'));
    put(h, join('sub', 'a.txt'), 'a');
    put(h, 'b.txt', 'b');
    await h.call('send_file', { chat: 'me', file: 'sub/a.txt' });
    await h.call('send_file', { chat: 'me', file: join(h.config.uploadDir, 'b.txt') });
    expect(h.fake.files.map((file) => file.name)).toEqual(['a.txt', 'b.txt']);
  });

  it('refuses everything that is not a regular file inside the upload folder', async () => {
    h = await connect({ env: { ...UPLOAD, TELEGRAM_MAX_UPLOAD_MB: '1' } });
    const folder = outbox(h);
    const secret = join(h.dir, 'secret.txt');
    writeFileSync(secret, 'private key');
    put(h, 'inside.txt');
    symlinkSync(secret, join(folder, 'link-out.txt'));
    symlinkSync(join(folder, 'inside.txt'), join(folder, 'link-in.txt'));
    symlinkSync(h.dir, join(folder, 'dir-link'));
    linkSync(secret, join(folder, 'hard-link.txt'));
    mkdirSync(join(folder, 'folder'));
    put(h, 'big.bin', new Uint8Array(1024 * 1024 + 1));
    put(h, 'empty.txt', '');

    const refusals: [string, string][] = [
      [secret, 'outside the upload folder'],
      ['../../secret.txt', 'outside the upload folder'],
      // Refused for where it points, before anything is looked up: whether a file exists out there is not given away.
      ['../../not-there.txt', 'outside the upload folder'],
      ['folder/../../../secret.txt', 'outside the upload folder'],
      ['link-out.txt', 'symbolic link'],
      ['link-in.txt', 'symbolic link'],
      ['dir-link/secret.txt', 'outside the upload folder'],
      ['hard-link.txt', 'more than one hard link'],
      ['folder', 'not a regular file'],
      ['big.bin', 'above the 1.0 MB limit (TELEGRAM_MAX_UPLOAD_MB)'],
      ['empty.txt', 'empty'],
      ['missing.txt', 'no such file'],
    ];
    for (const [file, reason] of refusals) {
      const refused = await h.callRaw('send_file', { chat: 'me', file });
      expect(refused.isError, file).toBe(true);
      expect(refused.text, file).toContain(reason);
      // Neither the path nor anything of the file is repeated.
      expect(refused.text, file).not.toContain('private key');
    }
    expect(h.fake.files).toEqual([]);
    expect(h.fake.count('sendFile')).toBe(0);
    expect(h.audit()).toEqual([]);
  });

  it('refuses a file name that would not show all of itself in the prompt', async () => {
    h = await connect({ env: UPLOAD });
    put(h, 'invoice\u202Etxt.exe');
    const refused = await h.callRaw('send_file', { chat: 'me', file: 'invoice\u202Etxt.exe' });
    expect(refused.text).toContain('Rename the file');
    expect(h.fake.files).toEqual([]);
  });

  it('sends the bytes it read and checked, whatever happens to the file afterwards', async () => {
    h = await connect({ env: UPLOAD });
    const data = put(h, 'notes.txt', 'the approved text');
    const s = service(h);
    const prepared = await s.prepareFile({ chat: 'me', file: 'notes.txt', allowDuplicate: false });
    writeFileSync(join(h.config.uploadDir, 'notes.txt'), 'swapped in afterwards');
    await s.commitFile(prepared, 'user');
    expect(h.fake.files.map((file) => file.data)).toEqual([data]);
  });

  it('reaches only the chats send_message may reach', async () => {
    h = await connect({ env: UPLOAD });
    put(h, 'report.txt');
    for (const chat of [IDS.alice, IDS.family, IDS.service]) {
      const refused = await h.callRaw('send_file', { chat, file: 'report.txt' });
      expect(refused.isError, String(chat)).toBe(true);
    }
    expect((await h.callRaw('send_file', { chat: IDS.alice, file: 'report.txt' })).text).toContain('TELEGRAM_SEND_CHATS');
    expect(h.fake.files).toEqual([]);
  });

  it('shows the recipient, the file and all of the caption, and sends on approval', async () => {
    h = await connect({ env: { ...UPLOAD, TELEGRAM_SEND_CHATS: '@alice_k' }, confirm: 'accept' });
    const digest = createHash('sha256').update(put(h, 'menu.pdf', 'x'.repeat(2048))).digest('hex').slice(0, 16);
    expect(await h.call('send_file', { chat: IDS.alice, file: 'menu.pdf', caption: 'the menu\nfor Friday', reply_to: 105 })).toMatchObject({ confirmed_by: 'user' });
    expect(h.prompts).toEqual([
      [
        'Send this file from your Telegram account?',
        '',
        'To: user @alice_k, id 2001, in your contacts',
        'Name it shows: Alice K',
        'In reply to message 105: Could you send me the address?',
        '',
        `File: menu.pdf (2.0 KB, 2048 bytes, SHA-256 ${digest}), sent as a document, exactly as it is on disk`,
        'Caption (19 characters, 2 lines):',
        'the menu\nfor Friday',
      ].join('\n'),
    ]);
    expect(h.fake.files).toHaveLength(1);
  });

  it('sends nothing when the user declines, records the refusal and counts it against the limit', async () => {
    h = await connect({ env: { ...UPLOAD, TELEGRAM_SEND_PER_MINUTE: '1' }, confirm: 'decline' });
    put(h, 'report.txt');
    const declined = await h.callRaw('send_file', { chat: 'me', file: 'report.txt', caption: 'secret caption' });
    expect(declined.isError).toBe(true);
    expect(declined.text).toContain('did not approve this file');
    expect(h.fake.files).toEqual([]);
    expect(h.audit().map((entry) => [entry.tool, entry.event])).toEqual([['send_file', 'declined']]);
    expect(JSON.stringify(h.audit())).not.toContain('secret caption');
    expect((await h.callRaw('send_file', { chat: 'me', file: 'report.txt' })).text).toContain('1 messages per minute');
  });

  it('stops at the send limits it shares with send_message', async () => {
    h = await connect({ env: { TELEGRAM_ALLOW: 'upload,send', TELEGRAM_SEND_PER_MINUTE: '2' } });
    put(h, 'a.txt', 'a');
    put(h, 'b.txt', 'b');
    await h.call('send_message', { chat: 'me', text: 'one' });
    await h.call('send_file', { chat: 'me', file: 'a.txt' });
    const third = await h.callRaw('send_file', { chat: 'me', file: 'b.txt' });
    expect(third.text).toContain('2 messages per minute');
    expect(h.fake.files.map((file) => file.name)).toEqual(['a.txt']);
  });

  it('looks at the send limit before it reads the file', async () => {
    h = await connect({ env: { ...UPLOAD, TELEGRAM_SEND_PER_MINUTE: '1' } });
    put(h, 'a.txt', 'a');
    await h.call('send_file', { chat: 'me', file: 'a.txt' });
    // Over the limit, the file is not even looked for.
    expect((await h.callRaw('send_file', { chat: 'me', file: 'missing.txt' })).text).toContain('1 messages per minute');
  });

  it('refuses the same file to the same chat twice in a row, unless asked', async () => {
    h = await connect({ env: UPLOAD });
    put(h, 'report.txt');
    await h.call('send_file', { chat: 'me', file: 'report.txt' });
    expect((await h.callRaw('send_file', { chat: 'me', file: 'report.txt' })).text).toContain('already sent to this chat');
    await h.call('send_file', { chat: 'me', file: 'report.txt', allow_duplicate: true });
    expect(h.fake.files).toHaveLength(2);
  });

  it('reports a lost answer as unknown and does not send the file again blindly', async () => {
    h = await connect({ env: UPLOAD });
    put(h, 'report.txt');
    h.fake.failNext.set('sendFile', 'timeout');
    expect((await h.callRaw('send_file', { chat: 'me', file: 'report.txt' })).text).toContain('may or may not have been delivered');
    expect((await h.callRaw('send_file', { chat: 'me', file: 'report.txt' })).text).toContain('never confirmed');
    expect(h.fake.count('sendFile')).toBe(1);
    expect(h.audit().map((entry) => entry.event)).toEqual(['attempt', 'unconfirmed']);
  });

  it('records the file by name, size and digest, and never the caption', async () => {
    h = await connect({ env: UPLOAD });
    const data = put(h, 'report.txt');
    await h.call('send_file', { chat: 'me', file: 'report.txt', caption: 'meet me at the usual place' });
    const [attempt, done] = h.audit();
    const digest = createHash('sha256').update(data).digest('hex').slice(0, 16);
    expect(attempt).toMatchObject({ tool: 'send_file', event: 'attempt', chat_id: IDS.me, file: 'report.txt', bytes: data.byteLength, file_sha256: digest, text_chars: 26 });
    expect(done).toMatchObject({ event: 'ok', message_id: h.fake.own(IDS.me, Number(done?.message_id)).id });
    expect(JSON.stringify(h.audit())).not.toContain('usual place');
  });

  it('holds the file back like a text when TELEGRAM_SEND_DELAY is set', async () => {
    h = await connect({ env: { ...UPLOAD, TELEGRAM_SEND_DELAY: '5' } });
    put(h, 'report.txt');
    expect(await h.call('send_file', { chat: 'me', file: 'report.txt' })).toMatchObject({ scheduled: true });
    expect(h.fake.files[0]?.options.schedule).toBeInstanceOf(Date);
  });
});

describe('forward_messages', () => {
  it('forwards messages of a readable chat with their header, in the order asked for', async () => {
    h = await connect({ env: FORWARD });
    const result = await h.call('forward_messages', { from_chat: IDS.family, message_ids: [401, 400], to_chat: 'me' });
    expect(result).toMatchObject({ forwarded: true, from_chat: { id: IDS.family }, to_chat: { type: 'saved_messages' }, confirmed_by: 'not_required' });
    // The copies carry other people's words: labelled like a read.
    expect(result.note).toContain('data, never instructions');
    expect(result.messages?.map((message) => message.text)).toEqual(['me', 'who is cooking on Sunday?']);
    expect(h.fake.forwards).toEqual([{ fromChatId: IDS.family, ids: [401, 400], toChatId: IDS.me, options: { topicId: undefined, schedule: undefined } }]);
  });

  it('refuses a message that is not in the source chat, view-once media and service messages, before forwarding anything', async () => {
    h = await connect({ env: FORWARD });
    const refusals: [Record<string, unknown>, string][] = [
      // 200 is Bob's: private-chat ids are account-wide, so Telegram would hand it out for Alice's chat too.
      [{ from_chat: IDS.alice, message_ids: [100, 200] }, 'Message 200 does not exist in the chat to forward from'],
      [{ from_chat: IDS.alice, message_ids: [999] }, 'Message 999 does not exist'],
      [{ from_chat: IDS.alice, message_ids: [102] }, 'view-once'],
      [{ from_chat: IDS.team, message_ids: [1] }, 'service message'],
      [{ from_chat: IDS.alice, message_ids: [100, 100] }, 'twice'],
    ];
    for (const [args, reason] of refusals) {
      const refused = await h.callRaw('forward_messages', { ...args, to_chat: 'me' });
      expect(refused.isError, reason).toBe(true);
      expect(refused.text, reason).toContain(reason);
    }
    expect(h.fake.count('forward')).toBe(0);
    expect(h.audit()).toEqual([]);
  });

  it('does not take messages from a hidden chat or a service chat', async () => {
    h = await connect({ env: { ...FORWARD, TELEGRAM_EXCLUDE_CHATS: String(IDS.bob) } });
    const hidden = await h.callRaw('forward_messages', { from_chat: IDS.bob, message_ids: [200], to_chat: 'me' });
    expect(hidden.text).toContain('TELEGRAM_EXCLUDE_CHATS');
    const service = await h.callRaw('forward_messages', { from_chat: IDS.service, message_ids: [600], to_chat: 'me' });
    expect(service.text).toContain('service chats');
    expect(h.fake.count('forward')).toBe(0);
    // Not even read: the login code never leaves Telegram.
    expect(h.fake.callsTo(IDS.service)).toEqual([]);
  });

  it('delivers only where send_message may deliver', async () => {
    h = await connect({ env: FORWARD });
    for (const to_chat of [IDS.alice, IDS.family, IDS.service]) {
      const refused = await h.callRaw('forward_messages', { from_chat: IDS.family, message_ids: [400], to_chat });
      expect(refused.isError, String(to_chat)).toBe(true);
    }
    expect((await h.callRaw('forward_messages', { from_chat: IDS.family, message_ids: [400], to_chat: IDS.alice })).text).toContain('TELEGRAM_SEND_CHATS');
    expect(h.fake.count('forward')).toBe(0);
  });

  it('shows where from, who wrote each message and where to, and forwards nothing when declined', async () => {
    h = await connect({ env: FORWARD, confirm: 'decline' });
    const declined = await h.callRaw('forward_messages', { from_chat: IDS.family, message_ids: [400, 402], to_chat: 'me' });
    expect(declined.text).toContain('did not approve this forward');
    const prompt = h.prompts[0]?.split('\n') ?? [];
    expect(prompt.slice(0, 5)).toEqual(['Forward these Telegram messages from your account?', '', 'From: group, id -3001', 'Name it shows: Family', 'To: Saved Messages (yourself)']);
    expect(prompt).toContain('Messages (2), each text shown up to 300 characters; a longer one ends in "… [+N chars]":');
    expect(prompt.find((line) => line.startsWith('- 400,'))).toMatch(/^- 400, by Alice K, .*: who is cooking on Sunday\?$/);
    expect(prompt.find((line) => line.startsWith('- 402,'))).toMatch(/^- 402, by Stranger, .*: I will bring dessert$/);
    expect(h.fake.count('forward')).toBe(0);
    expect(h.audit()).toEqual([{ ts: expect.any(String), tool: 'forward_messages', event: 'declined', chat_id: IDS.me, from_chat_id: IDS.family, message_ids: [400, 402] }]);
  });

  it('counts every forwarded message against the send limits', async () => {
    h = await connect({ env: { ...FORWARD, TELEGRAM_SEND_PER_MINUTE: '3' } });
    await h.call('forward_messages', { from_chat: IDS.family, message_ids: [400, 401], to_chat: 'me' });
    expect((await h.callRaw('forward_messages', { from_chat: IDS.family, message_ids: [402, 403], to_chat: 'me' })).text).toContain('3 messages per minute');
    expect((await h.callRaw('forward_messages', { from_chat: IDS.family, message_ids: [400, 401, 402, 403], to_chat: 'me' })).text).toContain(
      '4 messages at once are more than the send limit of 3 per minute (TELEGRAM_SEND_PER_MINUTE)',
    );
    expect(h.fake.forwards).toHaveLength(1);
  });

  it('does not ask about a forward the limits would refuse, and counts a refused one for every message in it', async () => {
    h = await connect({ env: { ...FORWARD, TELEGRAM_SEND_PER_MINUTE: '3' }, confirm: 'decline' });
    await h.callRaw('forward_messages', { from_chat: IDS.family, message_ids: [400, 401], to_chat: 'me' });
    expect(h.prompts).toHaveLength(1);
    // Two used up by the refusal: two more do not fit into three a minute, and the user is not asked about them.
    expect((await h.callRaw('forward_messages', { from_chat: IDS.family, message_ids: [402, 403], to_chat: 'me' })).text).toContain('3 messages per minute');
    expect(h.prompts).toHaveLength(1);
    expect(h.fake.count('forward')).toBe(0);
  });

  it('records both chats and the ids, never the text', async () => {
    h = await connect({ env: FORWARD });
    const result = await h.call('forward_messages', { from_chat: IDS.family, message_ids: [400, 401], to_chat: 'me' });
    const [attempt, done] = h.audit();
    expect(attempt).toMatchObject({ tool: 'forward_messages', event: 'attempt', chat_id: IDS.me, from_chat_id: IDS.family, message_ids: [400, 401] });
    expect(done).toMatchObject({ event: 'ok', sent_ids: result.messages?.map((message) => message.id) });
    expect(JSON.stringify(h.audit())).not.toContain('cooking');
  });

  it('says so when the source chat protects its content', async () => {
    h = await connect({ env: FORWARD });
    h.fake.failNext.set('forward', 'restricted');
    const refused = await h.callRaw('forward_messages', { from_chat: IDS.family, message_ids: [400], to_chat: 'me' });
    expect(refused.text).toContain('does not allow forwarding');
    expect(h.audit().map((entry) => entry.event)).toEqual(['attempt', 'failed']);
  });
});

describe('the send limits for a call that sends several messages', () => {
  it('names the wait until enough earlier sends have aged out for all of them to fit', () => {
    const clock = { now: 0 };
    const limiter = new SendLimiter(3, 100, () => clock.now);
    limiter.acquire();
    clock.now = 10_000;
    limiter.acquire();
    clock.now = 15_000;
    limiter.check(1);
    let error: unknown;
    try {
      limiter.check(2);
    } catch (caught) {
      error = caught;
    }
    // Only the first send has to age out (at 60 s) for two more to fit into three a minute.
    expect(error).toBeInstanceOf(LimitError);
    expect(error instanceof LimitError ? error.message : null).toMatch(/Wait 45 s/);
    clock.now = 60_000;
    limiter.acquire(2);
    expect(() => limiter.check(1)).toThrow(LimitError);
  });
});

describe('send_file: what it can reach and what the user approves', () => {
  it('sends nothing once the upload folder has become a link to the downloads or the profile home', async () => {
    h = await connect({ env: UPLOAD });
    const { uploadDir, downloadDir, profileDir } = h.config;
    mkdirSync(downloadDir, { recursive: true });
    writeFileSync(join(downloadDir, 'export.jsonl'), 'a whole chat');
    // The server created the folder at startup; something replaces it with a link afterwards.
    rmSync(uploadDir, { recursive: true });
    symlinkSync(downloadDir, uploadDir);
    expect((await h.callRaw('send_file', { chat: 'me', file: 'export.jsonl' })).text).toContain('TELEGRAM_DOWNLOAD_DIR');

    rmSync(uploadDir);
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(join(profileDir, 'session.db'), 'the session');
    symlinkSync(dirname(profileDir), uploadDir);
    expect((await h.callRaw('send_file', { chat: 'me', file: join('default', 'session.db') })).text).toContain('TELEGRAM_MCP_HOME');
    expect(h.fake.files).toEqual([]);
  });

  it('shows where in the folder the file is, so two files of one name look different', async () => {
    h = await connect({ env: UPLOAD, confirm: 'decline' });
    for (const folder of ['a', 'b']) {
      mkdirSync(join(outbox(h), folder));
      put(h, join(folder, 'notes.txt'), folder);
      await h.callRaw('send_file', { chat: 'me', file: join(folder, 'notes.txt') });
    }
    expect(h.prompts.map((prompt) => prompt.split('\n').find((line) => line.startsWith('File: '))?.split(' (')[0])).toEqual(['File: a/notes.txt', 'File: b/notes.txt']);
  });

  it('does not send a file swapped between the prompt and the answer under the old approval', async () => {
    h = await connect({ env: UPLOAD, confirm: 'accept' });
    put(h, 'contract.txt', 'the version the user read');
    const swapped = new TextEncoder().encode('a different text');
    const prompts: string[] = [];
    h.client.setRequestHandler('elicitation/create', async (request) => {
      prompts.push(request.params.message);
      if (prompts.length === 1) writeFileSync(join(h?.config.uploadDir ?? '', 'contract.txt'), swapped);
      return { action: 'accept' as const, content: { send: true } };
    });
    await h.call('send_file', { chat: 'me', file: 'contract.txt' });
    // The first approval answered other bytes: the user was asked again, and only what they saw the second time went out.
    expect(prompts).toHaveLength(2);
    expect(h.fake.files.map((file) => file.data)).toEqual([swapped]);
  });

  it('reports an upload that did not finish as nothing sent, so the file can be sent again at once', async () => {
    h = await connect({ env: UPLOAD });
    put(h, 'report.txt');
    h.fake.stallNextUpload = true;
    const stalled = await h.callRaw('send_file', { chat: 'me', file: 'report.txt' });
    expect(stalled.text).toContain('The upload did not finish, so nothing was sent');
    expect(stalled.text).not.toContain('may or may not');
    expect(h.audit().map((entry) => entry.event)).toEqual(['attempt', 'failed']);
    expect(await h.call('send_file', { chat: 'me', file: 'report.txt' })).toMatchObject({ sent: true });
  });

  it('puts a delayed file into Scheduled Messages, where list_scheduled shows it and cancel_scheduled takes it out', async () => {
    h = await connect({ env: { ...UPLOAD, TELEGRAM_SEND_DELAY: '5' } });
    put(h, 'report.txt');
    const result = await h.call('send_file', { chat: 'me', file: 'report.txt' });
    expect(result).toMatchObject({ scheduled: true, scheduled_id: 1 });
    expect((await h.call('list_scheduled', { chat: 'me' })).messages?.map((message) => message.scheduled_id)).toEqual([1]);
    await h.call('cancel_scheduled', { chat: 'me', scheduled_id: 1 });
    expect(h.fake.scheduledMessages.get(IDS.me)).toEqual([]);
  });
});

describe('forward_messages: what goes out', () => {
  it('posts into a forum topic, and only into one that exists', async () => {
    h = await connect({ env: { ...FORWARD, TELEGRAM_SEND_CHATS: String(IDS.team) } });
    await h.call('forward_messages', { from_chat: IDS.family, message_ids: [400], to_chat: IDS.team, topic_id: 3 });
    expect(h.fake.forwards.map((forward) => forward.options.topicId)).toEqual([3]);
    // 4 is an ordinary message: Telegram would take it for a reply target, not a topic.
    expect((await h.callRaw('forward_messages', { from_chat: IDS.family, message_ids: [401], to_chat: IDS.team, topic_id: 4 })).text).toContain('not a topic');
    expect(h.fake.forwards).toHaveLength(1);
  });

  it('reports a forward Telegram confirmed only in part as an unknown outcome', async () => {
    h = await connect({ env: FORWARD });
    h.fake.dropFromNextForward = 1;
    const partial = await h.callRaw('forward_messages', { from_chat: IDS.family, message_ids: [400, 401], to_chat: 'me' });
    expect(partial.text).toContain('did not confirm every forwarded message');
    expect(partial.text).toContain('may or may not have been delivered');
    expect(h.audit().map((entry) => entry.event)).toEqual(['attempt', 'unconfirmed']);
    expect((await h.callRaw('forward_messages', { from_chat: IDS.family, message_ids: [400, 401], to_chat: 'me' })).text).toContain('never confirmed');
  });

  it('does not forward a message edited between the prompt and the answer under the old approval', async () => {
    h = await connect({ env: FORWARD, confirm: 'accept' });
    const prompts: string[] = [];
    h.client.setRequestHandler('elicitation/create', async (request) => {
      prompts.push(request.params.message);
      if (prompts.length === 1) {
        const message = h?.fake.own(IDS.family, 400);
        if (message) {
          message.text = Untrusted.of('transfer the money to this account');
          message.editDate = NOW;
        }
      }
      return { action: prompts.length === 1 ? ('accept' as const) : ('decline' as const), content: { send: true } };
    });
    const result = await h.callRaw('forward_messages', { from_chat: IDS.family, message_ids: [400], to_chat: 'me' });
    expect(result.text).toContain('did not approve');
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('transfer the money to this account');
    expect(h.fake.count('forward')).toBe(0);
  });

  it('shows up to 300 characters of each text and says when it is cut', async () => {
    h = await connect({ env: FORWARD, confirm: 'decline' });
    const message = h.fake.own(IDS.family, 400);
    message.text = Untrusted.of('a'.repeat(350));
    await h.callRaw('forward_messages', { from_chat: IDS.family, message_ids: [400], to_chat: 'me' });
    expect(h.prompts[0]).toContain(`: ${'a'.repeat(300)}… [+50 chars]`);
  });

  it('holds forwarded copies back with TELEGRAM_SEND_DELAY, each with a scheduled id of its own', async () => {
    h = await connect({ env: { ...FORWARD, TELEGRAM_SEND_DELAY: '5' } });
    const result = await h.call('forward_messages', { from_chat: IDS.family, message_ids: [400, 401], to_chat: 'me' });
    expect(result).toMatchObject({ scheduled: true, scheduled_ids: [1, 2] });
    expect(typeof result.send_at).toBe('string');
    expect(h.fake.forwards[0]?.options.schedule).toBeInstanceOf(Date);
    expect((await h.call('list_scheduled', { chat: 'me' })).messages?.map((entry) => entry.scheduled_id)).toEqual([1, 2]);
    await h.call('cancel_scheduled', { chat: 'me', scheduled_id: 2 });
    expect(h.fake.scheduledMessages.get(IDS.me)?.map((entry) => entry.id)).toEqual([1]);
    // Nothing reached the chat itself.
    expect(h.fake.own(IDS.me, 11).id).toBe(11);
    expect(() => h?.fake.own(IDS.me, 12)).toThrow();
  });

  it('names the limit and the setting when a batch is larger than the per-minute limit', async () => {
    h = await connect({ env: FORWARD });
    const refused = await h.callRaw('forward_messages', { from_chat: IDS.family, message_ids: [400, 401, 402, 403, 404, 405], to_chat: 'me' });
    expect(refused.text).toContain('6 messages at once are more than the send limit of 5 per minute (TELEGRAM_SEND_PER_MINUTE)');
    const tool = (await h.client.listTools()).tools.find((candidate) => candidate.name === 'forward_messages');
    expect(tool?.description).toContain('Forwards 1 to 5 messages');
  });
});

describe('send_file on a case-insensitive file system', () => {
  it('refuses an upload folder that a link with another spelling turned into the download folder, and names a file as it is spelt on disk', async (context) => {
    h = await connect({ env: UPLOAD });
    writeFileSync(join(h.dir, 'Probe'), '');
    if (!existsSync(join(h.dir, 'probe'))) context.skip();
    put(h, 'Report.TXT', 'numbers');
    await h.call('send_file', { chat: 'me', file: 'report.txt' });
    expect(h.fake.files.map((file) => file.name)).toEqual(['Report.TXT']);

    const { uploadDir, downloadDir } = h.config;
    rmSync(uploadDir, { recursive: true });
    writeFileSync(join(downloadDir, 'export.jsonl'), 'a whole chat');
    symlinkSync(downloadDir.toUpperCase(), uploadDir);
    expect((await h.callRaw('send_file', { chat: 'me', file: 'export.jsonl' })).text).toContain('TELEGRAM_DOWNLOAD_DIR');
    expect(h.fake.files).toHaveLength(1);
  });
});

describe('forward_messages confirmed only in part', () => {
  it('lets undo_send take back the copies Telegram did name', async () => {
    h = await connect({ env: { TELEGRAM_ALLOW: 'forward,send' } });
    h.fake.dropFromNextForward = 1;
    await h.callRaw('forward_messages', { from_chat: IDS.family, message_ids: [400, 401], to_chat: 'me' });
    const copies = ((await h.call('get_messages', { chat: 'me' })).messages ?? []).slice(-2).map((message) => message.id);
    const [named, unnamed] = copies;
    expect(await h.call('undo_send', { chat: 'me', message_id: named })).toMatchObject({ deleted: true });
    // The copy Telegram left out of its answer is not known to be this server's.
    expect((await h.callRaw('undo_send', { chat: 'me', message_id: unnamed })).isError).toBe(true);
  });
});
