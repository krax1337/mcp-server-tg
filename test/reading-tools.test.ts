import { afterEach, describe, expect, it } from 'vitest';
import { IDS, NOW, extraChat } from './fixtures.js';
import { type Harness, type HarnessOptions, connect } from './harness.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

/** The service's clock stands still at NOW, so a wait ends by the pauses it took, never by real time. */
async function open(options: HarnessOptions = {}): Promise<Harness> {
  h = await connect({ now: () => NOW.getTime(), ...options });
  return h;
}

const names = (result: { chats?: { name: string }[] }) => result.chats?.map((chat) => chat.name);
const total = (pauses: number[]) => pauses.reduce((sum, pause) => sum + pause, 0);

describe('get_unanswered', () => {
  it('lists people who wrote last, newest first, with how long they wait and whether they were read', async () => {
    const { call } = await open();
    const result = await call('get_unanswered');
    // Telegram's service chat has the newest incoming message of all, and stays out.
    expect(result.chats?.map((chat) => chat.id)).toEqual([IDS.alice, IDS.scammer]);
    expect(result.chats?.[0]).toMatchObject({
      id: IDS.alice,
      name: 'Alice K',
      unread: 2,
      waiting: '20m',
      read: false,
      last_message: { id: 106, text: 'See the menu' },
    });
    expect(result.chats?.[0]).not.toHaveProperty('seen');
    expect(result.truncated).toBeUndefined();
  });

  it('leaves out bots, Saved Messages and the archive', async () => {
    const archived = { ...extraChat(4001, 'Archived Friend', ['ping']), archived: true };
    const { call, fake } = await open({ extraChats: [archived] });
    // Something in Saved Messages that is not marked as the account's own, as a forward can be.
    fake.arrive(IDS.me, 'forwarded note', { date: new Date(NOW.getTime() - 60_000) });
    const result = await call('get_unanswered');
    expect(result.chats?.map((chat) => chat.id)).toEqual([IDS.alice, IDS.scammer]);
  });

  it('never shows a chat the configuration hides', async () => {
    const { call } = await open({ env: { TELEGRAM_EXCLUDE_CHATS: String(IDS.alice) } });
    expect((await call('get_unanswered')).chats?.map((chat) => chat.id)).toEqual([IDS.scammer]);
  });

  it('adds groups with unread mentions, marked as such', async () => {
    const { call, fake } = await open();
    fake.mention(IDS.family, 2);
    const result = await call('get_unanswered');
    expect(result.chats?.map((chat) => chat.id)).toEqual([IDS.alice, IDS.scammer, IDS.family]);
    expect(result.chats?.[2]).toMatchObject({ reason: 'mention', unread_mentions: 2, muted: true, last_message: { id: 405 } });
    expect((await call('get_unanswered', { waiting_on: 'them' })).chats?.map((chat) => chat.id)).toEqual([IDS.bob]);
  });

  it('waiting on them: chats where the account wrote last, seen once their read position reaches it', async () => {
    const { call, fake } = await open();
    const before = await call('get_unanswered', { waiting_on: 'them' });
    // Saved Messages ends with the account's own message too, and is no conversation.
    expect(before.chats?.map((chat) => chat.id)).toEqual([IDS.bob]);
    expect(before.chats?.[0]).toMatchObject({ seen: false, waiting: '1d', last_message: { id: 201, out: true } });

    fake.readOutbox(IDS.bob, 200);
    expect((await call('get_unanswered', { waiting_on: 'them' })).chats?.[0]).toMatchObject({ seen: false });
    fake.readOutbox(IDS.bob, 201);
    expect((await call('get_unanswered', { waiting_on: 'them' })).chats?.[0]).toMatchObject({ seen: true });
  });

  it('leaves out chats silent since before `since`', async () => {
    const { call } = await open();
    // Bob's last message is from 2026-12-02 09:10, Alice's from 09:40 and the scammer's from 09:15 today.
    expect((await call('get_unanswered', { waiting_on: 'them', since: '2026-12-02T12:00:00Z' })).chats).toEqual([]);
    expect((await call('get_unanswered', { waiting_on: 'them', since: '2026-12-02T09:00:00Z' })).chats?.map((chat) => chat.id)).toEqual([IDS.bob]);
    expect((await call('get_unanswered', { since: '2026-12-03T09:30:00Z' })).chats?.map((chat) => chat.id)).toEqual([IDS.alice]);
  });

  it('stops reading the chat list at the first chat older than `since`', async () => {
    // Six hundred chats last heard from two months ago: past the scan cap if the scan did not stop.
    const old = new Date('2026-10-01T00:00:00Z');
    const crowd = Array.from({ length: 600 }, (_, index) => {
      const chat = extraChat(10_000 + index, `Old ${index}`, ['hello']);
      return { ...chat, messages: chat.messages.map((message) => ({ ...message, date: old })) };
    });
    const { call, fake } = await open({ extraChats: crowd });
    const result = await call('get_unanswered', { since: '2026-11-15' });
    expect(result.chats?.map((chat) => chat.id)).toEqual([IDS.alice, IDS.scammer]);
    expect(result.truncated).toBeUndefined();
    // The pinned chats, then one page of the rest.
    expect(fake.count('dialogs')).toBe(2);
  });

  it('says when it stopped early: at the limit, or at its scan cap', async () => {
    const { call } = await open();
    const limited = await call('get_unanswered', { limit: 1 });
    expect(limited.chats?.map((chat) => chat.id)).toEqual([IDS.alice]);
    expect(limited.truncated).toBe(true);
    expect((await call('get_unanswered', { limit: 2 })).truncated).toBeUndefined();
    await h?.close();

    // Six hundred chats from the last minute, none of them waiting on anyone else.
    const crowd = Array.from({ length: 600 }, (_, index) => extraChat(10_000 + index, `Crowd ${index}`, ['hello']));
    const busy = await open({ extraChats: crowd });
    const capped = await busy.call('get_unanswered', { waiting_on: 'them' });
    expect(capped.chats).toEqual([]);
    expect(capped.truncated).toBe(true);
  });
});

describe('seen', () => {
  it('list_chats tells whether the account\'s last message in a one-to-one chat was read', async () => {
    const { call, fake } = await open();
    const bob = async () => (await call('list_chats')).chats?.find((chat) => chat.id === IDS.bob);
    expect(await bob()).toMatchObject({ seen: false });
    fake.readOutbox(IDS.bob, 201);
    expect(await bob()).toMatchObject({ seen: true });
    // Saved Messages and chats ending in someone else's message carry nothing.
    const chats = (await call('list_chats')).chats ?? [];
    expect(chats.find((chat) => chat.id === IDS.me)).not.toHaveProperty('seen');
    expect(chats.find((chat) => chat.id === IDS.alice)).not.toHaveProperty('seen');
  });

  it('get_chat and get_messages give the read position of the other side, and none for a group', async () => {
    const { call, fake } = await open();
    expect((await call('get_chat', { chat: IDS.bob })).chat).not.toHaveProperty('seen_up_to_id');
    fake.readOutbox(IDS.bob, 201);
    expect((await call('get_chat', { chat: IDS.bob })).chat).toMatchObject({ seen_up_to_id: 201 });
    expect((await call('get_messages', { chat: IDS.bob })).seen_up_to_id).toBe(201);

    fake.readOutbox(IDS.family, 405);
    expect((await call('get_chat', { chat: IDS.family })).chat).not.toHaveProperty('seen_up_to_id');
    expect(await call('get_messages', { chat: IDS.family })).not.toHaveProperty('seen_up_to_id');
  });
});

describe('list_chats drafts_only', () => {
  it('lists only chats with a draft, page by page, and none the configuration hides', async () => {
    const drafts = [extraChat(4101, 'Draft One', ['a'], 'reply one'), extraChat(4102, 'Draft Two', ['b'], 'reply two'), extraChat(4103, 'Hidden Draft', ['c'], 'secret')];
    const { call } = await open({ extraChats: drafts, env: { TELEGRAM_EXCLUDE_CHATS: '4103' } });
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const result = await call('list_chats', { drafts_only: true, limit: 1, ...(cursor ? { cursor } : {}) });
      seen.push(...(names(result) ?? []));
      cursor = result.next_cursor;
      if (!cursor) break;
    }
    expect(seen).toEqual(['Draft One', 'Draft Two', 'Bob']);
  });
});

describe('wait_for_messages in one chat', () => {
  it('returns as soon as a message arrives, after the pauses it took', async () => {
    const { call, fake, pauses } = await open();
    let looks = 0;
    // The first history request finds the newest id; the third is the second look.
    fake.beforeCall = (method, chatId) => {
      if (method === 'history' && chatId === IDS.alice && ++looks === 3) fake.arrive(IDS.alice, 'are you there?');
    };
    const result = await call('wait_for_messages', { chat: IDS.alice });
    expect(result.messages?.map((message) => message.text)).toEqual(['are you there?']);
    expect(result.next_after_id).toBe(result.messages?.[0]?.id);
    expect(result).not.toHaveProperty('timed_out');
    expect(pauses).toEqual([3000]);
    expect(fake.readMarks).toEqual([]);
  });

  it('gives up when the time is up, by the pauses it took, with the cursor where it was', async () => {
    const { call, pauses } = await open();
    const result = await call('wait_for_messages', { chat: IDS.alice, timeout_seconds: 10 });
    expect(result).toMatchObject({ timed_out: true, next_after_id: 106 });
    expect(result.messages).toEqual([]);
    expect(pauses.every((pause) => pause <= 5000)).toBe(true);
    expect(total(pauses)).toBe(10_000);
  });

  it('stops at once when the client cancels', async () => {
    const { service, pauses } = await open();
    const result = await service?.waitForMessages({ chat: IDS.alice, timeoutMs: 30_000, signal: AbortSignal.abort() });
    expect(result).toMatchObject({ timedOut: true });
    expect(pauses).toEqual([]);
  });

  it('never reports the account\'s own messages, and moves the cursor past them', async () => {
    const { call, fake } = await open();
    let looks = 0;
    fake.beforeCall = (method, chatId) => {
      if (method !== 'history' || chatId !== IDS.alice) return;
      looks++;
      if (looks === 2) fake.arrive(IDS.alice, 'sent from the phone', { outgoing: true });
      if (looks === 3) fake.arrive(IDS.alice, 'got it');
    };
    const result = await call('wait_for_messages', { chat: IDS.alice });
    expect(result.messages?.map((message) => message.text)).toEqual(['got it']);

    fake.beforeCall = null;
    const own = fake.arrive(IDS.alice, 'one more from me', { outgoing: true });
    const quiet = await call('wait_for_messages', { chat: IDS.alice, after_id: result.next_after_id, timeout_seconds: 5 });
    expect(quiet).toMatchObject({ timed_out: true, next_after_id: own.id });
    expect(quiet.messages).toEqual([]);
  });

  it('continues from its cursor without a gap, also through a busy chat', async () => {
    const { call, fake } = await open();
    const first = await call('wait_for_messages', { chat: IDS.alice, after_id: 104 });
    expect(first.messages?.map((message) => message.id)).toEqual([105, 106]);
    expect(first.next_after_id).toBe(106);

    const burst = Array.from({ length: 150 }, (_, index) => fake.arrive(IDS.alice, `line ${index}`).id);
    const received: number[] = [];
    let after = first.next_after_id;
    for (let call_ = 0; call_ < 5 && received.length < burst.length; call_++) {
      const next = await call('wait_for_messages', { chat: IDS.alice, after_id: after });
      received.push(...(next.messages ?? []).map((message) => message.id));
      after = next.next_after_id;
    }
    expect(received).toEqual(burst);
  });

  it('refuses a chat the server may not read, before looking at it', async () => {
    const { callRaw, fake } = await open();
    const result = await callRaw('wait_for_messages', { chat: IDS.service });
    expect(result.isError).toBe(true);
    expect(fake.callsTo(IDS.service)).toEqual([]);
  });

  it('takes after_id only with a chat and a cursor only without one', async () => {
    const { callRaw } = await open();
    expect((await callRaw('wait_for_messages', { after_id: 5 })).text).toContain('after_id needs a chat');
    expect((await callRaw('wait_for_messages', { chat: IDS.alice, cursor: 'e30' })).text).toContain('cursor is for waiting without a chat');
    expect((await callRaw('wait_for_messages', { cursor: 'not a cursor' })).text).toContain('cursor is not valid');
  });

  it('reports only messages of the chat asked for, whatever Telegram adds', async () => {
    const { call, fake } = await open();
    // Private-chat ids are account-wide: a newer message of another chat is the stray that matters.
    fake.historyStrays = [fake.arrive(IDS.bob, 'meant for another chat')];
    const result = await call('wait_for_messages', { chat: IDS.alice, after_id: 106, timeout_seconds: 5 });
    expect(result).toMatchObject({ timed_out: true, next_after_id: 106 });
    expect(result.messages).toEqual([]);
  });
});

describe('older read paths without min_id', () => {
  it('get_messages after_id keeps what Telegram adds from below the anchor or from another chat out', async () => {
    const { call, fake } = await open();
    fake.historyStrays = [fake.own(IDS.alice, 100), fake.own(IDS.bob, 200)];
    const result = await call('get_messages', { chat: IDS.alice, after_id: 104 });
    expect(result.messages?.map((message) => message.id)).toEqual([105, 106]);
    expect(result).not.toHaveProperty('more');
    // At the newest message nothing lies above; what the window holds below it does not make the page full.
    const top = await call('get_messages', { chat: IDS.alice, after_id: 106, limit: 1 });
    expect(top.messages).toEqual([]);
    expect(top).not.toHaveProperty('more');
  });

  it('get_unread keeps read messages and other chats\' messages out', async () => {
    const { call, fake } = await open();
    // Alice has read up to 104; 100 is read, 200 is Bob's.
    fake.historyStrays = [fake.own(IDS.alice, 100), fake.own(IDS.bob, 200)];
    const result = await call('get_unread');
    const alice = result.chats?.find((chat) => chat.id === IDS.alice);
    expect(alice?.messages?.map((message) => message.id)).toEqual([105, 106]);
  });
});

describe('wait_for_messages across chats', () => {
  it('reports chats with a new incoming message, never a hidden chat or the service chat', async () => {
    const { call, fake, pauses } = await open({ env: { TELEGRAM_EXCLUDE_CHATS: String(IDS.bob) } });
    let looks = 0;
    fake.beforeCall = (method) => {
      if (method !== 'dialogs') return;
      looks++;
      if (looks === 2) {
        fake.arrive(IDS.bob, 'hidden news');
        fake.arrive(IDS.service, 'Login code: 99999');
      }
      if (looks === 3) fake.arrive(IDS.alice, 'hello again');
    };
    const result = await call('wait_for_messages');
    expect(result.chats?.map((chat) => chat.id)).toEqual([IDS.alice]);
    expect(result.chats?.[0]).toMatchObject({ unread: 2, last_message: { text: 'hello again' } });
    expect(pauses).toEqual([3000, 3000]);
    expect(JSON.stringify(result)).not.toContain('99999');
  });

  it('never reports the account\'s own messages, and times out by its pauses', async () => {
    const { call, fake, pauses } = await open();
    let looks = 0;
    fake.beforeCall = (method) => {
      if (method === 'dialogs' && ++looks === 2) fake.arrive(IDS.alice, 'from my phone', { outgoing: true });
    };
    const result = await call('wait_for_messages', { timeout_seconds: 7 });
    expect(result.timed_out).toBe(true);
    expect(result.chats).toEqual([]);
    expect(typeof result.next_cursor).toBe('string');
    expect(total(pauses)).toBe(7000);
  });

  it('reports a message once: the calls after it wait out their time', async () => {
    const { call, fake, pauses } = await open();
    let looks = 0;
    fake.beforeCall = (method) => {
      if (method === 'dialogs' && ++looks === 2) fake.arrive(IDS.alice, 'only once');
    };
    const first = await call('wait_for_messages', { timeout_seconds: 5 });
    expect(first.chats?.map((chat) => chat.id)).toEqual([IDS.alice]);
    expect(pauses).toEqual([3000]);

    fake.beforeCall = null;
    const second = await call('wait_for_messages', { cursor: first.next_cursor, timeout_seconds: 5 });
    expect(second.timed_out).toBe(true);
    expect(second.chats).toEqual([]);
    const third = await call('wait_for_messages', { cursor: second.next_cursor, timeout_seconds: 5 });
    expect(third.timed_out).toBe(true);
    expect(third.chats).toEqual([]);
    expect(pauses).toEqual([3000, 3000, 2000, 3000, 2000]);
  });

  it('continues from its cursor without a gap, also within the same second', async () => {
    const { call, fake } = await open();
    fake.arrive(IDS.alice, 'first');
    let looks = 0;
    fake.beforeCall = (method) => {
      if (method === 'dialogs' && ++looks === 2) fake.arrive(IDS.scammer, 'same second, other chat');
    };
    // The first look takes its bearings: Alice's message, dated NOW, is already there.
    const first = await call('wait_for_messages', { timeout_seconds: 5 });
    expect(first.chats?.map((chat) => chat.id)).toEqual([IDS.scammer]);

    fake.beforeCall = null;
    fake.arrive(IDS.alice, 'same second, same chat');
    const second = await call('wait_for_messages', { cursor: first.next_cursor, timeout_seconds: 5 });
    expect(second.chats?.map((chat) => chat.id)).toEqual([IDS.alice]);

    fake.arrive(IDS.scammer, 'a second later', { date: new Date(NOW.getTime() + 1000) });
    const third = await call('wait_for_messages', { cursor: second.next_cursor, timeout_seconds: 5 });
    expect(third.chats?.map((chat) => chat.id)).toEqual([IDS.scammer]);
    expect(third.chats?.[0]).toMatchObject({ last_message: { text: 'a second later' } });
  });

  it('takes its bearings from Telegram\'s dates, not the local clock', async () => {
    // The local clock runs an hour fast; Telegram dates the new message NOW.
    const { call, fake } = await open({ now: () => NOW.getTime() + 3_600_000 });
    let looks = 0;
    fake.beforeCall = (method) => {
      if (method === 'dialogs' && ++looks === 2) fake.arrive(IDS.alice, 'still news');
    };
    const result = await call('wait_for_messages', { timeout_seconds: 5 });
    expect(result.chats?.map((chat) => chat.id)).toEqual([IDS.alice]);
  });
});
