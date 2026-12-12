import { describe, expect, it } from 'vitest';
import { AccessPolicy, ChatList, type PolicyContext, type PolicyOptions, type PolicySubject } from '../src/safety/policy.js';

const SERVICE_IDS = [777000, 489000, 333000];

function policy(overrides: Partial<PolicyOptions> = {}): AccessPolicy {
  return new AccessPolicy({
    allow: null,
    folder: null,
    deny: new ChatList(),
    send: ChatList.parse('me', 'TELEGRAM_SEND_CHATS', { allowAny: true }),
    publicLookup: false,
    ...overrides,
  });
}

const list = (value: string) => ChatList.parse(value, 'TEST', { allowAny: true });
const chat = (id: number, ...usernames: string[]): PolicySubject => ({ id, usernames, isSelf: false });
const SELF: PolicySubject = { id: 1111, usernames: ['owner'], isSelf: true };
const KNOWN: PolicyContext = { known: true, folderIds: null };
const UNKNOWN: PolicyContext = { known: false, folderIds: null };

describe('ChatList.parse', () => {
  it('accepts ids, usernames and me separated by commas, spaces and newlines', () => {
    const parsed = ChatList.parse(' 123, @Alice\n-1001234567890  me,,https://t.me/Bob\t', 'TELEGRAM_CHATS');
    expect([...parsed.ids].sort()).toEqual([-1001234567890, 123]);
    expect([...parsed.usernames].sort()).toEqual(['alice', 'bob']);
    expect(parsed.self).toBe(true);
    expect(parsed.any).toBe(false);
  });

  it('refuses a bare word, which is how a chat title split on its spaces would arrive', () => {
    // "Family Chat" must not quietly become the usernames @family and @chat.
    expect(() => ChatList.parse('Family Chat', 'TELEGRAM_EXCLUDE_CHATS')).toThrow(/TELEGRAM_EXCLUDE_CHATS: "Family" is neither an id nor an @username/);
    expect(() => ChatList.parse('123, bob', 'TELEGRAM_CHATS')).toThrow(/"bob" is neither an id nor an @username.*use the numeric id/);
  });

  it('accepts * only when allowAny is set', () => {
    expect(ChatList.parse('*', 'TELEGRAM_SEND_CHATS', { allowAny: true }).any).toBe(true);
    expect(() => ChatList.parse('123,*', 'TELEGRAM_CHATS')).toThrow(/TELEGRAM_CHATS: "\*" is not allowed/);
  });

  it('throws an error naming the variable for a bad entry instead of skipping it', () => {
    expect(() => ChatList.parse('123, @ab, @bob', 'TELEGRAM_EXCLUDE_CHATS')).toThrow(/^TELEGRAM_EXCLUDE_CHATS: /);
    expect(() => ChatList.parse('t.me/+invite', 'TELEGRAM_CHATS')).toThrow(/TELEGRAM_CHATS: Invite links/);
    expect(() => ChatList.parse('t.me/durov/5', 'TELEGRAM_SEND_CHATS')).toThrow(/TELEGRAM_SEND_CHATS: .*points at a message/);
  });

  it('is empty for an unset or blank value', () => {
    for (const list of [ChatList.parse(undefined, 'X'), ChatList.parse(' \n ', 'X')]) expect([list.size, list.any]).toEqual([0, false]);
  });

  it('refuses separators with no chat between them, which is what a list of unset variables leaves behind', () => {
    expect(() => ChatList.parse(' ,\n ', 'TELEGRAM_EXCLUDE_CHATS')).toThrow('TELEGRAM_EXCLUDE_CHATS holds no chat');
  });
});

describe('Telegram service chats', () => {
  it.each(SERVICE_IDS)('%i is never readable or sendable, even when named everywhere and known', (id) => {
    const p = policy({ allow: list(String(id)), send: list(`${id},*`), publicLookup: true });
    const subject = chat(id, 'telegram');
    expect(p.read(subject, KNOWN).ok).toBe(false);
    expect(p.send(subject, KNOWN).ok).toBe(false);
    expect(policy().read(subject, KNOWN).ok).toBe(false);
  });

  it.each(SERVICE_IDS)('%i may not be resolved as an unknown chat', (id) => {
    const p = policy({ allow: list(String(id)), send: list(String(id)), publicLookup: true });
    expect(p.mayResolveUnknown({ kind: 'id', id })).toBe(false);
  });

  it('explains why a service chat is refused', () => {
    const verdict = policy().read(chat(777000), KNOWN);
    expect(verdict).toMatchObject({ ok: false, reason: expect.stringMatching(/service chats/) });
  });
});

describe('deny list', () => {
  it('beats the allow list and the send list, by id and by username', () => {
    const p = policy({ allow: list('42,@bob'), deny: list('42,@bob'), send: list('42,@bob') });
    for (const subject of [chat(42), chat(7, 'bob')]) {
      expect(p.read(subject, KNOWN)).toMatchObject({ ok: false, reason: expect.stringMatching(/TELEGRAM_EXCLUDE_CHATS/) });
      expect(p.send(subject, KNOWN).ok).toBe(false);
    }
  });

  it('hides Saved Messages when me is denied', () => {
    expect(policy({ deny: list('me') }).read(SELF, KNOWN).ok).toBe(false);
  });
});

describe('read without an allow list', () => {
  it('allows known chats and Saved Messages, refuses unknown chats', () => {
    const p = policy();
    expect(p.read(chat(42), KNOWN).ok).toBe(true);
    expect(p.read(SELF, UNKNOWN).ok).toBe(true);
    expect(p.read(chat(43, 'stranger'), UNKNOWN)).toMatchObject({ ok: false, reason: expect.stringMatching(/TELEGRAM_PUBLIC_LOOKUP/) });
  });

  it('with public lookup allows an unknown chat with a username but not one without', () => {
    const p = policy({ publicLookup: true });
    expect(p.read(chat(43, 'public_channel'), UNKNOWN).ok).toBe(true);
    expect(p.read(chat(44), UNKNOWN).ok).toBe(false);
  });
});

describe('read with an allow list', () => {
  it('allows only named chats, by id or by any of their usernames, known or not', () => {
    const p = policy({ allow: list('42, @second_name') });
    expect(p.read(chat(42), UNKNOWN).ok).toBe(true);
    expect(p.read(chat(50, 'first_name', 'second_name'), UNKNOWN).ok).toBe(true);
    expect(p.read(chat(51, 'other'), KNOWN).ok).toBe(false);
  });

  it('allows Saved Messages only when me is listed', () => {
    expect(policy({ allow: list('42') }).read(SELF, KNOWN).ok).toBe(false);
    expect(policy({ allow: list('42,me') }).read(SELF, KNOWN).ok).toBe(true);
  });

  it('is not widened by public lookup', () => {
    expect(policy({ allow: list('42'), publicLookup: true }).read(chat(43, 'public_channel'), UNKNOWN).ok).toBe(false);
  });
});

describe('read with a folder', () => {
  it('allows chats whose id is in the folder and refuses the rest', () => {
    const p = policy({ folder: 'Work' });
    const context: PolicyContext = { known: true, folderIds: new Set([42]) };
    expect(p.read(chat(42), context).ok).toBe(true);
    expect(p.read(chat(43), context).ok).toBe(false);
    expect(p.read(SELF, context).ok).toBe(false);
  });

  it('fails closed when the folder could not be loaded, except for chats named in the allow list', () => {
    const p = policy({ folder: 'Work', allow: list('42') });
    const context: PolicyContext = { known: true, folderIds: 'unavailable' };
    expect(p.read(chat(42), context).ok).toBe(true);
    expect(p.read(chat(43), context)).toMatchObject({ ok: false, reason: expect.stringMatching(/folder "Work"/) });
    expect(policy({ folder: 'Work' }).read(chat(43), context).ok).toBe(false);
  });
});

describe('send', () => {
  it('by default allows only Saved Messages', () => {
    const p = policy();
    expect(p.send(SELF, KNOWN).ok).toBe(true);
    expect(p.send(chat(42), KNOWN)).toMatchObject({ ok: false, reason: expect.stringMatching(/TELEGRAM_SEND_CHATS/) });
  });

  it('allows a chat named in the send list', () => {
    const p = policy({ send: list('@friend') });
    expect(p.send(chat(42, 'friend'), KNOWN).ok).toBe(true);
    expect(p.send(chat(43, 'someone'), KNOWN).ok).toBe(false);
    expect(p.send(SELF, KNOWN).ok).toBe(false);
  });

  it('with * allows known chats and Saved Messages but not an unknown chat reached through public lookup', () => {
    const p = policy({ send: list('*'), publicLookup: true });
    expect(p.send(chat(42), KNOWN).ok).toBe(true);
    expect(p.send(SELF, UNKNOWN).ok).toBe(true);
    const stranger = chat(43, 'public_channel');
    expect(p.read(stranger, UNKNOWN).ok).toBe(true);
    expect(p.send(stranger, UNKNOWN).ok).toBe(false);
  });

  it('never allows a chat that is not readable', () => {
    const p = policy({ allow: list('42'), send: list('43,*') });
    expect(p.send(chat(43), KNOWN).ok).toBe(false);
    expect(p.send(chat(44), KNOWN).ok).toBe(false);
    expect(p.send(chat(42), KNOWN).ok).toBe(true);
  });
});

describe('mayResolveUnknown', () => {
  it('is true for references named in the allow list or the send list', () => {
    const p = policy({ allow: list('42,@alice'), send: list('@bob') });
    expect(p.mayResolveUnknown({ kind: 'id', id: 42 })).toBe(true);
    expect(p.mayResolveUnknown({ kind: 'username', username: 'alice' })).toBe(true);
    expect(p.mayResolveUnknown({ kind: 'username', username: 'bob' })).toBe(true);
    expect(p.mayResolveUnknown({ kind: 'username', username: 'carol' })).toBe(false);
  });

  it('with public lookup and no allow list is true for a username but false for a numeric id', () => {
    const p = policy({ publicLookup: true });
    expect(p.mayResolveUnknown({ kind: 'username', username: 'public_channel' })).toBe(true);
    expect(p.mayResolveUnknown({ kind: 'id', id: 42 })).toBe(false);
  });

  it('is false for an unnamed username without public lookup, or when an allow list restricts reads', () => {
    expect(policy().mayResolveUnknown({ kind: 'username', username: 'public_channel' })).toBe(false);
    expect(policy({ allow: list('42'), publicLookup: true }).mayResolveUnknown({ kind: 'username', username: 'public_channel' })).toBe(false);
  });
});
