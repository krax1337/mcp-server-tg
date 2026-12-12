import { parseArgs } from 'node:util';
import { VERSION } from './version.js';

/**
 * Errors whose message is safe to show to the model. Every message here is built from constants,
 * numbers and Telegram's own error codes; text written by other Telegram users never goes in.
 */

/** The caller can fix this by changing the arguments. */
export class UserInputError extends Error {
  override name = 'UserInputError';
}

/** The access rules of this server forbid the operation. Changing the arguments will not help. */
export class AccessDeniedError extends Error {
  override name = 'AccessDeniedError';
}

/** A local limit (send rate, duplicate guard, file size) stopped the operation. */
export class LimitError extends Error {
  override name = 'LimitError';
}

export type TelegramErrorKind =
  /** API credentials are missing or the profile directory is unusable. */
  | 'not_configured'
  /** No session, or Telegram no longer accepts it. */
  | 'not_logged_in'
  | 'flood_wait'
  | 'not_found'
  | 'forbidden'
  | 'invalid'
  /** Any other refusal Telegram answered with. */
  | 'telegram'
  /** No answer in time. */
  | 'timeout'
  /** The connection failed. */
  | 'network'
  /** Telegram answered without saying whether it carried the request out (an internal error on its side). */
  | 'uncertain'
  /** A failure inside this server or the client library. */
  | 'unexpected'
  /** Telegram changed nothing because the state asked for was already there. */
  | 'not_modified';

/** Kinds after which a write may or may not have happened. */
const UNKNOWN_OUTCOME: Record<TelegramErrorKind, boolean> = {
  not_configured: false,
  not_logged_in: false,
  flood_wait: false,
  not_found: false,
  forbidden: false,
  invalid: false,
  telegram: false,
  timeout: true,
  network: true,
  uncertain: true,
  unexpected: true,
  not_modified: false,
};

/** Something Telegram (or the connection to it) answered. */
export class TelegramError extends Error {
  override name = 'TelegramError';
  constructor(
    readonly kind: TelegramErrorKind,
    message: string,
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(message);
  }

  /**
   * `true` when nothing says whether Telegram carried the request out, so a write may or may
   * not have happened. Every other kind is an explicit refusal: nothing was changed.
   */
  get outcomeUnknown(): boolean {
    return UNKNOWN_OUTCOME[this.kind];
  }
}

/** The shell the user's terminal runs: cmd or PowerShell on Windows, a POSIX shell elsewhere. */
export type Shell = 'posix' | 'windows';

const SHELL: Shell = process.platform === 'win32' ? 'windows' : 'posix';

/**
 * One word as the shell reads it back unchanged. A plain word stays readable; anything else is
 * quoted. POSIX single quotes stop every expansion, and a Windows path cannot hold a `"`.
 */
function shellWord(word: string, shell: Shell): string {
  if (shell === 'windows') return /^[\w@%+=:,./\\~-]+$/.test(word) ? word : `"${word}"`;
  return /^[\w@%+=:,./~-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}

/**
 * How to start this program on this machine, for messages that tell the user to run a command.
 * `script` is the file Node.js was started with, `version` the version running.
 */
export function commandFor(script: string, version: string, shell: Shell = SHELL): string {
  // Fetched by npx or installed into a project: npx finds it in both places, and its name alone is not on the PATH.
  // Pinned to this version, so that following the hint never fetches a newer one next to the session.
  if (/[\\/]node_modules[\\/](\.bin[\\/])?mcp-server-tg([\\/]|$)/.test(script)) return `npx -y mcp-server-tg@${version}`;
  // Run from a clone.
  if (/[\\/]dist[\\/]index\.js$/.test(script)) return `node ${shellWord(script, shell)}`;
  // Installed for the whole system: the name is a command.
  return 'mcp-server-tg';
}

export const COMMAND = commandFor(process.argv[1] ?? '', VERSION);

/** Which profile this process serves, as the user's own terminal has to be told: it lacks the MCP client's environment. */
export interface ProfileTarget {
  /** The profile name; `default` needs no flag. */
  profile: string;
  /** TELEGRAM_MCP_HOME when it is set. */
  home: string | undefined;
  shell: Shell;
}

/** The profile of this process, read the way the configuration reads it. Nothing else is taken: a proxy URL can hold a password. */
export function profileTarget(argv: readonly string[], env: NodeJS.ProcessEnv, shell: Shell = SHELL): ProfileTarget {
  const { values } = parseArgs({ args: [...argv], options: { profile: { type: 'string' } }, strict: false, allowPositionals: true });
  const flag = typeof values.profile === 'string' ? values.profile.trim() : '';
  return { profile: flag || env.TELEGRAM_PROFILE?.trim() || 'default', home: env.TELEGRAM_MCP_HOME?.trim() || undefined, shell };
}

/**
 * `command subcommand` for this profile, in backticks, ready to paste into a terminal. A POSIX
 * shell takes TELEGRAM_MCP_HOME in front of the command; Windows has no such form that works in
 * both cmd and PowerShell, so there the setting is named after it in words.
 */
export function userCommand(command: string, subcommand: string, target: ProfileTarget): string {
  const { home, shell } = target;
  const line = `${command} ${subcommand}${target.profile === 'default' ? '' : ` --profile ${target.profile}`}`;
  if (home === undefined) return `\`${line}\``;
  if (shell === 'windows') return `\`${line}\` with TELEGRAM_MCP_HOME set to ${home}`;
  return `\`TELEGRAM_MCP_HOME=${shellWord(home, shell)} ${line}\``;
}

/** The login is the user's alone: the code and the password must never pass through the agent or the chat. */
const BY_THE_USER = 'in their own terminal, then restart this MCP server. Do not run it yourself, and never ask for the login code or the password in chat.';

const TARGET = profileTarget(process.argv.slice(2), process.env);

/**
 * A subcommand as this install and this profile start it, for every message that tells the user
 * to run one. Already in backticks, with the Windows wording when it needs one: `Run ${quotedCommand('status')}.`
 */
export const quotedCommand = (subcommand: string): string => userCommand(COMMAND, subcommand, TARGET);

export const NOT_LOGGED_IN = 'This server is not logged in to Telegram yet.';
export const LOGIN_HELP = `Ask the user to run ${quotedCommand('login')} ${BY_THE_USER}`;
/** For a session that belongs to another account than the profile: the old one has to go first. */
export const SWITCH_ACCOUNT_HELP = `Ask the user to run ${quotedCommand('logout')}, then ${quotedCommand('login')}, ${BY_THE_USER}`;
export const VIEW_ONCE = 'This is view-once media. Opening it notifies the sender and destroys it, so this server never fetches it.';
