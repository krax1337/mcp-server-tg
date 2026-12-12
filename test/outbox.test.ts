import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { formatDate } from '../src/tools/views.js';
import { checkReading } from '../src/cli/status.js';
import { IDS, NOW, PEERS } from './fixtures.js';
import { type Harness, type HarnessOptions, connect } from './harness.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const MINUTE = 60_000;
const SEND = { TELEGRAM_ALLOW: 'send' };
const TO_ALICE = { ...SEND, TELEGRAM_SEND_CHATS: '@alice_k' };
/** A send time `minutes` after the test clock started, as the model would write it. */
const at = (minutes: number): string => new Date(NOW.getTime() + minutes * MINUTE).toISOString();

/** A harness whose service clock the test moves itself. */
async function clocked(options: HarnessOptions = {}): Promise<{ h: Harness; advance: (minutes: number) => void }> {
  let now = NOW.getTime();
  const harness = await connect({ ...options, now: () => now });
  return { h: harness, advance: (minutes) => void (now += minutes * MINUTE) };
}

function serviceOf(harness: Harness) {
  if (!harness.service) throw new Error('the harness has no service');
  return harness.service;
}

describe('send_message with send_at', () => {
  it('schedules the message in Telegram instead of sending it, and says so', async () => {
    ({ h } = await clocked({ env: SEND }));
    const result = await h.call('send_message', { chat: 'me', text: 'renew the passport', send_at: at(90) });
    expect(result).toMatchObject({
      scheduled: true,
      chat: { type: 'saved_messages' },
      send_at: formatDate(new Date(at(90))),
      scheduled_id: 1,
      confirmed_by: 'not_required',
    });
    expect(result.sent).toBeUndefined();
    expect(result.note).toContain("Scheduled Messages");
    // Handed to Telegram as a schedule, with nothing about link previews.
    expect(h.fake.sent).toEqual([{ chatId: IDS.me, text: 'renew the passport', options: { silent: false, schedule: new Date(at(90)) } }]);
    expect(Object.keys(h.fake.sent[0]?.options ?? {}).sort()).toEqual(['replyTo', 'schedule', 'silent', 'topicId']);
    // Nothing appeared in the chat itself.
    const { messages } = await h.call('get_messages', { chat: 'me', limit: 5 });
    expect(messages?.map((message) => message.text)).not.toContain('renew the passport');
  });

  it('writes the send time into the audit log, and never the text', async () => {
    ({ h } = await clocked({ env: SEND }));
    await h.call('send_message', { chat: 'me', text: 'a private reminder', send_at: at(90) });
    expect(h.audit().map((entry) => [entry.tool, entry.event, entry.send_at, entry.message_id])).toEqual([
      ['send_message', 'attempt', at(90), undefined],
      ['send_message', 'ok', at(90), 1],
    ]);
    expect(readFileSync(h.config.auditFile ?? '', 'utf8')).not.toContain('private reminder');
  });

  it('goes through the confirmation, which says when it goes out', async () => {
    ({ h } = await clocked({ env: TO_ALICE, confirm: 'accept' }));
    expect(await h.call('send_message', { chat: IDS.alice, text: 'Happy birthday!', send_at: at(120) })).toMatchObject({ scheduled: true, confirmed_by: 'user' });
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]).toContain(`Scheduled for ${formatDate(new Date(at(120)))}: Telegram delivers it then.`);
    expect(h.audit().at(-1)).toMatchObject({ event: 'ok', confirmed_by: 'user', send_at: at(120) });
  });

  it('schedules nothing when the user declines', async () => {
    ({ h } = await clocked({ env: TO_ALICE, confirm: 'decline' }));
    expect((await h.callRaw('send_message', { chat: IDS.alice, text: 'Happy birthday!', send_at: at(120) })).text).toContain('did not approve');
    expect(h.fake.sent).toEqual([]);
    expect(h.audit().map((entry) => entry.event)).toEqual(['declined']);
  });

  it('reaches only the chats of TELEGRAM_SEND_CHATS', async () => {
    ({ h } = await clocked({ env: SEND }));
    const refused = await h.callRaw('send_message', { chat: IDS.alice, text: 'later', send_at: at(30) });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('TELEGRAM_SEND_CHATS');
    expect(h.fake.count('sendText')).toBe(0);
    expect(h.audit()).toEqual([]);
  });

  it('counts against the same limits as a send at once', async () => {
    ({ h } = await clocked({ env: { ...SEND, TELEGRAM_SEND_PER_MINUTE: '1' } }));
    await h.call('send_message', { chat: 'me', text: 'one', send_at: at(30) });
    expect((await h.callRaw('send_message', { chat: 'me', text: 'two', send_at: at(40) })).text).toContain('1 messages per minute');
    expect((await h.callRaw('send_message', { chat: 'me', text: 'three' })).text).toContain('1 messages per minute');
    expect(h.fake.sent).toHaveLength(1);
  });

  it('stops at the daily limit too', async () => {
    ({ h } = await clocked({ env: { ...SEND, TELEGRAM_SEND_PER_MINUTE: '60', TELEGRAM_SEND_PER_DAY: '2' } }));
    await h.call('send_message', { chat: 'me', text: 'one', send_at: at(30) });
    await h.call('send_message', { chat: 'me', text: 'two' });
    expect((await h.callRaw('send_message', { chat: 'me', text: 'three', send_at: at(30) })).text).toContain('2 messages in 24 hours');
  });

  it('is held by the duplicate guard like a send at once', async () => {
    ({ h } = await clocked({ env: SEND }));
    await h.call('send_message', { chat: 'me', text: 'ping', send_at: at(30) });
    expect((await h.callRaw('send_message', { chat: 'me', text: 'ping' })).text).toContain('already sent to this chat');
    expect((await h.callRaw('send_message', { chat: 'me', text: 'ping', send_at: at(60) })).text).toContain('already sent to this chat');
    expect(h.fake.sent).toHaveLength(1);
  });

  it('keeps the duplicate guard armed when Telegram never answered', async () => {
    ({ h } = await clocked({ env: SEND }));
    h.fake.failNext.set('sendText', 'timeout');
    const lost = await h.callRaw('send_message', { chat: 'me', text: 'important', send_at: at(30) });
    expect(lost.isError).toBe(true);
    expect(lost.text).toContain('may or may not have been scheduled');
    expect(lost.text).toContain('list_scheduled');
    expect((await h.callRaw('send_message', { chat: 'me', text: 'important', send_at: at(30) })).text).toContain('never confirmed');
    expect(h.fake.count('sendText')).toBe(1);
    expect(h.audit().map((entry) => [entry.event, entry.send_at])).toEqual([
      ['attempt', at(30)],
      ['unconfirmed', at(30)],
    ]);
  });

  it('refuses a time that has passed, is less than a minute ahead or more than a year ahead', async () => {
    ({ h } = await clocked({ env: SEND }));
    const refusals: [string, string][] = [
      [at(-60), 'this time has passed'],
      [new Date(NOW.getTime() + 30_000).toISOString(), 'at least a minute from now'],
      [at(366 * 24 * 60), 'more than 365 days ahead'],
    ];
    for (const [sendAt, reason] of refusals) {
      const refused = await h.callRaw('send_message', { chat: 'me', text: 'x', send_at: sendAt });
      expect(refused.isError, sendAt).toBe(true);
      expect(refused.text, sendAt).toContain(reason);
    }
    // The edges themselves are fine.
    await h.call('send_message', { chat: 'me', text: 'soon', send_at: at(1) });
    await h.call('send_message', { chat: 'me', text: 'late', send_at: at(365 * 24 * 60) });
    expect(h.fake.sent.map((sent) => sent.text)).toEqual(['soon', 'late']);
  });

  it('refuses a time that came within the minute while the user was reading the prompt', async () => {
    let clock: { advance: (minutes: number) => void };
    ({ h, ...clock } = await clocked({ env: SEND, confirm: 'accept' }));
    const harness = h;
    // The user takes a minute over the prompt; the confirmation round then checks the time again.
    harness.client.setRequestHandler('elicitation/create', async (request) => {
      harness.prompts.push(request.params.message);
      clock.advance(1);
      return { action: 'accept' as const, content: { send: true } };
    });
    const refused = await h.callRaw('send_message', { chat: 'me', text: 'x', send_at: at(1.5) });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('at least a minute from now');
    expect(h.prompts).toHaveLength(1);
    expect(h.fake.sent).toEqual([]);
    expect(h.audit()).toEqual([]);
  });

  it('says so when Telegram delivered at once what was meant to wait, and files it for undo_send', async () => {
    ({ h } = await clocked({ env: { ...SEND, TELEGRAM_SEND_DELAY: '1' } }));
    // The computer's clock is behind Telegram's: the time asked for has passed by Telegram's.
    h.fake.scheduleDeliversAtOnce = true;
    const result = await h.call('send_message', { chat: 'me', text: 'hello' });
    expect(result).toMatchObject({ sent: true, message: { text: 'hello' } });
    expect(result.scheduled).toBeUndefined();
    expect(result.note).toContain('Telegram delivered it at once');
    const id = result.message?.id;
    expect((await h.callRaw('cancel_scheduled', { chat: 'me', scheduled_id: id })).text).toContain('not scheduled by this server');
    expect(await h.call('undo_send', { chat: 'me', message_id: id })).toMatchObject({ deleted: true });
  });
});

describe('TELEGRAM_SEND_DELAY', () => {
  const DELAYED = { ...SEND, TELEGRAM_SEND_DELAY: '15' };

  it('schedules every send that many minutes ahead', async () => {
    ({ h } = await clocked({ env: DELAYED }));
    const result = await h.call('send_message', { chat: 'me', text: 'hello' });
    expect(result).toMatchObject({ scheduled: true, send_at: formatDate(new Date(at(15))) });
    expect(h.fake.sent[0]?.options.schedule).toEqual(new Date(at(15)));
  });

  it('refuses a send_at inside the window, naming the setting', async () => {
    ({ h } = await clocked({ env: DELAYED }));
    const refused = await h.callRaw('send_message', { chat: 'me', text: 'hello', send_at: at(10) });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('TELEGRAM_SEND_DELAY');
    expect(h.fake.sent).toEqual([]);
    await h.call('send_message', { chat: 'me', text: 'hello', send_at: at(20) });
    expect(h.fake.sent[0]?.options.schedule).toEqual(new Date(at(20)));
  });

  it('counts the delay from the moment the message is handed over, not from the prompt', async () => {
    let clock: { advance: (minutes: number) => void };
    ({ h, ...clock } = await clocked({ env: DELAYED }));
    const service = serviceOf(h);
    const prepared = await service.prepareSend({ chat: 'me', text: 'x', silent: false, allowDuplicate: false });
    clock.advance(5);
    await service.commitSend(prepared, 'user');
    expect(h.fake.sent[0]?.options.schedule).toEqual(new Date(at(20)));
  });

  it('tells the user in the prompt how long they have to cancel', async () => {
    ({ h } = await clocked({ env: { ...DELAYED, TELEGRAM_SEND_CHATS: '@alice_k' }, confirm: 'accept' }));
    await h.call('send_message', { chat: IDS.alice, text: 'hello' });
    expect(h.prompts[0]).toContain("Goes out 15 minutes after you approve (TELEGRAM_SEND_DELAY). Until then you can cancel it in the chat's Scheduled Messages.");
  });

  it('is shown by get_me next to the other send settings', async () => {
    ({ h } = await clocked({ env: DELAYED }));
    expect(await h.call('get_me')).toMatchObject({ access: { confirm_send: 'auto', send_delay_minutes: 15 } });
  });
});

describe('list_scheduled', () => {
  it("lists one chat's scheduled messages, soonest first, and no other chat's", async () => {
    ({ h } = await clocked({ env: SEND }));
    // Scheduled by the user in Telegram, not through this server.
    await h.fake.sendText(IDS.me, 'later', { schedule: new Date(at(60)) });
    await h.fake.sendText(IDS.me, 'sooner', { schedule: new Date(at(30)) });
    await h.fake.sendText(IDS.alice, 'for alice', { schedule: new Date(at(10)) });
    const result = await h.call('list_scheduled', { chat: 'me' });
    expect(result.messages?.map((message) => [message.text, message.scheduled_id, message.send_at])).toEqual([
      ['sooner', 2, formatDate(new Date(at(30)))],
      ['later', 1, formatDate(new Date(at(60)))],
    ]);
  });

  it('is refused for a chat the server may not read', async () => {
    ({ h } = await clocked({ env: { TELEGRAM_CHATS: 'me' } }));
    await h.fake.sendText(IDS.bob, 'hidden', { schedule: new Date(at(10)) });
    const refused = await h.callRaw('list_scheduled', { chat: IDS.bob });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('TELEGRAM_CHATS');
    expect(h.fake.count('scheduled')).toBe(0);
  });
});

describe('cancel_scheduled', () => {
  it('removes a message this server scheduled, once', async () => {
    ({ h } = await clocked({ env: SEND }));
    const { scheduled_id } = await h.call('send_message', { chat: 'me', text: 'reminder', send_at: at(30) });
    expect(await h.call('cancel_scheduled', { chat: 'me', scheduled_id })).toMatchObject({ cancelled: true, scheduled_id, send_at: formatDate(new Date(at(30))) });
    expect(h.fake.scheduledMessages.get(IDS.me)).toEqual([]);
    expect(h.audit().slice(-2)).toMatchObject([
      { tool: 'cancel_scheduled', event: 'attempt', chat_id: IDS.me, message_id: scheduled_id, send_at: at(30) },
      { tool: 'cancel_scheduled', event: 'ok' },
    ]);
    expect((await h.callRaw('cancel_scheduled', { chat: 'me', scheduled_id })).text).toContain('not scheduled by this server');
  });

  it('refuses a message the user scheduled, and points them to Telegram', async () => {
    ({ h } = await clocked({ env: SEND }));
    const mine = await h.fake.sendText(IDS.me, 'by hand', { schedule: new Date(at(30)) });
    const refused = await h.callRaw('cancel_scheduled', { chat: 'me', scheduled_id: mine.id });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("cancel it in Telegram, in the chat's Scheduled Messages");
    expect(h.fake.count('deleteScheduled')).toBe(0);
    expect(h.fake.scheduledMessages.get(IDS.me)).toHaveLength(1);
    expect(h.audit()).toEqual([]);
  });

  it('refuses the id of its own message in another chat', async () => {
    ({ h } = await clocked({ env: { ...SEND, TELEGRAM_SEND_CHATS: `me, @alice_k` } }));
    const { scheduled_id } = await h.call('send_message', { chat: 'me', text: 'reminder', send_at: at(30) });
    await h.fake.sendText(IDS.alice, 'by hand', { schedule: new Date(at(30)) });
    expect((await h.callRaw('cancel_scheduled', { chat: IDS.alice, scheduled_id })).text).toContain('not scheduled by this server');
    expect(h.fake.count('deleteScheduled')).toBe(0);
  });

  it('refuses a chat that has left the folder the server may read', async () => {
    let clock: { advance: (minutes: number) => void };
    ({ h, ...clock } = await clocked({ env: { ...TO_ALICE, TELEGRAM_FOLDER: 'Work' } }));
    const { scheduled_id } = await h.call('send_message', { chat: IDS.alice, text: 'later', send_at: at(60) });
    const [work] = await h.fake.folders();
    work?.peerIds.splice(work.peerIds.indexOf(IDS.alice), 1);
    // The folder is read again once its cached copy is old.
    clock.advance(6);
    const refused = await h.callRaw('cancel_scheduled', { chat: IDS.alice, scheduled_id });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('TELEGRAM_FOLDER');
    expect(h.fake.count('deleteScheduled')).toBe(0);
  });

  it('says so when the message is no longer waiting', async () => {
    ({ h } = await clocked({ env: SEND }));
    const { scheduled_id } = await h.call('send_message', { chat: 'me', text: 'reminder', send_at: at(30) });
    // Telegram delivered it.
    h.fake.scheduledMessages.set(IDS.me, []);
    expect((await h.callRaw('cancel_scheduled', { chat: 'me', scheduled_id })).text).toContain('no longer waiting');
    expect(h.fake.count('deleteScheduled')).toBe(0);
  });

  it("refuses the user's own message that got the scheduled id of one this server scheduled", async () => {
    ({ h } = await clocked({ env: SEND }));
    const { scheduled_id } = await h.call('send_message', { chat: 'me', text: 'reminder', send_at: at(30) });
    // Telegram delivered it, and the id went to the next message scheduled: the user's, by hand.
    h.fake.scheduledMessages.set(IDS.me, []);
    const theirs = await h.fake.sendText(IDS.me, 'by hand', { schedule: new Date(at(45)) });
    expect(theirs.id).toBe(scheduled_id);
    const refused = await h.callRaw('cancel_scheduled', { chat: 'me', scheduled_id });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('not scheduled by this server');
    expect(h.fake.count('deleteScheduled')).toBe(0);
    expect(h.fake.scheduledMessages.get(IDS.me)).toHaveLength(1);
  });

  it('forgets a scheduled message once its time has passed', async () => {
    let clock: { advance: (minutes: number) => void };
    ({ h, ...clock } = await clocked({ env: SEND }));
    const { scheduled_id } = await h.call('send_message', { chat: 'me', text: 'reminder', send_at: at(30) });
    clock.advance(30);
    // Still listed (the fake never delivers), but the server no longer calls it its own.
    expect((await h.callRaw('cancel_scheduled', { chat: 'me', scheduled_id })).text).toContain('not scheduled by this server');
    expect(h.fake.count('deleteScheduled')).toBe(0);
  });
});

describe('taking back follows TELEGRAM_CONFIRM_SEND', () => {
  it('shows the chat and the message before deleting, and deletes on approval', async () => {
    ({ h } = await clocked({ env: TO_ALICE, confirm: 'accept' }));
    const { message } = await h.call('send_message', { chat: IDS.alice, text: 'oops, wrong chat' });
    expect(await h.call('undo_send', { chat: IDS.alice, message_id: message?.id })).toMatchObject({ deleted: true, confirmed_by: 'user' });
    expect(h.prompts.at(-1)).toBe(
      [
        'Delete this message for everyone in the chat? The other side may have read it already.',
        '',
        'In: user @alice_k, id 2001, in your contacts',
        'Name it shows: Alice K',
        `Message ${message?.id}, sent ${formatDate(NOW)}: oops, wrong chat`,
      ].join('\n'),
    );
    expect(h.audit().at(-1)).toMatchObject({ tool: 'undo_send', event: 'ok', confirmed_by: 'user' });
  });

  it('deletes and cancels nothing when the user declines, and records the refusal', async () => {
    ({ h } = await clocked({ env: SEND, confirm: 'accept' }));
    const { message } = await h.call('send_message', { chat: 'me', text: 'hello' });
    const { scheduled_id } = await h.call('send_message', { chat: 'me', text: 'later', send_at: at(30) });
    // The user approved both sends; the take-backs they turn down.
    h.client.setRequestHandler('elicitation/create', async () => ({ action: 'decline' as const }));
    const undo = await h.callRaw('undo_send', { chat: 'me', message_id: message?.id });
    expect(undo.text).toContain('did not approve this deletion, so it was not deleted');
    const cancel = await h.callRaw('cancel_scheduled', { chat: 'me', scheduled_id });
    expect(cancel.text).toContain('did not approve this cancellation, so it was not cancelled');
    expect(h.fake.count('deleteMessages') + h.fake.count('deleteScheduled')).toBe(0);
    expect(h.audit().slice(-2)).toEqual([
      expect.objectContaining({ tool: 'undo_send', event: 'declined', chat_id: IDS.me, message_id: message?.id }),
      expect.objectContaining({ tool: 'cancel_scheduled', event: 'declined', chat_id: IDS.me, message_id: scheduled_id }),
    ]);
    expect(undo.text).toContain('That refusal is final');
    expect(cancel.text).toContain('That refusal is final');
  });

  it('does not ask again after one refusal, however often it is asked', async () => {
    ({ h } = await clocked({ env: SEND, confirm: 'accept' }));
    const { message } = await h.call('send_message', { chat: 'me', text: 'hello' });
    const { scheduled_id } = await h.call('send_message', { chat: 'me', text: 'later', send_at: at(30) });
    const harness = h;
    let answer: 'decline' | 'accept' = 'decline';
    harness.client.setRequestHandler('elicitation/create', async (request) => {
      harness.prompts.push(request.params.message);
      return answer === 'decline' ? { action: 'decline' as const } : { action: 'accept' as const, content: { send: true } };
    });
    await h.callRaw('undo_send', { chat: 'me', message_id: message?.id });
    await h.callRaw('cancel_scheduled', { chat: 'me', scheduled_id });
    const asked = h.prompts.length;
    // A planted instruction tries again, and this time the user would click yes by habit.
    answer = 'accept';
    expect((await h.callRaw('undo_send', { chat: 'me', message_id: message?.id })).text).toContain('only deletes a message this server sent itself');
    expect((await h.callRaw('cancel_scheduled', { chat: 'me', scheduled_id })).text).toContain('not scheduled by this server');
    expect(h.prompts).toHaveLength(asked);
    expect(h.fake.count('deleteMessages') + h.fake.count('deleteScheduled')).toBe(0);
  });

  it("never deletes a message that is not the account's own, whatever was filed as sent", async () => {
    ({ h } = await clocked({ env: TO_ALICE }));
    const { message } = await h.call('send_message', { chat: IDS.alice, text: 'hello' });
    // The id was filed as this server's send, but Telegram shows someone else's message under it.
    h.fake.own(IDS.alice, message?.id ?? 0).outgoing = false;
    const refused = await h.callRaw('undo_send', { chat: IDS.alice, message_id: message?.id });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('not sent by this account');
    expect(h.fake.count('deleteMessages')).toBe(0);
  });

  it('with "always" removes nothing from a client that cannot ask', async () => {
    ({ h } = await clocked({ env: { ...SEND, TELEGRAM_CONFIRM_SEND: 'always' } }));
    const service = serviceOf(h);
    // Sent and scheduled through the service, as if approved in a client that could ask.
    const sent = await service.commitSend(await service.prepareSend({ chat: 'me', text: 'hello', silent: false, allowDuplicate: false }), 'user');
    const later = await service.commitSend(
      await service.prepareSend({ chat: 'me', text: 'later', silent: false, allowDuplicate: false, sendAt: new Date(at(30)) }),
      'user',
    );
    for (const [tool, args] of [
      ['undo_send', { chat: 'me', message_id: sent.id }],
      ['cancel_scheduled', { chat: 'me', scheduled_id: later.id }],
    ] as const) {
      const refused = await h.callRaw(tool, args);
      expect(refused.isError, tool).toBe(true);
      expect(refused.text, tool).toContain('cannot show a confirmation prompt');
    }
    expect(h.fake.count('deleteMessages') + h.fake.count('deleteScheduled')).toBe(0);
  });

  it('with "never" does not ask even when the client could', async () => {
    ({ h } = await clocked({ env: { ...SEND, TELEGRAM_CONFIRM_SEND: 'never' }, confirm: 'decline' }));
    const { message } = await h.call('send_message', { chat: 'me', text: 'hello' });
    const { scheduled_id } = await h.call('send_message', { chat: 'me', text: 'later', send_at: at(30) });
    expect(await h.call('undo_send', { chat: 'me', message_id: message?.id })).toMatchObject({ deleted: true, confirmed_by: 'not_required' });
    expect(await h.call('cancel_scheduled', { chat: 'me', scheduled_id })).toMatchObject({ cancelled: true, confirmed_by: 'not_required' });
    expect(h.prompts).toEqual([]);
  });
});

describe('undo_send', () => {
  it('deletes for everyone a message this server just sent, and warns it may have been read', async () => {
    ({ h } = await clocked({ env: TO_ALICE }));
    const { message } = await h.call('send_message', { chat: IDS.alice, text: 'oops, wrong chat' });
    const result = await h.call('undo_send', { chat: IDS.alice, message_id: message?.id });
    expect(result).toMatchObject({ deleted: true, chat: { id: IDS.alice }, message_id: message?.id });
    expect(result.note).toContain('may have read it');
    expect(h.fake.deleted).toEqual([{ chatId: IDS.alice, ids: [message?.id] }]);
    expect(h.audit().slice(-2)).toMatchObject([
      { tool: 'undo_send', event: 'attempt', chat_id: IDS.alice, message_id: message?.id },
      { tool: 'undo_send', event: 'ok' },
    ]);
    // Taken back once; there is nothing left to take back.
    expect((await h.callRaw('undo_send', { chat: IDS.alice, message_id: message?.id })).isError).toBe(true);
    expect(h.fake.deleted).toHaveLength(1);
  });

  it("refuses someone else's message and the account's own that this server did not send", async () => {
    ({ h } = await clocked({ env: TO_ALICE }));
    await h.call('send_message', { chat: IDS.alice, text: 'something' });
    // 105 is Alice's; 101 the account wrote itself in Telegram.
    for (const message_id of [105, 101]) {
      const refused = await h.callRaw('undo_send', { chat: IDS.alice, message_id });
      expect(refused.isError, String(message_id)).toBe(true);
      expect(refused.text, String(message_id)).toContain('only deletes a message this server sent itself');
    }
    expect(h.fake.count('deleteMessages')).toBe(0);
    expect(h.audit().filter((entry) => entry.tool === 'undo_send')).toEqual([]);
  });

  it('refuses its own message once ten minutes have passed', async () => {
    let clock: { advance: (minutes: number) => void };
    ({ h, ...clock } = await clocked({ env: SEND }));
    const { message } = await h.call('send_message', { chat: 'me', text: 'hello' });
    clock.advance(10);
    expect((await h.callRaw('undo_send', { chat: 'me', message_id: message?.id })).text).toContain('in the last 10 minutes');
    expect(h.fake.count('deleteMessages')).toBe(0);
  });

  it('still takes it back just before the ten minutes are over', async () => {
    let clock: { advance: (minutes: number) => void };
    ({ h, ...clock } = await clocked({ env: SEND }));
    const { message } = await h.call('send_message', { chat: 'me', text: 'hello' });
    clock.advance(9.9);
    expect(await h.call('undo_send', { chat: 'me', message_id: message?.id })).toMatchObject({ deleted: true });
  });

  it('refuses the id of its own message named in another chat', async () => {
    // Outside channels Telegram deletes by id across the account: the wrong chat must not get that far.
    ({ h } = await clocked({ env: { ...SEND, TELEGRAM_SEND_CHATS: 'me, @alice_k' } }));
    const { message } = await h.call('send_message', { chat: 'me', text: 'hello' });
    expect((await h.callRaw('undo_send', { chat: IDS.alice, message_id: message?.id })).isError).toBe(true);
    expect(h.fake.count('deleteMessages')).toBe(0);
  });

  it('does not delete a scheduled message: that is what cancel_scheduled is for', async () => {
    ({ h } = await clocked({ env: SEND }));
    const { scheduled_id } = await h.call('send_message', { chat: 'me', text: 'later', send_at: at(30) });
    expect((await h.callRaw('undo_send', { chat: 'me', message_id: scheduled_id })).isError).toBe(true);
    expect(h.fake.count('deleteMessages')).toBe(0);
  });

  it('refuses a chat that has left the folder the server may read', async () => {
    let clock: { advance: (minutes: number) => void };
    ({ h, ...clock } = await clocked({ env: { ...TO_ALICE, TELEGRAM_FOLDER: 'Work' } }));
    const { message } = await h.call('send_message', { chat: IDS.alice, text: 'hello' });
    const [work] = await h.fake.folders();
    work?.peerIds.splice(work.peerIds.indexOf(IDS.alice), 1);
    clock.advance(6);
    expect((await h.callRaw('undo_send', { chat: IDS.alice, message_id: message?.id })).text).toContain('TELEGRAM_FOLDER');
    expect(h.fake.count('deleteMessages')).toBe(0);
  });

  it('is offered with any capability that sends, and refused in the service without one', async () => {
    const names = async (harness: Harness) => (await harness.client.listTools()).tools.map((tool) => tool.name);
    for (const allow of ['send', 'upload', 'forward']) {
      h = await connect({ env: { TELEGRAM_ALLOW: allow } });
      expect(await names(h), allow).toContain('undo_send');
      await h.close();
    }
    h = await connect({ env: { TELEGRAM_ALLOW: 'draft' } });
    expect(await names(h)).not.toContain('undo_send');
    expect(await names(h)).not.toContain('cancel_scheduled');
    const service = serviceOf(h);
    await expect(service.prepareUndo({ chat: 'me', messageId: 10 })).rejects.toThrow('none of "send", "upload" or "forward"');
    await expect(service.prepareCancel({ chat: 'me', scheduledId: 1 })).rejects.toThrow('none of "send", "upload" or "forward"');
    await expect(service.commitUndo({ peer: PEERS.me, message: h.fake.own(IDS.me, 10) }, 'user')).rejects.toThrow('none of "send"');
    await expect(service.commitCancel({ peer: PEERS.me, message: h.fake.own(IDS.me, 10) }, 'user')).rejects.toThrow('none of "send"');
    expect(h.fake.calls).toEqual([]);
  });
});

describe('around the tools', () => {
  it('tells the agent about taking back under any capability that sends', async () => {
    for (const allow of ['send', 'upload', 'forward']) {
      h = await connect({ env: { TELEGRAM_ALLOW: allow } });
      expect(h.client.getInstructions(), allow).toContain('undo_send');
      await h.close();
      h = undefined;
    }
  });

  it('lets status skip, not fail, when Telegram will not show scheduled messages', async () => {
    h = await connect();
    const fake = h.fake;
    fake.scheduled = () => fake.refuse();
    const lines: string[] = [];
    await checkReading(serviceOf(h), (line) => lines.push(line));
    expect(lines.filter((line) => line.includes('scheduled messages'))).toEqual([
      'SKIP  scheduled messages: Telegram does not show the scheduled messages of the chats tried to this account: The account has no access to this channel or group (private, or it was removed from it). (CHANNEL_PRIVATE)',
    ]);
  });
});
