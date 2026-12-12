import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { createService } from '../src/runtime.js';
import { cleanOutgoing } from '../src/safety/untrusted.js';
import type { TelegramService } from '../src/telegram/service.js';
import type { RawMedia } from '../src/telegram/types.js';
import { FakeTelegram } from './fake-telegram.js';
import { IDS, NOW, extraChat, longChannel, seed } from './fixtures.js';
import { type Harness, type HarnessOptions, connect } from './harness.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const HOUR = 60 * 60_000;
const DOCUMENT: RawMedia = { kind: 'document', size: 16, selfDestructing: false, spoiler: false, downloadable: true, viewable: false };
const VOICE: RawMedia = { kind: 'voice', duration: 4, selfDestructing: false, spoiler: false, downloadable: true, viewable: false };
const render = (message: { id: number }) => JSON.stringify({ id: message.id });

/** A harness whose clock the test moves, and the service behind its tools. */
async function open(options: HarnessOptions = {}): Promise<{ harness: Harness; service: TelegramService; clock: { now: number } }> {
  const clock = { now: NOW.getTime() };
  h = await connect({ now: () => clock.now, ...options });
  if (!h.service) throw new Error('the harness has no service');
  return { harness: h, service: h.service, clock };
}

const attempts = (harness: Harness, tool: string) => harness.audit().filter((entry) => entry.tool === tool && entry.event === 'attempt').length;

describe('outgoing text carries nothing the user cannot see', () => {
  it('drops every joiner and variation selector that changes nothing the reader sees', () => {
    // About 2 KB of hidden bits after a short visible reply: what an injected model would try.
    expect(cleanOutgoing(`ok, thanks${'\u200C\u200D'.repeat(2000)}`)).toBe('ok, thanks');
    // A mark pair after every letter: some 5 bits per character in text that looks plain.
    const marked = (text: string) => Array.from(text, (char, index) => `${char}${String.fromCodePoint(0xfe00 + (index % 16))}\u200D`).join('');
    expect(cleanOutgoing(marked('ok, see you tomorrow'))).toBe('ok, see you tomorrow');
    expect(cleanOutgoing(marked('привет, до завтра'))).toBe('привет, до завтра');
    expect(cleanOutgoing(marked('Γειά 2024 東京'))).toBe('Γειά 2024 東京');
    expect(cleanOutgoing('a\u200D\u200Db\u200C\u200Cc')).toBe('abc');
    // A joiner at the start, after a space or at the start of a line joins nothing.
    expect(cleanOutgoing('\u200Dhi \u200Dthere\n\uFE0Fend')).toBe('hi there\nend');
  });

  it('keeps one text or emoji style selector, and only after a pictograph or inside a keycap', () => {
    expect(cleanOutgoing('☺\uFE0E')).toBe('☺\uFE0E');
    expect(cleanOutgoing('☺\uFE0F\uFE0E\uFE0F')).toBe('☺\uFE0F');
    // The other fourteen selectors change no emoji, nor do the supplementary ones (U+E0100 and up).
    expect(cleanOutgoing('❤\uFE01 ❤\u{E0100}')).toBe('❤ ❤');
    expect(cleanOutgoing('ok\uFE0F')).toBe('ok');
    // A digit takes the selector only as a keycap: after the digits of a time or a phone number it would be a hidden bit each.
    expect(cleanOutgoing('at 5\uFE0F:30\uFE0E, #\uFE0Ftag, 2\uFE0E\u20E3')).toBe('at 5:30, #tag, 2\u20E3');
    expect(cleanOutgoing('7\uFE0F\u20E3')).toBe('7\uFE0F\u20E3');
  });

  it('keeps a joiner in an emoji only between an emoji and the pictograph after it', () => {
    expect(cleanOutgoing('👍\u200D\nnext')).toBe('👍\nnext');
    expect(cleanOutgoing('👍\u200D')).toBe('👍');
    expect(cleanOutgoing('👍\u200Da')).toBe('👍a');
  });

  it('turns every space character into a plain space, and leaves tabs and line breaks', () => {
    for (const space of ['\u00A0', '\u2000', '\u2003', '\u2007', '\u2009', '\u200A', '\u202F', '\u205F', '\u3000']) {
      expect(cleanOutgoing(`a${space}b`)).toBe('a b');
    }
    expect(cleanOutgoing('a\tb\nc')).toBe('a\tb\nc');
  });

  it('drops spaces at the end of every line, so nothing is hidden past the edge of the prompt', () => {
    expect(cleanOutgoing('line one   \nline two\t\n \n\t\n\nend  ')).toBe('line one\nline two\n\nend');
  });

  it('leaves emoji sequences whole: families, flags, skin tones, keycaps and joined pictographs', () => {
    const emoji = ['👨‍👩‍👧‍👦', '🇰🇿', '🏳️‍🌈', '🏳️‍⚧️', '❤️‍🔥', '👍🏽', '👩🏽‍💻', '🧑🏽‍🚀', '👩‍🦰', '👨‍⚕️', '1️⃣', '#️⃣', '*️⃣', '👁️‍🗨️', '🧑‍🤝‍🧑', '❤️'];
    for (const sequence of emoji) expect(cleanOutgoing(sequence)).toBe(sequence);
    const sentence = `see you 👨‍👩‍👧 at 7️⃣, ❤️‍🔥 ${emoji.join(' ')}`;
    expect(cleanOutgoing(sentence)).toBe(sentence);
  });

  it('turns the England, Scotland and Wales flags into a plain black flag: they are made of tag characters', () => {
    expect(cleanOutgoing('🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}')).toBe('🏴');
  });

  it('leaves Persian and Indic words that need a joiner or a non-joiner as they are', () => {
    // Persian "I want" with a zero-width non-joiner; Hindi, Malayalam, Sinhala and Bengali conjuncts with a joiner after a
    // virama or a letter; Malayalam and Bengali words ending in one, as older spellings do.
    for (const word of ['می‌خواهم', 'क्‍ष', 'ന്‍', 'ශ්‍රී', 'র‍্যাব', 'ক্‍', 'ശ്‍ ok']) expect(cleanOutgoing(word)).toBe(word);
  });

  it('sends exactly the text the confirmation shows', async () => {
    const { harness, service } = await open({ env: { TELEGRAM_ALLOW: 'send' } });
    const prepared = await service.prepareSend({ chat: 'me', text: `ok, thanks${'\u200D'.repeat(500)}  `, silent: false, allowDuplicate: false });
    expect(prepared.text).toBe('ok, thanks');
    await service.commitSend(prepared, 'user');
    expect(harness.fake.sent.map((sent) => sent.text)).toEqual([prepared.text]);
  });
});

describe('budgets of the changes that are not sends', () => {
  it('marks at most 60 chats read per hour, and a refused call writes no attempt', async () => {
    const { harness, service, clock } = await open({ env: { TELEGRAM_ALLOW: 'mark_read' } });
    for (let i = 0; i < 60; i++) await service.markRead({ chat: IDS.alice, clearMentions: false });
    await expect(service.markRead({ chat: IDS.bob, clearMentions: false })).rejects.toThrow('Mark-read limit reached: 60 chats per hour');
    expect(harness.fake.count('markRead')).toBe(60);
    expect(attempts(harness, 'mark_read')).toBe(60);
    clock.now += HOUR;
    await service.markRead({ chat: IDS.bob, clearMentions: false });
  });

  it('saves at most 60 drafts per hour', async () => {
    const people = Array.from({ length: 61 }, (_, index) => extraChat(6000 + index, `Person ${index}`, ['hi']));
    const { harness, service } = await open({ env: { TELEGRAM_ALLOW: 'draft' }, extraChats: people });
    for (const person of people.slice(0, 60)) await service.saveDraft({ chat: person.peer.id, text: 'draft', replace: false });
    await expect(service.saveDraft({ chat: 6060, text: 'draft', replace: false })).rejects.toThrow('Draft limit reached: 60 per hour');
    expect(harness.fake.count('saveDraft')).toBe(60);
    expect(attempts(harness, 'save_draft')).toBe(60);
  });

  it('overwrites at most 10 of the user’s drafts per hour, while new drafts go on', async () => {
    const { harness, service, clock } = await open({ env: { TELEGRAM_ALLOW: 'draft' } });
    for (let i = 0; i < 10; i++) await service.saveDraft({ chat: IDS.bob, text: `version ${i}`, replace: true });
    await expect(service.saveDraft({ chat: IDS.bob, text: 'version 10', replace: true })).rejects.toThrow('overwriting drafts: 10 per hour');
    expect(harness.fake.draftOf(IDS.bob)).toBe('version 9');
    // A draft in a chat without one overwrites nothing.
    await service.saveDraft({ chat: IDS.alice, text: 'new', replace: true });
    clock.now += HOUR;
    await service.saveDraft({ chat: IDS.bob, text: 'version 10', replace: true });
    expect(harness.fake.draftOf(IDS.bob)).toBe('version 10');
  });

  it('sets at most 100 reactions per 24 hours, on top of 10 a minute', async () => {
    const { harness, service, clock } = await open({ env: { TELEGRAM_ALLOW: 'react', TELEGRAM_SEND_CHATS: '*' } });
    for (let i = 0; i < 100; i++) {
      if (i > 0 && i % 10 === 0) clock.now += 61_000;
      await service.react({ chat: IDS.alice, messageId: 105, emoji: '👍' });
    }
    clock.now += 61_000;
    await expect(service.react({ chat: IDS.alice, messageId: 105, emoji: '👍' })).rejects.toThrow('Reaction limit reached: 100 per 24 hours');
    expect(harness.fake.reactions).toHaveLength(100);
    expect(attempts(harness, 'send_reaction')).toBe(100);
    clock.now += 24 * HOUR;
    await service.react({ chat: IDS.alice, messageId: 105, emoji: '👍' });
  });

  it('downloads at most 60 files per hour', async () => {
    const files = extraChat(7000, 'Files', Array.from({ length: 61 }, (_, index) => `file ${index}`));
    const { harness, service } = await open({ env: { TELEGRAM_ALLOW: 'download' }, extraChats: [files] });
    for (const message of files.messages) message.media = DOCUMENT;
    for (const message of files.messages.slice(0, 60)) await service.download({ chat: 7000, messageId: message.id });
    const last = files.messages[60]?.id ?? 0;
    await expect(service.download({ chat: 7000, messageId: last })).rejects.toThrow('Download limit reached: 60 files per hour');
    expect(harness.fake.count('download')).toBe(60);
    expect(attempts(harness, 'download_media')).toBe(60);
  });

  it('writes at most 60 export parts per hour', async () => {
    const { harness, service, clock } = await open({ env: { TELEGRAM_ALLOW: 'export' } });
    for (let i = 0; i < 60; i++) {
      // A second apart, so each part gets a file name of its own.
      clock.now += 1000;
      await service.exportChat({ chat: 'me', maxMessages: 10 }, render);
    }
    await expect(service.exportChat({ chat: 'me', maxMessages: 10 }, render)).rejects.toThrow('Export limit reached: 60 parts per hour');
    expect(harness.fake.count('openExport')).toBe(60);
    expect(attempts(harness, 'export_chat')).toBe(60);
  });

  it('looks up at most 20 usernames per hour on Telegram, and not those the configuration names', async () => {
    const { harness, service } = await open({ env: { TELEGRAM_PUBLIC_LOOKUP: 'true', TELEGRAM_SEND_CHATS: '@open_channel' } });
    for (let i = 0; i < 20; i++) await expect(service.resolve(`@nobody_${i}`)).rejects.toThrow('is not one of');
    await expect(service.resolve('@nobody_20')).rejects.toThrow('Lookup limit reached: 20 usernames per hour');
    // A username Telegram did not know is remembered: asking again costs nothing.
    await expect(service.resolve('@nobody_0')).rejects.toThrow('is not one of');
    expect(harness.fake.count('resolveUsername')).toBe(20);
    expect((await service.resolve('@open_channel')).peer.id).toBe(IDS.publicChannel);
  });

  it('counts a username once per hour, however often the chat it names is read', async () => {
    const { harness, service } = await open({ env: { TELEGRAM_PUBLIC_LOOKUP: 'true' } });
    for (let i = 0; i < 25; i++) expect((await service.resolve('@open_channel')).peer.id).toBe(IDS.publicChannel);
    for (let i = 0; i < 19; i++) await expect(service.resolve(`@nobody_${i}`)).rejects.toThrow('is not one of');
    await expect(service.resolve('@nobody_19')).rejects.toThrow('Lookup limit reached');
    expect(harness.fake.count('resolveUsername')).toBe(44);
  });

  it('lets one message be asked about for a transcript 10 times per 24 hours', async () => {
    const { harness, service, clock } = await open({ env: { TELEGRAM_ALLOW: 'transcribe' } });
    harness.fake.own(IDS.alice, 100).media = VOICE;
    harness.fake.own(IDS.alice, 103).media = VOICE;
    for (let i = 0; i < 10; i++) await service.transcribe({ chat: IDS.alice, messageId: 100 });
    await expect(service.transcribe({ chat: IDS.alice, messageId: 100 })).rejects.toThrow('asked about 10 times in 24 hours');
    expect(harness.fake.count('transcribe')).toBe(10);
    expect(attempts(harness, 'transcribe_media')).toBe(10);
    // Another message is another transcription.
    await service.transcribe({ chat: IDS.alice, messageId: 103 });
    clock.now += 24 * 60 * 60_000;
    await service.transcribe({ chat: IDS.alice, messageId: 100 });
  });
});

describe('two calls at once', () => {
  it('lets one of two identical sends in flight go out', async () => {
    const { harness, service } = await open({ env: { TELEGRAM_ALLOW: 'send' } });
    const first = await service.prepareSend({ chat: 'me', text: 'hello', silent: false, allowDuplicate: false });
    const second = await service.prepareSend({ chat: 'me', text: 'hello', silent: false, allowDuplicate: false });
    const gate = harness.fake.hold('sendText');
    const going = service.commitSend(first, 'user');
    await gate.arrived;
    await expect(service.commitSend(second, 'user')).rejects.toThrow('being sent to this chat right now');
    gate.release();
    await going;
    expect(harness.fake.sent).toHaveLength(1);
  });

  it('runs one transfer at a time and refuses the next, download or export, without queueing it', async () => {
    const { harness, service } = await open({ env: { TELEGRAM_ALLOW: 'download,export' } });
    const gate = harness.fake.hold('download');
    const running = service.download({ chat: IDS.alice, messageId: 104 });
    await gate.arrived;
    await expect(service.download({ chat: IDS.alice, messageId: 103 })).rejects.toThrow('Another download or export is running');
    await expect(service.exportChat({ chat: 'me', maxMessages: 10 }, render)).rejects.toThrow('Another download or export is running');
    gate.release();
    await running;
    expect(harness.fake.count('download')).toBe(1);
    expect(harness.fake.count('openExport')).toBe(0);
    // Once it is over, the next one runs.
    await service.download({ chat: IDS.alice, messageId: 103 });
  });

  it('runs the next transfer after one that failed and after one that was cancelled', async () => {
    const { harness, service } = await open({ env: { TELEGRAM_ALLOW: 'download', TELEGRAM_MAX_DOWNLOAD_MB: '10' } });
    harness.fake.failNext.set('download', 'forbidden');
    await expect(service.download({ chat: IDS.alice, messageId: 104 })).rejects.toThrow();
    // A file of several pieces, so the cancel lands before the last one.
    const controller = new AbortController();
    harness.fake.afterChunk = () => controller.abort();
    await expect(service.download({ chat: IDS.news, messageId: 5 }, controller.signal)).rejects.toThrow('cancelled');
    harness.fake.afterChunk = null;
    expect((await service.download({ chat: IDS.alice, messageId: 104 })).bytes).toBe(1200);
  });

  it('asks Telegram once for the folder when two calls need it at the same time', async () => {
    const { harness, service } = await open({ env: { TELEGRAM_FOLDER: 'Work' } });
    const gate = harness.fake.hold('folders');
    const both = Promise.all([0, 1].map(() => service.listChats({ unreadOnly: false, archived: false, limit: 20 })));
    await gate.arrived;
    gate.release();
    for (const result of await both) expect(result.chats.map((dialog) => dialog.peer.id).sort()).toEqual([IDS.alice, IDS.team].sort());
    expect(harness.fake.count('folders')).toBe(1);
  });

  it('asks Telegram once about a username two calls look up at the same time', async () => {
    const { harness, service } = await open({ env: { TELEGRAM_PUBLIC_LOOKUP: 'true' } });
    const gate = harness.fake.hold('resolveUsername');
    const both = Promise.all([0, 1].map(() => service.resolve('@open_channel')));
    await gate.arrived;
    gate.release();
    expect((await both).map((resolved) => resolved.peer.id)).toEqual([IDS.publicChannel, IDS.publicChannel]);
    expect(harness.fake.count('resolveUsername')).toBe(1);
  });
});

describe('the folder when Telegram does not answer', () => {
  it('keeps a folder read a moment ago through a failed refresh, and hides it once nobody could confirm it for 10 minutes', async () => {
    const { harness, service, clock } = await open({ env: { TELEGRAM_FOLDER: 'Work' } });
    const visible = async () => (await service.listChats({ unreadOnly: false, archived: false, limit: 20 })).chats.map((dialog) => dialog.peer.id);
    expect(await visible()).toContain(IDS.alice);
    harness.fake.flooded.add('folders');
    clock.now += 5 * 60_000 + 1;
    expect(await visible()).toContain(IDS.alice);
    expect(harness.logs.some((line) => line.includes('could not read the folders'))).toBe(true);
    clock.now += 5 * 60_000;
    expect(await visible()).toEqual([]);
    harness.fake.flooded.clear();
    clock.now += 31_000;
    expect(await visible()).toContain(IDS.alice);
  });
});

describe('the chat list goes stale', () => {
  it('stops reading and sending to a chat the user left, at the first lookup 6 hours after the last full read', async () => {
    const { harness, service, clock } = await open({ env: { TELEGRAM_ALLOW: 'send', TELEGRAM_SEND_CHATS: '*' } });
    await service.messages({ chat: IDS.bob, limit: 5 });
    harness.fake.leave(IDS.bob);
    clock.now += 6 * HOUR - 1;
    await service.messages({ chat: IDS.bob, limit: 5 });
    clock.now += 2;
    await expect(service.messages({ chat: IDS.bob, limit: 5 })).rejects.toThrow('is not one of this account');
    await expect(service.prepareSend({ chat: IDS.bob, text: 'hi', silent: false, allowDuplicate: false })).rejects.toThrow('is not one of this account');
  });
});

describe('get_chat', () => {
  it('shows a linked chat the account has joined since, whatever was looked up before', async () => {
    const channel = { ...longChannel(3, 0), linkedChatId: 5005 };
    const group = { ...extraChat(5005, 'Discussion', ['first comment']), inDialogs: false };
    const { harness, service, clock } = await open({ extraChats: [channel, group] });
    expect((await service.chat(channel.peer.id)).info.linkedChatId).toBeNull();
    harness.fake.join(5005);
    clock.now += 11_000;
    expect((await service.chat(channel.peer.id)).info.linkedChatId).toBe(5005);
  });
});

/** One way to change something, with what it takes to get there and the gateway method that carries it out. */
interface WritePath {
  name: string;
  allow: string;
  method: string;
  /** Runs before the audit log is broken: whatever the change needs to exist first. */
  setup?: (service: TelegramService, harness: Harness) => Promise<() => Promise<unknown>>;
  run?: (service: TelegramService) => Promise<unknown>;
}

const WRITE_PATHS: WritePath[] = [
  { name: 'save_draft', allow: 'draft', method: 'saveDraft', run: (service) => service.saveDraft({ chat: IDS.alice, text: 'hi', replace: false }) },
  { name: 'mark_read', allow: 'mark_read', method: 'markRead', run: (service) => service.markRead({ chat: IDS.alice, clearMentions: false }) },
  { name: 'send_reaction', allow: 'react', method: 'setReaction', run: (service) => service.react({ chat: IDS.alice, messageId: 105, emoji: '👍' }) },
  {
    name: 'transcribe_media',
    allow: 'transcribe',
    method: 'transcribe',
    setup: async (service, harness) => {
      harness.fake.own(IDS.alice, 100).media = VOICE;
      return () => service.transcribe({ chat: IDS.alice, messageId: 100 });
    },
  },
  {
    name: 'organize_chats',
    allow: 'organize',
    method: 'setArchived',
    // Each chat is handled on its own: a chat's failure is its result, so the result is turned back into the error here.
    run: async (service) => {
      const [outcome] = (await service.organize({ chats: [IDS.alice], archive: true })).chats;
      if (outcome?.error) throw new Error(outcome.error);
    },
  },
  {
    name: 'cancel_scheduled',
    allow: 'send',
    method: 'deleteScheduled',
    setup: async (service) => {
      const at = new Date(NOW.getTime() + HOUR);
      const scheduled = await service.commitSend(await service.prepareSend({ chat: 'me', text: 'later', silent: false, allowDuplicate: false, sendAt: at }), 'user');
      return async () => service.commitCancel(await service.prepareCancel({ chat: 'me', scheduledId: scheduled.id }), 'user');
    },
  },
  {
    name: 'undo_send',
    allow: 'send',
    method: 'deleteMessages',
    setup: async (service) => {
      const sent = await service.commitSend(await service.prepareSend({ chat: 'me', text: 'oops', silent: false, allowDuplicate: false }), 'user');
      return async () => service.commitUndo(await service.prepareUndo({ chat: 'me', messageId: sent.id }), 'user');
    },
  },
];

describe('every change, under the audit rules', () => {
  async function ready(path: WritePath): Promise<{ harness: Harness; act: () => Promise<unknown> }> {
    const { harness, service } = await open({ env: { TELEGRAM_ALLOW: path.allow, TELEGRAM_SEND_CHATS: '*' } });
    const { run } = path;
    const act = path.setup ? await path.setup(service, harness) : run ? () => run(service) : null;
    if (!act) throw new Error(`${path.name} has neither setup nor run`);
    return { harness, act };
  }

  for (const path of WRITE_PATHS) {
    it(`${path.name}: nothing happens when the attempt cannot be written`, async () => {
      const { harness, act } = await ready(path);
      const file = harness.config.auditFile ?? '';
      rmSync(file, { force: true });
      mkdirSync(file, { recursive: true });
      const error = await act().then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(String(error)).toContain('audit log is not writable');
      // The model reads this: the disk's code, never the path, which names the user's home folder.
      expect(String(error)).not.toContain(harness.dir);
      expect(harness.fake.count(path.method)).toBe(0);
    });

    it(`${path.name}: a timeout is recorded as unconfirmed, and the model is told to check`, async () => {
      const { harness, act } = await ready(path);
      harness.fake.failNext.set(path.method, 'timeout');
      await expect(act()).rejects.toThrow('may or may not have happened: check before trying again');
      const own = harness.audit().filter((entry) => entry.tool === path.name);
      expect(own.slice(-2).map((entry) => entry.event)).toEqual(['attempt', 'unconfirmed']);
    });

    it(`${path.name}: a failure of this server's own code still ends the attempt with an outcome line`, async () => {
      const { harness, act } = await ready(path);
      harness.fake.beforeCall = (method) => {
        if (method === path.method) throw new TypeError('a bug');
      };
      await expect(act()).rejects.toThrow('Unexpected failure (TypeError)');
      const own = harness.audit().filter((entry) => entry.tool === path.name);
      expect(own.slice(-2)).toMatchObject([{ event: 'attempt' }, { event: 'unconfirmed', error: 'TypeError' }]);
      expect(harness.logs.some((line) => line.includes('a bug'))).toBe(true);
    });
  }

  it('transcribe_media: a bug while asking again still writes the outcome', async () => {
    const { harness, service } = await open({ env: { TELEGRAM_ALLOW: 'transcribe' } });
    harness.fake.own(IDS.alice, 100).media = VOICE;
    harness.fake.transcripts = [{ text: '', pending: true }];
    harness.fake.beforeCall = (method) => {
      if (method === 'transcribe' && harness.fake.count('transcribe') === 2) throw new TypeError('a bug');
    };
    await expect(service.transcribe({ chat: IDS.alice, messageId: 100 })).rejects.toThrow('Unexpected failure (TypeError)');
    expect(harness.audit().map((entry) => entry.event)).toEqual(['attempt', 'unconfirmed']);
  });

  it('organize_chats: the line of a failed step says which steps were done before it', async () => {
    const { harness, service } = await open({ env: { TELEGRAM_ALLOW: 'organize' } });
    harness.fake.failNext.set('setMuteUntil', 'forbidden');
    const [outcome] = (await service.organize({ chats: [IDS.alice], archive: true, mute: 'forever' })).chats;
    expect(outcome).toMatchObject({ done: ['archived'] });
    expect(harness.audit().at(-1)).toMatchObject({ tool: 'organize_chats', event: 'failed', done: 'archived' });
  });

  it('organize_chats: a bug stops the call instead of becoming one chat’s result', async () => {
    const { harness, service } = await open({ env: { TELEGRAM_ALLOW: 'organize' } });
    harness.fake.beforeCall = (method, chatId) => {
      if (method === 'setArchived' && chatId === IDS.bob) throw new TypeError('a bug');
    };
    await expect(service.organize({ chats: [IDS.alice, IDS.bob, IDS.family], archive: true })).rejects.toThrow('Unexpected failure (TypeError)');
    expect(harness.fake.organized.map((change) => change.chatId)).toEqual([IDS.alice]);
  });

  it('transcribe_media asks Telegram about the message it was given', async () => {
    const { harness, service } = await open({ env: { TELEGRAM_ALLOW: 'transcribe' } });
    harness.fake.own(IDS.alice, 100).media = VOICE;
    harness.fake.transcripts = [
      { text: '', pending: true },
      { text: 'done', pending: false },
    ];
    await service.transcribe({ chat: IDS.alice, messageId: 100 });
    expect(harness.fake.transcribed).toEqual([
      { chatId: IDS.alice, messageId: 100 },
      { chatId: IDS.alice, messageId: 100 },
    ]);
  });

  it('send_message: a failure of this server’s own code goes to stderr with its stack', async () => {
    const { harness, service } = await open({ env: { TELEGRAM_ALLOW: 'send' } });
    const prepared = await service.prepareSend({ chat: 'me', text: 'hi', silent: false, allowDuplicate: false });
    harness.fake.beforeCall = (method) => {
      if (method === 'sendText') throw new TypeError('a bug');
    };
    await expect(service.commitSend(prepared, 'user')).rejects.toThrow('Unexpected failure while sending: TypeError');
    expect(harness.logs.some((line) => line.includes('TypeError: a bug') && line.includes('fake-telegram'))).toBe(true);
  });
});

describe('a forward this server put into Saved Messages', () => {
  it('can be taken back with undo_send, though Telegram does not mark it outgoing', async () => {
    const { harness, service } = await open({ env: { TELEGRAM_ALLOW: 'forward' } });
    const prepared = await service.prepareForward({ fromChat: IDS.alice, messageIds: [100], toChat: 'me', allowDuplicate: false });
    const [copy] = await service.commitForward(prepared, 'user');
    expect(copy?.outgoing).toBe(false);
    await service.commitUndo(await service.prepareUndo({ chat: 'me', messageId: copy?.id ?? 0 }), 'user');
    expect(harness.fake.deleted).toEqual([{ chatId: IDS.me, ids: [copy?.id] }]);
  });

  it('can be cancelled while it waits, though Telegram does not mark it outgoing', async () => {
    const { harness, service } = await open({ env: { TELEGRAM_ALLOW: 'forward', TELEGRAM_SEND_DELAY: '5' } });
    const prepared = await service.prepareForward({ fromChat: IDS.alice, messageIds: [100], toChat: 'me', allowDuplicate: false });
    const [copy] = await service.commitForward(prepared, 'user');
    expect(copy).toMatchObject({ scheduled: true, outgoing: false });
    await service.commitCancel(await service.prepareCancel({ chat: 'me', scheduledId: copy?.id ?? 0 }), 'user');
    expect(harness.fake.count('deleteScheduled')).toBe(1);
  });

  it('elsewhere still has to be the account’s own', async () => {
    const { harness, service } = await open({ env: { TELEGRAM_ALLOW: 'forward', TELEGRAM_SEND_CHATS: '*' } });
    const prepared = await service.prepareForward({ fromChat: IDS.alice, messageIds: [100], toChat: IDS.bob, allowDuplicate: false });
    const [copy] = await service.commitForward(prepared, 'user');
    // Telegram answers later that the message is someone else's: the remembered id alone does not decide outside Saved Messages.
    if (copy) harness.fake.own(IDS.bob, copy.id).outgoing = false;
    await expect(service.prepareUndo({ chat: IDS.bob, messageId: copy?.id ?? 0 })).rejects.toThrow('was not sent by this account');
  });
});


describe('get_unread', () => {
  it('turns a refusal by Telegram into that chat’s result, and lets a bug through', async () => {
    const { harness, service } = await open();
    const input = { limitChats: 10, perChat: 5, includeMuted: true, includeArchived: false };
    harness.fake.failNext.set('history', 'forbidden');
    const result = await service.unread(input);
    expect(result.chats.filter((chat) => chat.error !== undefined)).toHaveLength(1);
    harness.fake.beforeCall = (method, chatId) => {
      if (method === 'history' && chatId === IDS.alice) throw new TypeError('a bug');
    };
    await expect(service.unread(input)).rejects.toThrow(TypeError);
  });
});

describe('cancelled calls', () => {
  it('stops a download, removes its file and records why', async () => {
    const { harness, service } = await open({ env: { TELEGRAM_ALLOW: 'download', TELEGRAM_MAX_DOWNLOAD_MB: '10' } });
    const controller = new AbortController();
    harness.fake.afterChunk = () => controller.abort();
    await expect(service.download({ chat: IDS.news, messageId: 5 }, controller.signal)).rejects.toThrow('cancelled');
    expect(readdirSync(harness.config.downloadDir).filter((name) => name.startsWith('telegram_'))).toEqual([]);
    expect(harness.audit().at(-1)).toMatchObject({ tool: 'download_media', event: 'failed', error: expect.stringContaining('cancelled') });
  });

  it('stops an export, removes its file and records why', async () => {
    const long = longChannel(350, 0);
    const { harness, service } = await open({ env: { TELEGRAM_ALLOW: 'export' }, extraChats: [long] });
    const controller = new AbortController();
    harness.fake.afterPage = () => controller.abort();
    await expect(service.exportChat({ chat: long.peer.id, maxMessages: 10_000 }, render, controller.signal)).rejects.toThrow('cancelled');
    expect(harness.fake.count('history')).toBe(1);
    expect(readdirSync(harness.config.downloadDir).filter((name) => name.startsWith('telegram_'))).toEqual([]);
    expect(harness.audit().at(-1)).toMatchObject({ tool: 'export_chat', event: 'failed', error: expect.stringContaining('cancelled') });
  });

  it('stops asking for a transcript', async () => {
    const { harness, service } = await open({ env: { TELEGRAM_ALLOW: 'transcribe' } });
    harness.fake.own(IDS.alice, 100).media = VOICE;
    harness.fake.transcripts = [{ text: '', pending: true }];
    const controller = new AbortController();
    harness.fake.beforeCall = (method) => {
      if (method === 'transcribe') controller.abort();
    };
    const result = await service.transcribe({ chat: IDS.alice, messageId: 100 }, controller.signal);
    expect(result.transcript.pending).toBe(true);
    expect(harness.fake.count('transcribe')).toBe(1);
    expect(harness.pauses).toEqual([]);
  });

  it('leaves no timer running after a wait that was cancelled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tgmcp-'));
    try {
      const config = loadConfig([], { TELEGRAM_MCP_HOME: join(dir, 'home'), TELEGRAM_DOWNLOAD_DIR: join(dir, 'downloads') });
      const fake = new FakeTelegram(seed());
      // The service's own pause: a real timer.
      const service = createService(config, fake, () => {});
      const controller = new AbortController();
      fake.beforeCall = (method) => {
        if (method === 'history') setImmediate(() => controller.abort());
      };
      const timers = () => process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length;
      const before = timers();
      const started = performance.now();
      const result = await service.waitForMessages({ chat: IDS.alice, afterId: 106, timeoutMs: 60_000, signal: controller.signal });
      expect(result).toMatchObject({ kind: 'chat', timedOut: true });
      // At once, not after the 3-second pause it was in.
      expect(performance.now() - started).toBeLessThan(1000);
      expect(timers()).toBe(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the upload folder', () => {
  it('is created private at startup when upload is on, so send_file needs no manual step', async () => {
    const { harness } = await open({ env: { TELEGRAM_ALLOW: 'upload' } });
    const folder = statSync(harness.config.uploadDir);
    expect(folder.isDirectory()).toBe(true);
    if (process.platform !== 'win32') expect(folder.mode & 0o777).toBe(0o700);
  });

  it('is not created when upload is off', async () => {
    const { harness } = await open();
    expect(() => statSync(harness.config.uploadDir)).toThrow();
  });
});
