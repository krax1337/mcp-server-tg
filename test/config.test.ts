import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const HOME = '/srv/tgmcp-home';
const BASE = { TELEGRAM_MCP_HOME: HOME };
const HASH = '0123456789abcdef0123456789ABCDEF';

describe('loadConfig defaults', () => {
  it('serves read-only, sends only to Saved Messages, asks for confirmation and keeps an audit log in the profile', () => {
    const config = loadConfig([], BASE);
    expect(config.command).toBe('serve');
    expect(config.capabilities.size).toBe(0);
    expect(config.policy.allow).toBeNull();
    expect(config.policy.publicLookup).toBe(false);
    expect(config.policy.send.self).toBe(true);
    expect(config.policy.send.any).toBe(false);
    expect(config.policy.send.size).toBe(1);
    expect(config.policy.deny.isEmpty).toBe(true);
    expect(config.confirmSend).toBe('auto');
    expect(config.profile).toBe('default');
    expect(config.profileDir).toBe(join(HOME, 'default'));
    expect(config.auditFile).toBe(join(HOME, 'default', 'audit.log'));
    expect(config.sessionFile).toBe(join(HOME, 'default', 'session.db'));
    expect(config.profileFile).toBe(join(HOME, 'default', 'profile.json'));
    expect(config.apiId).toBeNull();
    expect(config.apiHash).toBeNull();
    expect(config.loginMethod).toBeNull();
  });

  it('places profiles under XDG_CONFIG_HOME when TELEGRAM_MCP_HOME is unset, and under ~/.config otherwise', () => {
    expect(loadConfig([], { XDG_CONFIG_HOME: '/xdg' }).profileDir).toBe(join('/xdg', 'mcp-server-telegram', 'default'));
    expect(loadConfig([], {}).profileDir).toBe(join(homedir(), '.config', 'mcp-server-telegram', 'default'));
    expect(loadConfig([], { TELEGRAM_MCP_HOME: '~/tg', XDG_CONFIG_HOME: '/xdg' }).profileDir).toBe(join(homedir(), 'tg', 'default'));
    // A relative XDG_CONFIG_HOME is invalid by its own specification.
    expect(loadConfig([], { XDG_CONFIG_HOME: 'relative/xdg' }).profileDir).toBe(join(homedir(), '.config', 'mcp-server-telegram', 'default'));
  });

  it('turns the audit log off only when asked', () => {
    expect(loadConfig([], { ...BASE, TELEGRAM_AUDIT_LOG: 'off' }).auditFile).toBeNull();
    expect(loadConfig([], { ...BASE, TELEGRAM_AUDIT_LOG: 'yes' }).auditFile).toBe(join(HOME, 'default', 'audit.log'));
  });
});

describe('TELEGRAM_ALLOW', () => {
  it('enables the listed capabilities, in any case and with any separator', () => {
    const config = loadConfig([], { ...BASE, TELEGRAM_ALLOW: 'Draft, send\nmark_read' });
    expect([...config.capabilities].sort()).toEqual(['draft', 'mark_read', 'send']);
    expect(loadConfig([], { ...BASE, TELEGRAM_ALLOW: 'none' }).capabilities.size).toBe(0);
  });

  it('refuses "none" next to a capability instead of picking one of the two', () => {
    expect(() => loadConfig([], { ...BASE, TELEGRAM_ALLOW: 'none,send' })).toThrow('"none" cannot be combined');
  });

  it('refuses an unknown capability', () => {
    expect(() => loadConfig([], { ...BASE, TELEGRAM_ALLOW: 'send,delete' })).toThrow(/unknown capability "delete"/);
    expect(() => loadConfig([], { ...BASE, TELEGRAM_ALLOW: 'all' })).toThrow(/TELEGRAM_ALLOW/);
  });
});

describe('TELEGRAM_* variables that are not settings', () => {
  it.each([
    // One or two letters off.
    ['TELEGRAM_EXCLUDE_CHAT', 'TELEGRAM_EXCLUDE_CHATS'],
    ['TELEGRAM_ALLOWED', 'TELEGRAM_ALLOW'],
    ['TELEGRAM_SEND_CHAT', 'TELEGRAM_SEND_CHATS'],
    ['TELEGRAM_CHAT', 'TELEGRAM_CHATS'],
    // Further off, but starting like a setting.
    ['TELEGRAM_EXCLUDE', 'TELEGRAM_EXCLUDE_CHATS'],
    ['TELEGRAM_EXCLUDE_CHAT_IDS', 'TELEGRAM_EXCLUDE_CHATS'],
    ['TELEGRAM_CONFIRM', 'TELEGRAM_CONFIRM_SEND'],
    ['TELEGRAM_PROXY_URL', 'TELEGRAM_PROXY'],
    ['TELEGRAM_PROFILE_NAME', 'TELEGRAM_PROFILE'],
    // The right name in the wrong case.
    ['telegram_chats', 'TELEGRAM_CHATS'],
  ])('%s stops startup and points at %s', (name, intended) => {
    expect(() => loadConfig([], { ...BASE, [name]: 'x' })).toThrow(`${name} is not a setting of this server (the closest is ${intended};`);
  });

  // Names a person could guess for a restriction. Ignoring one would leave the whole account readable.
  it.each([
    'TELEGRAM_ALLOWED_CHATS',
    'TELEGRAM_ALLOW_CHATS',
    'TELEGRAM_SEND_TO',
    'TELEGRAM_BLOCKED_CHATS',
    'TELEGRAM_HIDE_CHATS',
    'TELEGRAM_WHITELIST',
    'TELEGRAM_DENYLIST',
    'TELEGRAM_ONLY_CHATS',
    'TELEGRAM_CHAT_ID',
    'TELEGRAM_REQUIRE_CONFIRM',
    'TELEGRAM_SESSION_STRING',
    'TELEGRAM_API_KEY',
  ])('%s stops startup, however far it is from any setting', (name) => {
    expect(() => loadConfig([], { ...BASE, [name]: '42' })).toThrow(`${name} is not a setting of this server`);
  });

  it('says how to start the server when another program needs the variable', () => {
    expect(() => loadConfig([], { ...BASE, TELEGRAM_SESSION_STRING: 'x' })).toThrow('start this server without it: env -u TELEGRAM_SESSION_STRING mcp-server-telegram');
  });

  it.each(['TELEGRAM_BOT_TOKEN', 'TELEGRAM_BOT_NAME', 'TELEGRAM_WEBHOOK_URL', 'TELEGRAM_TOKEN'])('leaves %s, which a bot of some other program uses, alone', (name) => {
    expect(loadConfig([], { ...BASE, [name]: 'x' }).command).toBe('serve');
  });

  it.each(['TELEGRAM_CHATS', 'TELEGRAM_EXCLUDE_CHATS', 'TELEGRAM_FOLDER', 'TELEGRAM_SEND_CHATS', 'TELEGRAM_PROFILE', 'TELEGRAM_PROXY'])(
    'refuses %s set to nothing, which is what a broken substitution leaves behind',
    (name) => {
      expect(() => loadConfig([], { ...BASE, [name]: '  ' })).toThrow(`${name} is set but empty`);
    },
  );

  it.each(['TELEGRAM_EXCLUDE_CHATS', 'TELEGRAM_CHATS', 'TELEGRAM_SEND_CHATS'])('refuses %s holding separators and no chat', (name) => {
    // "$A,$B" with both unset.
    expect(() => loadConfig([], { ...BASE, [name]: ' , ,' })).toThrow(`${name} holds no chat`);
  });

  it('answers --help and --version whatever the environment holds, since the refusal of a setting points there', () => {
    expect(loadConfig(['--help'], { ...BASE, TELEGRAM_EXCLUDE: '1' }).help).toBe(true);
    expect(loadConfig(['--version'], { TELEGRAM_TIMEOUT: 'soon' }).version).toBe(true);
  });
});

describe('rejected configuration', () => {
  const rejected: Record<string, NodeJS.ProcessEnv> = {
    'a profile name that climbs out of the directory': { TELEGRAM_PROFILE: '../x' },
    'a profile name with a slash': { TELEGRAM_PROFILE: 'a/b' },
    'a profile name starting with a dot': { TELEGRAM_PROFILE: '.hidden' },
    'TELEGRAM_API_ID without TELEGRAM_API_HASH': { TELEGRAM_API_ID: '12345' },
    'TELEGRAM_API_HASH without TELEGRAM_API_ID': { TELEGRAM_API_HASH: HASH },
    'a malformed api hash': { TELEGRAM_API_ID: '12345', TELEGRAM_API_HASH: 'not-a-hash' },
    'a non-numeric api id': { TELEGRAM_API_ID: '12a45', TELEGRAM_API_HASH: HASH },
    'a non-numeric per-minute limit': { TELEGRAM_SEND_PER_MINUTE: 'five' },
    'a fractional per-minute limit': { TELEGRAM_SEND_PER_MINUTE: '2.5' },
    'a zero per-minute limit': { TELEGRAM_SEND_PER_MINUTE: '0' },
    'a per-minute limit above 60': { TELEGRAM_SEND_PER_MINUTE: '61' },
    'a per-day limit above 5000': { TELEGRAM_SEND_PER_DAY: '5001' },
    'a negative download size': { TELEGRAM_MAX_DOWNLOAD_MB: '-1' },
    'an unknown TELEGRAM_CONFIRM_SEND': { TELEGRAM_CONFIRM_SEND: 'sometimes' },
    'a non-boolean TELEGRAM_PUBLIC_LOOKUP': { TELEGRAM_PUBLIC_LOOKUP: 'maybe' },
    'an unparseable TELEGRAM_PROXY': { TELEGRAM_PROXY: 'not a url' },
    'a bad entry in TELEGRAM_CHATS': { TELEGRAM_CHATS: '123, +77011234567' },
    '* in TELEGRAM_CHATS': { TELEGRAM_CHATS: '*' },
    '* in TELEGRAM_EXCLUDE_CHATS': { TELEGRAM_EXCLUDE_CHATS: '*' },
    'a relative TELEGRAM_MCP_HOME': { TELEGRAM_MCP_HOME: 'profiles' },
    'a relative TELEGRAM_DOWNLOAD_DIR': { TELEGRAM_DOWNLOAD_DIR: './downloads' },
    'a log level that would print message content': { TELEGRAM_LOG_LEVEL: '4' },
  };
  for (const [what, env] of Object.entries(rejected)) {
    it(what, () => {
      expect(() => loadConfig([], { ...BASE, ...env })).toThrow();
    });
  }

  it('names the variable in the error for limits and chat lists', () => {
    expect(() => loadConfig([], { ...BASE, TELEGRAM_SEND_PER_DAY: 'lots' })).toThrow(/TELEGRAM_SEND_PER_DAY/);
    expect(() => loadConfig([], { ...BASE, TELEGRAM_CHATS: '42,my.chat' })).toThrow(/^TELEGRAM_CHATS: /);
    expect(() => loadConfig([], { ...BASE, TELEGRAM_EXCLUDE_CHATS: '*' })).toThrow(/TELEGRAM_EXCLUDE_CHATS/);
  });

  it('takes ids only in the deny list, because a username can be changed by its owner', () => {
    expect(() => loadConfig([], { ...BASE, TELEGRAM_EXCLUDE_CHATS: '42, @bob' })).toThrow(/TELEGRAM_EXCLUDE_CHATS: "@bob" is a username, and this list takes numeric ids only/);
    expect(() => loadConfig([], { ...BASE, TELEGRAM_EXCLUDE_CHATS: 'https://t.me/bob' })).toThrow(/numeric ids only/);
    // A private-chat link carries the id itself.
    expect([...loadConfig([], { ...BASE, TELEGRAM_EXCLUDE_CHATS: 't.me/c/1234567890' }).policy.deny.ids]).toEqual([-1001234567890]);
  });

  it('refuses a --profile that could leave the profiles directory', () => {
    expect(() => loadConfig(['--profile', '../../etc'], BASE)).toThrow(/Profile name/);
  });

  it('refuses an unknown command, a second positional and an unknown option', () => {
    expect(() => loadConfig(['delete'], BASE)).toThrow(/Unknown command "delete"/);
    expect(() => loadConfig(['login', 'now'], BASE)).toThrow(/Unexpected argument "now"/);
    expect(() => loadConfig(['chats', 'fam', 'ily'], BASE)).toThrow(/Unexpected argument "ily"/);
    expect(() => loadConfig(['--allow-all'], BASE)).toThrow();
  });

  it('refuses --qr together with --phone', () => {
    expect(() => loadConfig(['login', '--qr', '--phone'], BASE)).toThrow(/either --qr or --phone/);
  });
});

describe('accepted settings', () => {
  it('takes what to look for from the argument of chats', () => {
    expect(loadConfig(['chats', ' Fam '], BASE)).toMatchObject({ command: 'chats', query: 'Fam' });
    expect(loadConfig(['chats'], BASE).query).toBeNull();
    expect(loadConfig(['status'], BASE).query).toBeNull();
  });

  it('lets --profile beat TELEGRAM_PROFILE', () => {
    const config = loadConfig(['--profile', 'work'], { ...BASE, TELEGRAM_PROFILE: 'home' });
    expect(config.profile).toBe('work');
    expect(config.profileDir).toBe(join(HOME, 'work'));
    expect(loadConfig([], { ...BASE, TELEGRAM_PROFILE: 'home' }).profileDir).toBe(join(HOME, 'home'));
  });

  it('login --phone and login --qr set the login method', () => {
    const phone = loadConfig(['login', '--phone'], BASE);
    expect(phone.command).toBe('login');
    expect(phone.loginMethod).toBe('phone');
    expect(loadConfig(['login', '--qr'], BASE).loginMethod).toBe('qr');
  });

  it('reads api credentials, lowercasing the hash', () => {
    const config = loadConfig([], { ...BASE, TELEGRAM_API_ID: ' 12345 ', TELEGRAM_API_HASH: HASH });
    expect(config.apiId).toBe(12345);
    expect(config.apiHash).toBe(HASH.toLowerCase());
  });

  it('reads chat lists, public lookup, confirm mode and limits', () => {
    const config = loadConfig([], {
      ...BASE,
      TELEGRAM_CHATS: '42, @alice',
      TELEGRAM_EXCLUDE_CHATS: '-1001234567890 me',
      TELEGRAM_SEND_CHATS: '*',
      TELEGRAM_FOLDER: ' Work ',
      TELEGRAM_PUBLIC_LOOKUP: 'TRUE',
      TELEGRAM_CONFIRM_SEND: 'Always',
      TELEGRAM_SEND_PER_MINUTE: '60',
      TELEGRAM_SEND_PER_DAY: '1',
    });
    expect([...(config.policy.allow?.ids ?? [])]).toEqual([42]);
    expect([...(config.policy.allow?.usernames ?? [])]).toEqual(['alice']);
    expect([...config.policy.deny.ids]).toEqual([-1001234567890]);
    expect(config.policy.deny.self).toBe(true);
    expect(config.policy.send.any).toBe(true);
    expect(config.policy.folder).toBe('Work');
    expect(config.policy.publicLookup).toBe(true);
    expect(config.confirmSend).toBe('always');
    expect(config.sendPerMinute).toBe(60);
    expect(config.sendPerDay).toBe(1);
  });
});
