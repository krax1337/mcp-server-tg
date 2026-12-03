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
  constructor(
    message: string,
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(message);
  }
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
  | 'unexpected';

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

const script = process.argv[1] ?? '';
/**
 * How to start this program on this machine, for messages that tell the user to run a command:
 * the installed name, or `node <path>` when it runs from a clone.
 */
export const COMMAND = /[\\/]dist[\\/]index\.js$/.test(script) ? `node ${/\s/.test(script) ? JSON.stringify(script) : script}` : 'mcp-server-telegram';

export const NOT_LOGGED_IN = 'This server is not logged in to Telegram yet.';
export const LOGIN_HELP = `Run \`${COMMAND} login\` in a terminal (it never runs through the agent), then restart this MCP server.`;
export const VIEW_ONCE = 'This is view-once media. Opening it notifies the sender and destroys it, so this server never fetches it.';
