import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { parseArgs } from 'node:util';
import { COMMAND } from './errors.js';
import { ChatList, type PolicyOptions } from './safety/policy.js';
import { uploadFolderProblem } from './safety/uploads.js';

/** Things the server may change. None is on by default: the server starts read-only. */
export const CAPABILITIES = ['draft', 'send', 'mark_read', 'download', 'export', 'organize', 'transcribe', 'upload', 'react', 'forward'] as const;
export type Capability = (typeof CAPABILITIES)[number];

export const CONFIRM_MODES = ['auto', 'always', 'never'] as const;
export type ConfirmMode = (typeof CONFIRM_MODES)[number];

export const COMMANDS = ['serve', 'login', 'logout', 'status', 'chats'] as const;
export type Command = (typeof COMMANDS)[number];

export interface Config {
  command: Command;
  help: boolean;
  version: boolean;
  /** `login`: sign in by QR code or by phone number; `null` asks. */
  loginMethod: 'qr' | 'phone' | null;
  /** `chats`: part of a title or username to look for; `null` lists every chat. */
  query: string | null;
  profile: string;
  /** Directory with this profile's session, API credentials and audit log (`0700`). */
  profileDir: string;
  sessionFile: string;
  /** API credentials and the account recorded at login (`0600`). */
  profileFile: string;
  /** From the environment; `login` stores them in the profile so the MCP config needs none. */
  apiId: number | null;
  apiHash: string | null;
  proxy: string | null;
  capabilities: ReadonlySet<Capability>;
  policy: PolicyOptions;
  confirmSend: ConfirmMode;
  sendPerMinute: number;
  sendPerDay: number;
  /** Minutes every message without its own send time is scheduled ahead: the user's window to cancel it. 0 sends at once. */
  sendDelayMinutes: number;
  /** `null` when the audit log is switched off. */
  auditFile: string | null;
  downloadDir: string;
  maxDownloadBytes: number;
  /** The only folder send_file takes files from. */
  uploadDir: string;
  maxUploadBytes: number;
  /** mtcute log level, 0 (off) to 3 (info). */
  logLevel: number;
  callTimeoutMs: number;
}

export const USAGE = `mcp-server-tg — MCP server for a personal Telegram account

Usage: mcp-server-tg [command] [--profile NAME]

  (no command)          serve MCP on stdio: this is what the MCP client runs
  login [--qr|--phone]  sign in from your own terminal
  status                print the access rules, then try every way the tools read
  chats [TEXT]          print the ids of your chats, for the lists below. TEXT narrows it:
                        part of a title, a username or an id
  logout                end the Telegram session and delete it locally
  --help, -h            print this text
  --version, -v         print the version

The server starts read-only and only sees conversations the account already has.

Access (environment):
  TELEGRAM_ALLOW            What may be changed, comma separated: draft, send, mark_read, download,
                            export, organize, transcribe, upload, react, forward
                            (default: none, the server only reads)
  TELEGRAM_CHATS            Only these chats are visible: ids, @usernames, t.me links, me
                            (default: every existing chat)
  TELEGRAM_FOLDER           Only the chats added by hand to this Telegram folder are visible.
                            With TELEGRAM_CHATS, both sets are
  TELEGRAM_EXCLUDE_CHATS    Chats that are always hidden: ids, me
  TELEGRAM_SEND_CHATS       Where messages, files, forwards and reactions may go: ids, @usernames,
                            me, or * for every readable chat (default: me)
  TELEGRAM_CONFIRM_SEND     auto (ask the user when the client can), always or never
                            (default: auto)
  TELEGRAM_PUBLIC_LOOKUP    true = also read public chats by @username the account has no chat with
  TELEGRAM_SEND_PER_MINUTE  Send limit per minute, 1-60 (default: 5)
  TELEGRAM_SEND_PER_DAY     Send limit per 24 hours, 1-5000 (default: 100)
  TELEGRAM_SEND_DELAY       Minutes a send waits in Telegram's Scheduled Messages, where you can
                            still cancel it, 0-1440 (default: 0, at once)

Setup (environment):
  TELEGRAM_API_ID,          From https://my.telegram.org. Not needed once \`login\` has stored them
  TELEGRAM_API_HASH
  TELEGRAM_PROFILE          Profile name, one per Telegram account (default: default)
  TELEGRAM_MCP_HOME         Where profiles live: an absolute path or ~/...
                            (default: $XDG_CONFIG_HOME/mcp-server-tg or ~/.config/mcp-server-tg)
  TELEGRAM_PROXY            socks5://, socks4://, http(s):// or an MTProxy link
  TELEGRAM_DOWNLOAD_DIR     Where download_media and export_chat save: an absolute path or ~/...
                            (default: ~/Downloads/mcp-server-tg)
  TELEGRAM_MAX_DOWNLOAD_MB  Largest file download_media accepts and export_chat writes, 1-2000
                            (default: 20)
  TELEGRAM_UPLOAD_DIR       The only folder send_file sends from: an absolute path or ~/...
                            (default: outbox inside the download folder)
  TELEGRAM_MAX_UPLOAD_MB    Largest file send_file sends, 1-200 (default: 20)
  TELEGRAM_AUDIT_LOG        off = do not record changes in <profile>/audit.log
  TELEGRAM_TIMEOUT          Seconds one Telegram request may take, 5-300 (default: 45)
  TELEGRAM_LOG_LEVEL        Client library log level on stderr, 0-3 (default: 2)
  TZ                        Time zone of the dates in results, e.g. Asia/Almaty (default: system)

Any other TELEGRAM_* variable stops the server, so that a misspelt name cannot drop a restriction.
Only TELEGRAM_BOT_*, TELEGRAM_WEBHOOK_* and TELEGRAM_TOKEN are left alone: other programs use them.
`;

/** Every variable this server reads. */
const KNOWN_VARIABLES: readonly string[] = [
  'TELEGRAM_ALLOW',
  'TELEGRAM_CHATS',
  'TELEGRAM_FOLDER',
  'TELEGRAM_EXCLUDE_CHATS',
  'TELEGRAM_SEND_CHATS',
  'TELEGRAM_CONFIRM_SEND',
  'TELEGRAM_PUBLIC_LOOKUP',
  'TELEGRAM_SEND_PER_MINUTE',
  'TELEGRAM_SEND_PER_DAY',
  'TELEGRAM_SEND_DELAY',
  'TELEGRAM_PROFILE',
  'TELEGRAM_MCP_HOME',
  'TELEGRAM_PROXY',
  'TELEGRAM_API_ID',
  'TELEGRAM_API_HASH',
  'TELEGRAM_DOWNLOAD_DIR',
  'TELEGRAM_MAX_DOWNLOAD_MB',
  'TELEGRAM_UPLOAD_DIR',
  'TELEGRAM_MAX_UPLOAD_MB',
  'TELEGRAM_AUDIT_LOG',
  'TELEGRAM_TIMEOUT',
  'TELEGRAM_LOG_LEVEL',
];

/**
 * Names other programs use for Telegram's Bot API. This server has nothing to do with bots, so
 * none of them can be a misspelt setting of it: they are the only unknown `TELEGRAM_*`
 * variables that are let through.
 */
const FOREIGN_VARIABLES = /^TELEGRAM_(?:BOT_\w+|WEBHOOK_\w+|TOKEN)$/;

/** `TELEGRAM_EXCLUDE_CHATS` -> `EXCLUDE`. */
const firstWord = (name: string): string => name.split('_')[1] ?? '';

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const substitution = (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1);
      current[j] = Math.min((previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1, substitution);
    }
    previous = current;
  }
  return previous[b.length] ?? 0;
}

/**
 * Every `TELEGRAM_*` variable has to be a setting of this server. `TELEGRAM_EXCLUDE_CHAT=...`
 * (missing S) or `TELEGRAM_ALLOWED_CHATS=...` (a guessed name) would otherwise be ignored, and
 * the chats they were meant to hide would stay visible. A setting that is present but blank is
 * refused too: that is what a broken substitution looks like, and an empty allow list would
 * mean "everything".
 */
function rejectUnknown(env: NodeJS.ProcessEnv): void {
  for (const [name, value] of Object.entries(env)) {
    const upper = name.toUpperCase();
    if (!upper.startsWith('TELEGRAM_') || FOREIGN_VARIABLES.test(upper)) continue;
    if (KNOWN_VARIABLES.includes(name)) {
      if (value !== undefined && value.trim() === '') throw new Error(`${name} is set but empty. Remove it or give it a value.`);
      continue;
    }
    const word = firstWord(upper);
    const byDistance = KNOWN_VARIABLES.map((candidate) => ({ candidate, distance: editDistance(upper, candidate) })).sort((a, b) => a.distance - b.distance);
    // The setting that starts the same way is the one that was meant, when there is one; failing that, one a letter or two away.
    const meant = byDistance.find(({ candidate }) => firstWord(candidate) === word) ?? byDistance.find(({ distance }) => distance <= 2);
    throw new Error(
      `${name} is not a setting of this server (${meant ? `the closest is ${meant.candidate}; ` : ''}--help lists them all). ` +
        'Refusing to start, so that a misspelt or guessed name cannot silently drop a restriction. ' +
        `If another program needs this variable, start this server without it: env -u ${name} ${COMMAND}`,
    );
  }
}

/** A directory setting. Relative paths are refused: they would depend on where the MCP client happens to start the server. */
function directory(env: NodeJS.ProcessEnv, name: string, fallback: string): string {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const path = raw.replace(/^~(?=$|\/)/, () => homedir());
  if (!isAbsolute(path)) throw new Error(`${name}: expected an absolute path, or one that starts with ~/.`);
  return path;
}

function flag(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (/^(1|true|yes|on)$/i.test(raw)) return true;
  if (/^(0|false|no|off)$/i.test(raw)) return false;
  throw new Error(`${name}: expected true or false, got "${raw}".`);
}

function integer(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = /^\d{1,9}$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name}: expected a whole number from ${min} to ${max}, got "${raw}".`);
  return value;
}

function capabilities(env: NodeJS.ProcessEnv): Set<Capability> {
  const tokens = (env.TELEGRAM_ALLOW ?? '').toLowerCase().split(/[\s,]+/).filter(Boolean);
  // "none" next to a capability contradicts itself, and picking a side could switch sending on.
  if (tokens.includes('none') && tokens.length > 1) throw new Error('TELEGRAM_ALLOW: "none" cannot be combined with anything else.');
  const enabled = new Set<Capability>();
  for (const token of tokens) {
    if (token === 'none') continue;
    const capability = CAPABILITIES.find((candidate) => candidate === token);
    if (!capability) throw new Error(`TELEGRAM_ALLOW: unknown capability "${token}". Use any of: ${CAPABILITIES.join(', ')}.`);
    enabled.add(capability);
  }
  return enabled;
}

export function loadConfig(argv: string[], env: NodeJS.ProcessEnv): Config {
  // A chat id such as -1001234567890 is an argument, not a cluster of one-letter options. It is
  // held back from the option parser and put back in its place among the other arguments.
  const negative = (arg: string) => /^-\d+$/.test(arg);
  const kept = argv.flatMap((arg, at) => (negative(arg) ? [] : [at]));
  const { values, tokens } = parseArgs({
    args: kept.map((at) => argv[at] ?? ''),
    allowPositionals: true,
    tokens: true,
    options: {
      profile: { type: 'string' },
      qr: { type: 'boolean' },
      phone: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
    strict: true,
  });
  const places = new Set(tokens.flatMap((token) => (token.kind === 'positional' ? [kept[token.index]] : [])));
  const positionals = argv.filter((arg, at) => negative(arg) || places.has(at));

  const wanted = positionals[0] ?? 'serve';
  const command = COMMANDS.find((candidate) => candidate === wanted);
  if (!command) throw new Error(`Unknown command "${wanted}". Commands: ${COMMANDS.join(', ')}.`);
  if (positionals.length > (command === 'chats' ? 2 : 1)) throw new Error(`Unexpected argument "${positionals.at(-1)}". Run with --help for usage.`);
  if (values.qr && values.phone) throw new Error('Use either --qr or --phone.');
  if ((values.qr || values.phone) && command !== 'login') throw new Error('--qr and --phone are options of login only. Run with --help for usage.');

  // Help and the version are answered whatever the environment holds: the message that refuses a setting points at --help.
  if (values.help || values.version) env = {};
  rejectUnknown(env);

  // The profile name becomes a directory name, so it is restricted to a safe alphabet.
  const profile = values.profile?.trim() || env.TELEGRAM_PROFILE?.trim() || 'default';
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(profile)) {
    const source = values.profile?.trim() ? '--profile' : 'TELEGRAM_PROFILE';
    throw new Error(`Profile name "${profile}" (from ${source}) is not valid: use up to 32 letters, digits, "-" or "_".`);
  }
  // The XDG specification says a relative XDG_CONFIG_HOME is to be ignored.
  const xdg = env.XDG_CONFIG_HOME?.trim();
  const home = directory(env, 'TELEGRAM_MCP_HOME', join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), '.config'), 'mcp-server-tg'));
  const profileDir = join(home, profile);

  const apiIdRaw = env.TELEGRAM_API_ID?.trim();
  const apiHashRaw = env.TELEGRAM_API_HASH?.trim();
  if (apiIdRaw && !/^[1-9]\d{0,11}$/.test(apiIdRaw)) throw new Error('TELEGRAM_API_ID: expected the numeric api_id from https://my.telegram.org.');
  if (apiHashRaw && !/^[0-9a-f]{32}$/i.test(apiHashRaw)) throw new Error('TELEGRAM_API_HASH: expected the 32-character api_hash from https://my.telegram.org.');
  if (Boolean(apiIdRaw) !== Boolean(apiHashRaw)) throw new Error('Set TELEGRAM_API_ID and TELEGRAM_API_HASH together, or neither.');

  const proxy = env.TELEGRAM_PROXY?.trim() || null;
  // `URL.canParse('localhost:1080')` is true (scheme "localhost:"), so the scheme is checked too. The URL may hold a password: never echo it.
  if (proxy && !(URL.canParse(proxy) && /^(socks[45]|https?|tg):$/.test(new URL(proxy).protocol))) {
    throw new Error('TELEGRAM_PROXY: expected socks5://host:port, socks4://, http://, https:// or an MTProxy link.');
  }

  const confirmRaw = env.TELEGRAM_CONFIRM_SEND?.trim().toLowerCase() || 'auto';
  const confirmSend = CONFIRM_MODES.find((mode) => mode === confirmRaw);
  if (!confirmSend) throw new Error(`TELEGRAM_CONFIRM_SEND: expected ${CONFIRM_MODES.join(', ')}; got "${confirmRaw}".`);

  const allowRaw = env.TELEGRAM_CHATS?.trim();
  const sendRaw = env.TELEGRAM_SEND_CHATS?.trim();
  const policy: PolicyOptions = {
    allow: allowRaw ? ChatList.parse(allowRaw, 'TELEGRAM_CHATS') : null,
    folder: env.TELEGRAM_FOLDER?.trim() || null,
    deny: ChatList.parse(env.TELEGRAM_EXCLUDE_CHATS, 'TELEGRAM_EXCLUDE_CHATS', { idsOnly: true }),
    // Unset means Saved Messages only: every other recipient is a decision the user writes down.
    send: ChatList.parse(sendRaw || 'me', 'TELEGRAM_SEND_CHATS', { allowAny: true }),
    publicLookup: flag(env, 'TELEGRAM_PUBLIC_LOOKUP', false),
  };
  const downloadDir = directory(env, 'TELEGRAM_DOWNLOAD_DIR', join(homedir(), 'Downloads', 'mcp-server-tg'));
  // Beside the downloads but not among them: what arrives from other people does not land where files leave from.
  const uploadDir = directory(env, 'TELEGRAM_UPLOAD_DIR', join(downloadDir, 'outbox'));
  const enabled = capabilities(env);
  // Only a folder send_file can actually send from is held to this; the check reads real paths where the folders exist.
  const unsafe = enabled.has('upload') ? uploadFolderProblem({ uploadDir, profileHome: home, downloadDir }) : null;
  if (unsafe) throw new Error(unsafe);

  return {
    command,
    help: Boolean(values.help),
    version: Boolean(values.version),
    loginMethod: values.qr ? 'qr' : values.phone ? 'phone' : null,
    query: command === 'chats' ? (positionals[1]?.trim() || null) : null,
    profile,
    profileDir,
    sessionFile: join(profileDir, 'session.db'),
    profileFile: join(profileDir, 'profile.json'),
    apiId: apiIdRaw ? Number(apiIdRaw) : null,
    apiHash: apiHashRaw ? apiHashRaw.toLowerCase() : null,
    proxy,
    capabilities: enabled,
    policy,
    confirmSend,
    sendPerMinute: integer(env, 'TELEGRAM_SEND_PER_MINUTE', 5, 1, 60),
    sendPerDay: integer(env, 'TELEGRAM_SEND_PER_DAY', 100, 1, 5000),
    sendDelayMinutes: integer(env, 'TELEGRAM_SEND_DELAY', 0, 0, 1440),
    auditFile: flag(env, 'TELEGRAM_AUDIT_LOG', true) ? join(profileDir, 'audit.log') : null,
    downloadDir,
    maxDownloadBytes: integer(env, 'TELEGRAM_MAX_DOWNLOAD_MB', 20, 1, 2000) * 1024 * 1024,
    uploadDir,
    // The file is read into memory and uploaded within one call.
    maxUploadBytes: integer(env, 'TELEGRAM_MAX_UPLOAD_MB', 20, 1, 200) * 1024 * 1024,
    // Levels 4 and 5 print whole Telegram objects, message text included, so they are not offered.
    logLevel: integer(env, 'TELEGRAM_LOG_LEVEL', 2, 0, 3),
    callTimeoutMs: integer(env, 'TELEGRAM_TIMEOUT', 45, 5, 300) * 1000,
  };
}
