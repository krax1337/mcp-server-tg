import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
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
    expect([config.policy.deny.size, config.policy.deny.any]).toEqual([0, false]);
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
    expect(loadConfig([], { XDG_CONFIG_HOME: '/xdg' }).profileDir).toBe(join('/xdg', 'mcp-server-tg', 'default'));
    expect(loadConfig([], {}).profileDir).toBe(join(homedir(), '.config', 'mcp-server-tg', 'default'));
    expect(loadConfig([], { TELEGRAM_MCP_HOME: '~/tg', XDG_CONFIG_HOME: '/xdg' }).profileDir).toBe(join(homedir(), 'tg', 'default'));
    // A relative XDG_CONFIG_HOME is invalid by its own specification.
    expect(loadConfig([], { XDG_CONFIG_HOME: 'relative/xdg' }).profileDir).toBe(join(homedir(), '.config', 'mcp-server-tg', 'default'));
  });

  it.skipIf(process.platform === 'win32')('expands ~ to a home folder whose name holds $& or $1 as it is', () => {
    const saved = process.env.HOME;
    process.env.HOME = '/home/a$&b$1';
    try {
      expect(loadConfig([], { TELEGRAM_DOWNLOAD_DIR: '~/dl' }).downloadDir).toBe('/home/a$&b$1/dl');
    } finally {
      process.env.HOME = saved;
    }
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
    expect(() => loadConfig([], { ...BASE, TELEGRAM_SESSION_STRING: 'x' })).toThrow('start this server without it: env -u TELEGRAM_SESSION_STRING mcp-server-tg');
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
  // Each case with the text its error has to carry, the variable's name where the error names one: an error about some
  // other setting would pass a bare toThrow(). The profile name is checked for --profile too, so its error names neither.
  const rejected: Record<string, [variable: string, env: NodeJS.ProcessEnv]> = {
    'a profile name that climbs out of the directory': ['Profile name "../x"', { TELEGRAM_PROFILE: '../x' }],
    'a profile name with a slash': ['Profile name "a/b"', { TELEGRAM_PROFILE: 'a/b' }],
    'a profile name starting with a dot': ['Profile name ".hidden"', { TELEGRAM_PROFILE: '.hidden' }],
    'TELEGRAM_API_ID without TELEGRAM_API_HASH': ['TELEGRAM_API_HASH', { TELEGRAM_API_ID: '12345' }],
    'TELEGRAM_API_HASH without TELEGRAM_API_ID': ['TELEGRAM_API_ID', { TELEGRAM_API_HASH: HASH }],
    'a malformed api hash': ['TELEGRAM_API_HASH', { TELEGRAM_API_ID: '12345', TELEGRAM_API_HASH: 'not-a-hash' }],
    'a non-numeric api id': ['TELEGRAM_API_ID', { TELEGRAM_API_ID: '12a45', TELEGRAM_API_HASH: HASH }],
    'a non-numeric per-minute limit': ['TELEGRAM_SEND_PER_MINUTE', { TELEGRAM_SEND_PER_MINUTE: 'five' }],
    'a fractional per-minute limit': ['TELEGRAM_SEND_PER_MINUTE', { TELEGRAM_SEND_PER_MINUTE: '2.5' }],
    'a zero per-minute limit': ['TELEGRAM_SEND_PER_MINUTE', { TELEGRAM_SEND_PER_MINUTE: '0' }],
    'a per-minute limit above 60': ['TELEGRAM_SEND_PER_MINUTE', { TELEGRAM_SEND_PER_MINUTE: '61' }],
    'a per-day limit above 5000': ['TELEGRAM_SEND_PER_DAY', { TELEGRAM_SEND_PER_DAY: '5001' }],
    'a negative download size': ['TELEGRAM_MAX_DOWNLOAD_MB', { TELEGRAM_MAX_DOWNLOAD_MB: '-1' }],
    'an unknown TELEGRAM_CONFIRM_SEND': ['TELEGRAM_CONFIRM_SEND', { TELEGRAM_CONFIRM_SEND: 'sometimes' }],
    'a non-boolean TELEGRAM_PUBLIC_LOOKUP': ['TELEGRAM_PUBLIC_LOOKUP', { TELEGRAM_PUBLIC_LOOKUP: 'maybe' }],
    'an unparseable TELEGRAM_PROXY': ['TELEGRAM_PROXY', { TELEGRAM_PROXY: 'not a url' }],
    'a bad entry in TELEGRAM_CHATS': ['TELEGRAM_CHATS', { TELEGRAM_CHATS: '123, +15555550100' }],
    '* in TELEGRAM_CHATS': ['TELEGRAM_CHATS', { TELEGRAM_CHATS: '*' }],
    '* in TELEGRAM_EXCLUDE_CHATS': ['TELEGRAM_EXCLUDE_CHATS', { TELEGRAM_EXCLUDE_CHATS: '*' }],
    'a relative TELEGRAM_MCP_HOME': ['TELEGRAM_MCP_HOME', { TELEGRAM_MCP_HOME: 'profiles' }],
    'a relative TELEGRAM_DOWNLOAD_DIR': ['TELEGRAM_DOWNLOAD_DIR', { TELEGRAM_DOWNLOAD_DIR: './downloads' }],
    'a log level that would print message content': ['TELEGRAM_LOG_LEVEL', { TELEGRAM_LOG_LEVEL: '4' }],
  };
  for (const [what, [variable, env]] of Object.entries(rejected)) {
    it(what, () => {
      expect(() => loadConfig([], { ...BASE, ...env })).toThrow(variable);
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
    expect(() => loadConfig(['--profile', '../../etc'], BASE)).toThrow('Profile name "../../etc" (from --profile) is not valid');
    expect(() => loadConfig([], { ...BASE, TELEGRAM_PROFILE: 'a b' })).toThrow('Profile name "a b" (from TELEGRAM_PROFILE) is not valid');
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

  it('refuses --qr and --phone outside login instead of ignoring them', () => {
    expect(() => loadConfig(['status', '--qr'], BASE)).toThrow(/options of login only/);
    expect(() => loadConfig(['--phone'], BASE)).toThrow(/options of login only/);
  });
});

describe('accepted settings', () => {
  it('takes what to look for from the argument of chats', () => {
    expect(loadConfig(['chats', ' Fam '], BASE)).toMatchObject({ command: 'chats', query: 'Fam' });
    expect(loadConfig(['chats'], BASE).query).toBeNull();
    // A chat id with its minus sign is the argument, not a cluster of options, wherever it stands.
    expect(loadConfig(['chats', '-1001234567890'], BASE)).toMatchObject({ command: 'chats', query: '-1001234567890' });
    expect(loadConfig(['--profile', 'work', 'chats', '-3001'], BASE)).toMatchObject({ command: 'chats', query: '-3001', profile: 'work' });
    expect(() => loadConfig(['chats', '-3001', 'x'], BASE)).toThrow(/Unexpected argument "x"/);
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

describe('the upload folder', () => {
  const UPLOAD = { ...BASE, TELEGRAM_ALLOW: 'upload', TELEGRAM_DOWNLOAD_DIR: '/srv/tgmcp-downloads' };

  it('defaults to outbox inside the download folder, and takes a folder of its own', () => {
    expect(loadConfig([], UPLOAD).uploadDir).toBe(join('/srv/tgmcp-downloads', 'outbox'));
    expect(loadConfig([], { ...UPLOAD, TELEGRAM_UPLOAD_DIR: '/srv/tgmcp-send' }).uploadDir).toBe('/srv/tgmcp-send');
  });

  it('refuses a folder that would reach the session or hold the downloads, naming both settings', () => {
    const refused: [string, string][] = [
      [HOME, 'TELEGRAM_MCP_HOME'],
      [join(HOME, 'default'), 'TELEGRAM_MCP_HOME'],
      ['/srv', 'TELEGRAM_MCP_HOME'],
      ['/srv/tgmcp-downloads', 'TELEGRAM_DOWNLOAD_DIR'],
    ];
    for (const [folder, other] of refused) {
      expect(() => loadConfig([], { ...UPLOAD, TELEGRAM_UPLOAD_DIR: folder }), folder).toThrow(other);
      expect(() => loadConfig([], { ...UPLOAD, TELEGRAM_UPLOAD_DIR: folder }), folder).toThrow('TELEGRAM_UPLOAD_DIR');
    }
    // ~ holds both the default profile home and the default download folder.
    expect(() => loadConfig([], { TELEGRAM_ALLOW: 'upload', TELEGRAM_UPLOAD_DIR: '~' })).toThrow('TELEGRAM_UPLOAD_DIR');
  });

  it('holds only a folder send_file can send from to that rule', () => {
    expect(loadConfig([], { ...BASE, TELEGRAM_UPLOAD_DIR: HOME }).uploadDir).toBe(HOME);
  });

  it('takes an upload limit from 1 to 200 MB', () => {
    expect(loadConfig([], UPLOAD).maxUploadBytes).toBe(20 * 1024 * 1024);
    expect(loadConfig([], { ...UPLOAD, TELEGRAM_MAX_UPLOAD_MB: '200' }).maxUploadBytes).toBe(200 * 1024 * 1024);
    expect(() => loadConfig([], { ...UPLOAD, TELEGRAM_MAX_UPLOAD_MB: '201' })).toThrow('TELEGRAM_MAX_UPLOAD_MB: expected a whole number from 1 to 200');
    expect(() => loadConfig([], { ...UPLOAD, TELEGRAM_MAX_UPLOAD_MB: '0' })).toThrow('TELEGRAM_MAX_UPLOAD_MB');
  });
});

describe('the upload folder on a case-insensitive file system', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tgmcp-case-')));
  writeFileSync(join(root, 'Probe'), '');
  const caseInsensitive = existsSync(join(root, 'probe'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it.skipIf(!caseInsensitive)('sees through another spelling of the download folder or the profile home', () => {
    mkdirSync(join(root, 'Downloads', 'mcp-server-tg'), { recursive: true });
    mkdirSync(join(root, 'Config'), { recursive: true });
    const env = { TELEGRAM_ALLOW: 'upload', TELEGRAM_MCP_HOME: join(root, 'Config'), TELEGRAM_DOWNLOAD_DIR: join(root, 'Downloads', 'mcp-server-tg') };
    expect(() => loadConfig([], { ...env, TELEGRAM_UPLOAD_DIR: join(root, 'downloads') })).toThrow('TELEGRAM_DOWNLOAD_DIR');
    expect(() => loadConfig([], { ...env, TELEGRAM_UPLOAD_DIR: join(root, 'DOWNLOADS', 'MCP-SERVER-TG') })).toThrow('TELEGRAM_DOWNLOAD_DIR');
    expect(() => loadConfig([], { ...env, TELEGRAM_UPLOAD_DIR: join(root, 'config', 'outbox') })).toThrow('TELEGRAM_MCP_HOME');
    // The outbox inside the download folder, however it is spelt, stays allowed.
    expect(loadConfig([], { ...env, TELEGRAM_UPLOAD_DIR: join(root, 'downloads', 'mcp-server-tg', 'outbox') }).uploadDir).toBe(join(root, 'downloads', 'mcp-server-tg', 'outbox'));
  });

  it('sees through a decomposed spelling of an accented folder name', () => {
    const composed = join(root, 'Caf\u00e9');
    mkdirSync(composed, { recursive: true });
    const env = { TELEGRAM_ALLOW: 'upload', TELEGRAM_MCP_HOME: join(root, 'home'), TELEGRAM_DOWNLOAD_DIR: join(composed, 'downloads') };
    expect(() => loadConfig([], { ...env, TELEGRAM_UPLOAD_DIR: join(root, 'Cafe\u0301') })).toThrow('TELEGRAM_DOWNLOAD_DIR');
  });
});
