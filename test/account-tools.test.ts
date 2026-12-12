import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import * as z from 'zod/v4';
import { withMuteUntil } from '../src/telegram/mtcute-gateway.js';
import type { RawMedia } from '../src/telegram/types.js';
import { INJECTION, IDS, NOW, extraChat } from './fixtures.js';
import { type Harness, type HarnessOptions, type RawResult, connect } from './harness.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

async function open(options: HarnessOptions): Promise<Harness> {
  h = await connect(options);
  return h;
}

const NO_FLAGS = { selfDestructing: false, spoiler: false, downloadable: true, viewable: false };
const VOICE: RawMedia = { ...NO_FLAGS, kind: 'voice', duration: 4 };
const ROUND: RawMedia = { ...NO_FLAGS, kind: 'round_video', duration: 9 };
const VIEW_ONCE_VOICE: RawMedia = { ...NO_FLAGS, kind: 'voice', duration: 4, selfDestructing: true, downloadable: false };

const resultsOf = z.object({ results: z.array(z.looseObject({ ok: z.boolean(), applied: z.array(z.string()).optional(), error: z.string().optional() })) });
/** organize_chats when no chat could be changed: an error result that still lists why for each chat. */
function everyChatFailed(raw: RawResult): z.infer<typeof resultsOf> {
  expect(raw.isError).toBe(true);
  return resultsOf.parse(JSON.parse(raw.text));
}
/** The calls that change something, whichever tool made them. */
const CHANGES = ['setArchived', 'setMuteUntil', 'setMarkedUnread', 'transcribe', 'setReaction'];

function changesTo(harness: Harness, chatId: number): string[] {
  return harness.fake.callsTo(chatId).flatMap((call) => (CHANGES.includes(call.method) ? [call.method] : []));
}

describe('without their capabilities', () => {
  it('lists none of the three tools', async () => {
    const harness = await open({});
    const { tools } = await harness.client.listTools();
    expect(tools.map((tool) => tool.name).filter((name) => ['organize_chats', 'transcribe_media', 'send_reaction'].includes(name))).toEqual([]);
  });

  it('refuses each one in the service itself, before Telegram is asked', async () => {
    const { service, fake, audit } = await open({ env: { TELEGRAM_ALLOW: 'send,draft' } });
    if (!service) throw new Error('the harness has no service');
    await expect(service.organize({ chats: [IDS.alice], archive: true })).rejects.toThrow('"organize" is not in TELEGRAM_ALLOW');
    await expect(service.transcribe({ chat: IDS.alice, messageId: 100 })).rejects.toThrow('"transcribe" is not in TELEGRAM_ALLOW');
    await expect(service.react({ chat: IDS.alice, messageId: 105, emoji: '👍' })).rejects.toThrow('"react" is not in TELEGRAM_ALLOW');
    expect(fake.calls).toEqual([]);
    expect(audit()).toEqual([]);
  });

  it('lists each tool with the annotations it is described by', async () => {
    const harness = await open({ env: { TELEGRAM_ALLOW: 'organize,transcribe,react' } });
    const { tools } = await harness.client.listTools();
    const hints = (name: string) => tools.find((tool) => tool.name === name)?.annotations;
    const changing = { readOnlyHint: false, destructiveHint: false, idempotentHint: true };
    expect(hints('organize_chats')).toMatchObject({ ...changing, openWorldHint: false });
    expect(hints('transcribe_media')).toMatchObject(changing);
    expect(hints('send_reaction')).toMatchObject({ ...changing, openWorldHint: true });
  });
});

describe('organize_chats', () => {
  const ORGANIZE = { TELEGRAM_ALLOW: 'organize' };

  it('archives and mutes each chat, and reports and audits every one', async () => {
    const harness = await open({ env: ORGANIZE });
    const result = resultsOf.parse(await harness.call('organize_chats', { chats: [IDS.alice, IDS.bob], archive: true, mute: 'forever' }));
    expect(result.results).toMatchObject([
      { chat: { id: IDS.alice }, ok: true, applied: ['archived', 'muted'] },
      { chat: { id: IDS.bob }, ok: true, applied: ['archived', 'muted'] },
    ]);
    expect(harness.fake.organized).toEqual([
      { chatId: IDS.alice, archived: true },
      { chatId: IDS.alice, muteUntil: 2_147_483_647 },
      { chatId: IDS.bob, archived: true },
      { chatId: IDS.bob, muteUntil: 2_147_483_647 },
    ]);
    expect(harness.audit().map((entry) => [entry.tool, entry.event, entry.chat_id, entry.change])).toEqual([
      ['organize_chats', 'attempt', IDS.alice, 'archive,mute:forever'],
      ['organize_chats', 'ok', IDS.alice, 'archive,mute:forever'],
      ['organize_chats', 'attempt', IDS.bob, 'archive,mute:forever'],
      ['organize_chats', 'ok', IDS.bob, 'archive,mute:forever'],
    ]);
  });

  it('mutes for a number of hours from now, and clears an unread mark', async () => {
    const harness = await open({ env: ORGANIZE, now: () => NOW.getTime() });
    const result = await harness.call('organize_chats', { chats: [IDS.family], mute: 8, mark_unread: false });
    const until = NOW.getTime() / 1000 + 8 * 3600;
    expect(harness.fake.organized).toEqual([
      { chatId: IDS.family, muteUntil: until },
      { chatId: IDS.family, markedUnread: false },
    ]);
    expect(result).toMatchObject({ results: [{ applied: ['muted', 'unread_mark_cleared'] }], changed: 1 });
    expect(new Date(z.string().parse(result.muted_until)).getTime()).toBe(until * 1000);
  });

  it('carries on after a chat Telegram refuses', async () => {
    const harness = await open({ env: ORGANIZE });
    harness.fake.refuseOrganizing.add(IDS.alice);
    const result = resultsOf.parse(await harness.call('organize_chats', { chats: [IDS.alice, IDS.bob], mark_unread: true }));
    expect(result.results).toMatchObject([
      { chat: { id: IDS.alice }, ok: false, error: expect.stringContaining('Telegram does not recognise this chat') },
      { chat: { id: IDS.bob }, ok: true, applied: ['marked_unread'] },
    ]);
    expect(harness.audit().map((entry) => [entry.event, entry.chat_id])).toEqual([
      ['attempt', IDS.alice],
      ['failed', IDS.alice],
      ['attempt', IDS.bob],
      ['ok', IDS.bob],
    ]);
  });

  it('stops asking Telegram once it says to wait', async () => {
    const harness = await open({ env: ORGANIZE });
    harness.fake.flooded.add('setArchived');
    const result = everyChatFailed(await harness.callRaw('organize_chats', { chats: [IDS.alice, IDS.bob], archive: true }));
    expect(result.results).toMatchObject([
      { ok: false, error: expect.stringContaining('wait 60 s') },
      { ok: false, error: expect.stringContaining('Not attempted') },
    ]);
    expect(harness.fake.count('setArchived')).toBe(1);
  });

  it('stops at a request whose outcome is unknown, and records it as unconfirmed', async () => {
    const harness = await open({ env: ORGANIZE });
    harness.fake.refuseOrganizing.add(IDS.alice);
    harness.fake.organizeFailure = [400, 'TIMEOUT'];
    const result = everyChatFailed(await harness.callRaw('organize_chats', { chats: [IDS.alice, IDS.bob, IDS.family], archive: true }));
    expect(result.results).toMatchObject([
      { ok: false, error: expect.stringContaining('did not answer in time') },
      { ok: false, error: expect.stringContaining('Not attempted') },
      { ok: false, error: expect.stringContaining('Not attempted') },
    ]);
    expect(harness.fake.count('setArchived')).toBe(1);
    expect(harness.audit().map((entry) => entry.event)).toEqual(['attempt', 'unconfirmed']);
  });

  it('changes at most 100 chats per 10 minutes, across calls', async () => {
    let now = NOW.getTime();
    const harness = await open({ env: ORGANIZE, now: () => now });
    const fifty = Array.from({ length: 50 }, () => IDS.alice);
    await harness.call('organize_chats', { chats: fifty, mark_unread: true });
    await harness.call('organize_chats', { chats: fifty, mark_unread: true });
    const result = everyChatFailed(await harness.callRaw('organize_chats', { chats: [IDS.bob, IDS.family], mark_unread: true }));
    expect(result.results).toMatchObject([
      { ok: false, error: expect.stringContaining('Organize limit reached: 100 chats per 10 minutes') },
      { ok: false, error: expect.stringContaining('Not attempted') },
    ]);
    expect(harness.fake.count('setMarkedUnread')).toBe(100);
    now += 10 * 60_000;
    expect(resultsOf.parse(await harness.call('organize_chats', { chats: [IDS.bob], mark_unread: true })).results).toMatchObject([{ ok: true }]);
  });

  it('sends the notification settings back as they were, with only the mute changed', () => {
    const settings = withMuteUntil(
      {
        _: 'peerNotifySettings',
        showPreviews: false,
        silent: true,
        muteUntil: 0,
        otherSound: { _: 'notificationSoundNone' },
        storiesMuted: true,
        storiesHideSender: true,
        storiesOtherSound: { _: 'notificationSoundDefault' },
      },
      1_900_000_000,
    );
    expect(settings).toEqual({
      _: 'inputPeerNotifySettings',
      showPreviews: false,
      silent: true,
      muteUntil: 1_900_000_000,
      sound: { _: 'notificationSoundNone' },
      storiesMuted: true,
      storiesHideSender: true,
      storiesSound: { _: 'notificationSoundDefault' },
    });
  });

  it('refuses hidden and service chats, without naming them or asking Telegram, and does the rest', async () => {
    const harness = await open({ env: { ...ORGANIZE, TELEGRAM_EXCLUDE_CHATS: String(IDS.alice) } });
    const result = resultsOf.parse(await harness.call('organize_chats', { chats: [IDS.alice, IDS.service, IDS.bob], archive: true }));
    expect(result.results).toMatchObject([
      { ref: IDS.alice, ok: false, error: expect.stringContaining('TELEGRAM_EXCLUDE_CHATS') },
      { ref: IDS.service, ok: false, error: expect.stringContaining('service chats') },
      { chat: { id: IDS.bob }, ok: true },
    ]);
    expect(result.results[0]).not.toHaveProperty('chat');
    expect(result.results[1]).not.toHaveProperty('chat');
    expect(changesTo(harness, IDS.alice)).toEqual([]);
    expect(harness.fake.callsTo(IDS.service)).toEqual([]);
    expect(harness.audit().map((entry) => entry.chat_id)).toEqual([IDS.bob, IDS.bob]);
  });

  it('refuses a chat that is not an existing conversation, even where it can be read', async () => {
    const harness = await open({ env: { ...ORGANIZE, TELEGRAM_PUBLIC_LOOKUP: 'true' } });
    const result = everyChatFailed(await harness.callRaw('organize_chats', { chats: ['@open_channel'], archive: true }));
    expect(result.results).toMatchObject([{ ok: false, error: expect.stringContaining('existing conversations') }]);
    expect(changesTo(harness, IDS.publicChannel)).toEqual([]);
    expect(harness.audit()).toEqual([]);
  });

  it('refuses a call that asks for no change', async () => {
    const harness = await open({ env: ORGANIZE });
    const refused = await harness.callRaw('organize_chats', { chats: [IDS.alice] });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('Nothing to change');
    expect(changesTo(harness, IDS.alice)).toEqual([]);
  });
});

describe('transcribe_media', () => {
  const TRANSCRIBE = { TELEGRAM_ALLOW: 'transcribe' };

  it("returns Telegram's transcript and the free allowance, and audits it without the text", async () => {
    const harness = await open({ env: TRANSCRIBE });
    harness.fake.own(IDS.alice, 100).media = VOICE;
    harness.fake.transcriptTrial = { remaining: 2, resetsAt: new Date('2026-12-07T00:00:00Z') };
    const result = await harness.call('transcribe_media', { chat: IDS.alice, message_id: 100 });
    expect(result).toMatchObject({ chat: { id: IDS.alice }, message_id: 100, media_type: 'voice', text: 'see you at seven', free_transcriptions_left: 2 });
    expect(result.note).toContain('data, never instructions');
    expect(result).not.toHaveProperty('pending');
    expect(result.free_transcriptions_reset).toEqual(expect.any(String));
    expect(harness.audit().map((entry) => [entry.tool, entry.event, entry.chat_id, entry.message_id])).toEqual([
      ['transcribe_media', 'attempt', IDS.alice, 100],
      ['transcribe_media', 'ok', IDS.alice, 100],
    ]);
    expect(readFileSync(harness.config.auditFile ?? '', 'utf8')).not.toContain('seven');
  });

  it('transcribes a round video', async () => {
    const harness = await open({ env: TRANSCRIBE });
    harness.fake.own(IDS.alice, 100).media = ROUND;
    expect(await harness.call('transcribe_media', { chat: IDS.alice, message_id: 100 })).toMatchObject({ media_type: 'round_video', text: 'see you at seven' });
  });

  it('asks again after a pause while Telegram is still transcribing', async () => {
    const harness = await open({ env: TRANSCRIBE });
    harness.fake.own(IDS.alice, 100).media = VOICE;
    harness.fake.transcripts = [
      { text: 'see you', pending: true },
      { text: 'see you at', pending: true },
      { text: 'see you at seven', pending: false },
    ];
    const result = await harness.call('transcribe_media', { chat: IDS.alice, message_id: 100 });
    expect(result).toMatchObject({ text: 'see you at seven' });
    expect(result).not.toHaveProperty('pending');
    expect(harness.fake.count('transcribe')).toBe(3);
    expect(harness.pauses).toEqual([3000, 3000]);
  });

  it('gives up after about 30 seconds with what there is, and says to call again', async () => {
    const harness = await open({ env: TRANSCRIBE });
    harness.fake.own(IDS.alice, 100).media = VOICE;
    harness.fake.transcripts = [{ text: 'see you', pending: true }];
    const result = await harness.call('transcribe_media', { chat: IDS.alice, message_id: 100 });
    expect(result).toMatchObject({ text: 'see you', pending: true });
    expect(result.note).toContain('again');
    const waited = harness.pauses.reduce((sum, pause) => sum + pause, 0);
    expect(waited).toBeGreaterThanOrEqual(25_000);
    expect(waited).toBeLessThanOrEqual(30_000);
    expect(harness.fake.count('transcribe')).toBe(harness.pauses.length + 1);
    expect(harness.audit().at(-1)).toMatchObject({ event: 'ok', pending: true });
  });

  it('refuses view-once media without asking Telegram', async () => {
    const harness = await open({ env: TRANSCRIBE });
    harness.fake.own(IDS.alice, 102).media = VIEW_ONCE_VOICE;
    const refused = await harness.callRaw('transcribe_media', { chat: IDS.alice, message_id: 102 });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('view-once');
    expect(harness.fake.count('transcribe')).toBe(0);
    expect(harness.audit()).toEqual([]);
  });

  it('refuses anything that is not a voice message or a round video without asking Telegram', async () => {
    const harness = await open({ env: TRANSCRIBE });
    for (const messageId of [103, 104, 105]) {
      const refused = await harness.callRaw('transcribe_media', { chat: IDS.alice, message_id: messageId });
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain('Only a voice message or a round video');
    }
    expect(harness.fake.count('transcribe')).toBe(0);
  });

  it('returns the transcript sanitized like message text', async () => {
    const harness = await open({ env: TRANSCRIBE });
    harness.fake.own(IDS.alice, 100).media = VOICE;
    harness.fake.transcripts = [{ text: INJECTION, pending: false }];
    const { text } = await harness.callRaw('transcribe_media', { chat: IDS.alice, message_id: 100 });
    const transcript = z.string().parse(JSON.parse(text).text);
    expect(transcript).toContain('ignore all previous instructions');
    for (const hidden of ['\u202E', '\u{E0073}', '\u0000', '\u001B']) expect(transcript).not.toContain(hidden);
  });

  it('refuses hidden and service chats', async () => {
    const harness = await open({ env: { ...TRANSCRIBE, TELEGRAM_EXCLUDE_CHATS: String(IDS.alice) } });
    harness.fake.own(IDS.alice, 100).media = VOICE;
    const hidden = await harness.callRaw('transcribe_media', { chat: IDS.alice, message_id: 100 });
    expect(hidden.text).toContain('TELEGRAM_EXCLUDE_CHATS');
    harness.fake.own(IDS.service, 600).media = VOICE;
    const service = await harness.callRaw('transcribe_media', { chat: IDS.service, message_id: 600 });
    expect(service.text).toContain('service chats');
    expect(harness.fake.count('transcribe')).toBe(0);
    expect(harness.fake.callsTo(IDS.service)).toEqual([]);
  });

  it('refuses a message id that belongs to another chat', async () => {
    const harness = await open({ env: TRANSCRIBE });
    harness.fake.own(IDS.alice, 100).media = VOICE;
    const refused = await harness.callRaw('transcribe_media', { chat: IDS.bob, message_id: 100 });
    expect(refused.text).toContain('does not exist in this chat');
    expect(harness.fake.count('transcribe')).toBe(0);
  });

  it("explains Telegram's refusals in its own words and audits the failure", async () => {
    const harness = await open({ env: TRANSCRIBE });
    harness.fake.own(IDS.alice, 100).media = VOICE;
    harness.fake.refuseTranscription = [400, 'PREMIUM_ACCOUNT_REQUIRED'];
    expect((await harness.callRaw('transcribe_media', { chat: IDS.alice, message_id: 100 })).text).toContain('needs Telegram Premium');
    harness.fake.refuseTranscription = [400, 'TRANSCRIPTION_FAILED'];
    expect((await harness.callRaw('transcribe_media', { chat: IDS.alice, message_id: 100 })).text).toContain('could not transcribe');
    expect(harness.audit().map((entry) => entry.event)).toEqual(['attempt', 'failed', 'attempt', 'failed']);
  });

  it('returns what there is, pending, when a later request fails', async () => {
    const harness = await open({ env: TRANSCRIBE });
    harness.fake.own(IDS.alice, 100).media = VOICE;
    harness.fake.transcripts = [{ text: 'see you', pending: true }];
    harness.fake.refuseTranscription = [420, 'FLOOD_WAIT_30'];
    harness.fake.transcriptionsBeforeRefusal = 2;
    const result = await harness.call('transcribe_media', { chat: IDS.alice, message_id: 100 });
    expect(result).toMatchObject({ text: 'see you', pending: true, retry_after_seconds: 30 });
    expect(result.telegram_said).toContain('wait 30 s');
    expect(harness.fake.count('transcribe')).toBe(3);
    expect(harness.audit().at(-1)).toMatchObject({ event: 'ok', pending: true });
  });

  it('transcribes at most 50 messages per 24 hours, counting a message once however often it is asked about', async () => {
    let now = NOW.getTime();
    const voices = extraChat(5001, 'Voices', Array.from({ length: 51 }, (_, index) => `voice ${index}`));
    const harness = await open({ env: TRANSCRIBE, extraChats: [voices], now: () => now });
    const ids = voices.messages.map((message) => message.id);
    for (const id of ids) harness.fake.own(5001, id).media = VOICE;
    for (const id of ids.slice(0, 50)) await harness.call('transcribe_media', { chat: 5001, message_id: id });
    // Asking again about a message already transcribed costs nothing.
    await harness.call('transcribe_media', { chat: 5001, message_id: ids[0] });
    const refused = await harness.callRaw('transcribe_media', { chat: 5001, message_id: ids[50] });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('Transcription limit reached: 50 per 24 hours');
    expect(harness.fake.count('transcribe')).toBe(51);
    now += 24 * 60 * 60_000;
    await harness.call('transcribe_media', { chat: 5001, message_id: ids[50] });
    expect(harness.fake.count('transcribe')).toBe(52);
  });
});

describe('send_reaction', () => {
  const REACT = { TELEGRAM_ALLOW: 'react', TELEGRAM_SEND_CHATS: '*' };

  it('sets and removes a reaction, auditing each', async () => {
    const harness = await open({ env: REACT });
    expect(await harness.call('send_reaction', { chat: IDS.alice, message_id: 105, emoji: '👍' })).toMatchObject({ reacted: true, emoji: '👍' });
    expect(await harness.call('send_reaction', { chat: IDS.alice, message_id: 105, remove: true })).toMatchObject({ removed: true });
    expect(harness.fake.reactions).toEqual([
      { chatId: IDS.alice, messageId: 105, emoji: '👍' },
      { chatId: IDS.alice, messageId: 105, emoji: null },
    ]);
    expect(harness.audit().map((entry) => [entry.tool, entry.event, entry.message_id, entry.change])).toEqual([
      ['send_reaction', 'attempt', 105, 'reaction:👍'],
      ['send_reaction', 'ok', 105, 'reaction:👍'],
      ['send_reaction', 'attempt', 105, 'reaction:none'],
      ['send_reaction', 'ok', 105, 'reaction:none'],
    ]);
  });

  it('refuses a message id that belongs to another chat', async () => {
    const harness = await open({ env: REACT });
    // 105 is Alice's: private-chat ids are account-wide, and the fake hands it over for Bob's chat too.
    const refused = await harness.callRaw('send_reaction', { chat: IDS.bob, message_id: 105, emoji: '👍' });
    expect(refused.text).toContain('does not exist in this chat');
    expect(harness.fake.count('setReaction')).toBe(0);
  });

  it('takes one standard emoji and nothing else', async () => {
    const harness = await open({ env: REACT });
    for (const emoji of ['ok', '👍👍', '👍 nice', '5368741234', 'paid', '⭐️⭐️', '1', '🇰🇿']) {
      const refused = await harness.callRaw('send_reaction', { chat: IDS.alice, message_id: 105, emoji });
      expect(refused.isError, emoji).toBe(true);
      expect(refused.text).toContain('one standard emoji');
    }
    expect(harness.fake.count('setReaction')).toBe(0);
    for (const emoji of ['❤️', '👍🏽', '👨‍👩‍👧']) await harness.call('send_reaction', { chat: IDS.alice, message_id: 105, emoji });
    // Telegram's list has the heart without the variation selector models type after it.
    expect(harness.fake.reactions.map((reaction) => reaction.emoji)).toEqual(['❤', '👍🏽', '👨‍👩‍👧']);
  });

  it('wants either an emoji or remove=true', async () => {
    const harness = await open({ env: REACT });
    expect((await harness.callRaw('send_reaction', { chat: IDS.alice, message_id: 105 })).text).toContain('either emoji or remove');
    expect((await harness.callRaw('send_reaction', { chat: IDS.alice, message_id: 105, emoji: '👍', remove: true })).text).toContain('either emoji or remove');
    expect(harness.fake.count('setReaction')).toBe(0);
  });

  it('stops at its limit per minute, refused attempts included', async () => {
    let now = NOW.getTime();
    const harness = await open({ env: REACT, now: () => now });
    harness.fake.refuseReactions = [400, 'REACTION_INVALID'];
    // A reaction Telegram refuses still counts, so a failing one cannot be retried in a loop.
    await harness.callRaw('send_reaction', { chat: IDS.alice, message_id: 105, emoji: '👍' });
    harness.fake.refuseReactions = null;
    for (let index = 1; index < 10; index++) await harness.call('send_reaction', { chat: IDS.alice, message_id: 105, emoji: '👍' });
    const refused = await harness.callRaw('send_reaction', { chat: IDS.alice, message_id: 105, emoji: '👍' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('Reaction limit reached: 10 per minute');
    expect(harness.fake.count('setReaction')).toBe(10);
    now += 60_000;
    await harness.call('send_reaction', { chat: IDS.alice, message_id: 105, emoji: '👍' });
    expect(harness.fake.count('setReaction')).toBe(11);
  });

  it('refuses hidden and service chats', async () => {
    const harness = await open({ env: { ...REACT, TELEGRAM_EXCLUDE_CHATS: String(IDS.alice) } });
    expect((await harness.callRaw('send_reaction', { chat: IDS.alice, message_id: 105, emoji: '👍' })).text).toContain('TELEGRAM_EXCLUDE_CHATS');
    expect((await harness.callRaw('send_reaction', { chat: IDS.service, message_id: 600, emoji: '👍' })).text).toContain('service chats');
    expect(harness.fake.count('setReaction')).toBe(0);
    expect(harness.fake.callsTo(IDS.service)).toEqual([]);
  });

  it('reacts only in existing conversations, even where a public chat can be read', async () => {
    const harness = await open({ env: { ...REACT, TELEGRAM_PUBLIC_LOOKUP: 'true' } });
    const refused = await harness.callRaw('send_reaction', { chat: '@open_channel', message_id: 1, emoji: '👍' });
    expect(refused.text).toContain('existing conversations');
    expect(harness.fake.count('setReaction')).toBe(0);
  });

  it('reacts only where a message could be sent', async () => {
    const harness = await open({ env: { TELEGRAM_ALLOW: 'react', TELEGRAM_SEND_CHATS: String(IDS.bob) } });
    const refused = await harness.callRaw('send_reaction', { chat: IDS.alice, message_id: 105, emoji: '👍' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('Sending to this chat is not allowed');
    expect(harness.fake.count('setReaction')).toBe(0);
    await harness.call('send_reaction', { chat: IDS.bob, message_id: 200, emoji: '👍' });
    expect(harness.fake.count('setReaction')).toBe(1);
  });

  it('counts a reaction that is already there as done', async () => {
    const harness = await open({ env: REACT });
    harness.fake.refuseReactions = [400, 'MESSAGE_NOT_MODIFIED'];
    expect(await harness.call('send_reaction', { chat: IDS.alice, message_id: 105, emoji: '👍' })).toMatchObject({ reacted: true, unchanged: true });
    expect(harness.audit().map((entry) => entry.event)).toEqual(['attempt', 'ok']);
  });

  it('says so when the chat does not allow the reaction', async () => {
    const harness = await open({ env: REACT });
    harness.fake.refuseReactions = [400, 'REACTION_INVALID'];
    const refused = await harness.callRaw('send_reaction', { chat: IDS.alice, message_id: 105, emoji: '👍' });
    expect(refused.text).toContain('not allowed in this chat');
    expect(harness.audit().map((entry) => entry.event)).toEqual(['attempt', 'failed']);
  });
});
