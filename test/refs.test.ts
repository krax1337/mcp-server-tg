import { describe, expect, it } from 'vitest';
import { UserInputError } from '../src/errors.js';
import { parseChatRef, parseListEntry } from '../src/telegram/refs.js';

describe('parseChatRef accepts', () => {
  it('the edges of the user, basic group and channel id ranges', () => {
    expect(parseChatRef('1099511627775').ref).toEqual({ kind: 'id', id: 1099511627775 });
    expect(parseChatRef('-999999999999').ref).toEqual({ kind: 'id', id: -999999999999 });
    expect(parseChatRef('-1000000000001').ref).toEqual({ kind: 'id', id: -1000000000001 });
  });

  it('numbers and numeric strings for users, basic groups and -100 channels', () => {
    expect(parseChatRef(123456789)).toEqual({ ref: { kind: 'id', id: 123456789 } });
    expect(parseChatRef('123456789')).toEqual({ ref: { kind: 'id', id: 123456789 } });
    expect(parseChatRef('-4012345678')).toEqual({ ref: { kind: 'id', id: -4012345678 } });
    expect(parseChatRef(' -1001234567890 ')).toEqual({ ref: { kind: 'id', id: -1001234567890 } });
    expect(parseChatRef(-1001234567890)).toEqual({ ref: { kind: 'id', id: -1001234567890 } });
  });

  it('me, self and saved in any case as Saved Messages', () => {
    for (const word of ['me', 'ME', 'Self', 'saved', 'SAVED']) {
      expect(parseChatRef(word)).toEqual({ ref: { kind: 'self' } });
    }
  });

  it('@Name and bare name as a lowercased username', () => {
    expect(parseChatRef('@Durov')).toEqual({ ref: { kind: 'username', username: 'durov' } });
    expect(parseChatRef('Telegram_News')).toEqual({ ref: { kind: 'username', username: 'telegram_news' } });
  });

  it('t.me links to a chat, a message and a message in a topic', () => {
    expect(parseChatRef('https://t.me/durov')).toEqual({ ref: { kind: 'username', username: 'durov' } });
    expect(parseChatRef('t.me/durov/123')).toMatchObject({ ref: { kind: 'username', username: 'durov' }, messageId: 123 });
    expect(parseChatRef('https://t.me/durov/45/678')).toMatchObject({
      ref: { kind: 'username', username: 'durov' },
      topicId: 45,
      messageId: 678,
    });
  });

  it('t.me/c private message links as the marked -100 channel id', () => {
    expect(parseChatRef('https://t.me/c/1234567890/55')).toMatchObject({ ref: { kind: 'id', id: -1001234567890 }, messageId: 55 });
    expect(parseChatRef('t.me/c/123/45/678')).toMatchObject({ ref: { kind: 'id', id: -1000000000123 }, topicId: 45, messageId: 678 });
  });

  it('the t.me/s web preview, name.t.me subdomains and the telegram.me host', () => {
    expect(parseChatRef('https://t.me/s/durov').ref).toEqual({ kind: 'username', username: 'durov' });
    expect(parseChatRef('https://durov.t.me').ref).toEqual({ kind: 'username', username: 'durov' });
    expect(parseChatRef('https://telegram.me/durov/7')).toMatchObject({ ref: { kind: 'username', username: 'durov' }, messageId: 7 });
  });

  it('a bare name.t.me without scheme or path', () => {
    expect(parseChatRef('durov.t.me').ref).toEqual({ kind: 'username', username: 'durov' });
  });

  it('tg://resolve and tg://privatepost deep links', () => {
    expect(parseChatRef('tg://resolve?domain=Durov&post=5')).toMatchObject({ ref: { kind: 'username', username: 'durov' }, messageId: 5 });
    expect(parseChatRef('tg://privatepost?channel=123&post=5')).toMatchObject({ ref: { kind: 'id', id: -1000000000123 }, messageId: 5 });
  });

  it('prototype-chain words as ordinary usernames, not as Saved Messages or a reserved path', () => {
    expect(parseChatRef('constructor')).toEqual({ ref: { kind: 'username', username: 'constructor' } });
    expect(parseChatRef('toString')).toEqual({ ref: { kind: 'username', username: 'tostring' } });
    expect(parseChatRef('https://t.me/constructor').ref).toEqual({ kind: 'username', username: 'constructor' });
    expect(parseChatRef('hasOwnProperty').ref).toEqual({ kind: 'username', username: 'hasownproperty' });
  });
});

describe('parseChatRef refuses', () => {
  const refused: Record<string, string | number> = {
    'a phone number': '+7 701 123 45 67',
    'a phone number without spaces': '+77011234567',
    'an invite link with +': 'https://t.me/+AbCdEf123',
    'a bare invite link with +': 't.me/+abc',
    'a joinchat invite link': 't.me/joinchat/abc',
    'a folder invite link': 'https://t.me/addlist/x',
    'a reserved t.me path (stickers)': 't.me/addstickers/x',
    'a reserved t.me path (share)': 'https://t.me/share',
    'a non-Telegram host': 'https://example.com/durov',
    'a look-alike host': 'https://t.me.evil.com/durov',
    'a tg:// link that is not a chat': 'tg://join?invite=abc',
    'an empty string': '   ',
    'id 0': 0,
    'the string 0': '0',
    'an id beyond the safe integer range': '9007199254740993',
    'a user id above the largest user id': '1099511627776',
    'the boundary between groups and channels': '-1000000000000',
    'a t.me/c link with a leading zero': 't.me/c/0123/5',
    'negative zero': '-0',
    'a 301-character string': 'a'.repeat(301),
    'a title with spaces': 'My Family Chat',
    'a too-short username': '@ab',
  };
  for (const [what, input] of Object.entries(refused)) {
    it(what, () => {
      expect(() => parseChatRef(input)).toThrow(UserInputError);
    });
  }

  it('says why for invite links and phone numbers', () => {
    expect(() => parseChatRef('t.me/+abc')).toThrow(/Invite links are not accepted/);
    expect(() => parseChatRef('+7 701 123 45 67')).toThrow(/Phone numbers are not accepted/);
  });

  it('never echoes non-printable characters of the input in the error message', () => {
    let message = '';
    try {
      parseChatRef('bad\u{1B}[2J\u{7}name\u{202E}\u{E0041}');
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('bad?[2J?name');
    expect(message).not.toMatch(/[^\x20-\x7E…]/);
  });

  it('keeps the error message short for a very long input', () => {
    let message = '';
    try {
      parseChatRef(`x${'y '.repeat(140)}`);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message.length).toBeGreaterThan(0);
    expect(message.length).toBeLessThan(300);
    expect(message).not.toContain('y '.repeat(40));
  });
});

describe('parseListEntry', () => {
  it('returns the chat for a chat entry', () => {
    expect(parseListEntry('@durov')).toEqual({ kind: 'username', username: 'durov' });
    expect(parseListEntry('t.me/c/123')).toEqual({ kind: 'id', id: -1000000000123 });
  });

  it('refuses an entry that points at a message', () => {
    expect(() => parseListEntry('t.me/durov/5')).toThrow(/points at a message/);
    expect(() => parseListEntry('https://t.me/c/123/55')).toThrow(UserInputError);
  });
});
