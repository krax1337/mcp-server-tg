import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Long, User, tl } from '@mtcute/node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { login } from '../src/cli/login.js';
import { loadConfig } from '../src/config.js';
import { readProfile, writeProfile } from '../src/profile.js';

/** The Telegram client of `login`, answered by the test: nothing here reaches Telegram. */
const telegram = vi.hoisted(() => ({
  getMe: vi.fn<() => Promise<unknown>>(),
  start: vi.fn<() => Promise<unknown>>(),
}));
vi.mock('../src/telegram/client.js', () => ({
  createClient: () => ({ ...telegram, withParams: () => telegram, destroy: async () => undefined }),
}));

const rpc = (errorCode: number, errorMessage: string) => tl.RpcError.fromTl({ _: 'mt_rpc_error', errorCode, errorMessage });
const OWNER = new User({ _: 'user', id: 1000, self: true, firstName: 'Owner', accessHash: Long.fromNumber(1) });

let home: string;
const tty = { stdin: process.stdin.isTTY, stderr: process.stderr.isTTY };
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'tgmcp-'));
  // login refuses anything but a terminal.
  process.stdin.isTTY = true;
  process.stderr.isTTY = true;
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  telegram.getMe.mockReset();
  telegram.start.mockReset();
});
afterEach(() => {
  process.stdin.isTTY = tty.stdin;
  process.stderr.isTTY = tty.stderr;
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

function setUp() {
  const config = loadConfig(['login', '--qr'], { TELEGRAM_MCP_HOME: home });
  writeProfile(config.profileFile, { apiId: 12345, apiHash: 'a'.repeat(32), account: null });
  return config;
}

describe('login with a session Telegram no longer accepts', () => {
  it('signs in afresh over a key Telegram does not know (401)', async () => {
    const config = setUp();
    telegram.getMe.mockRejectedValue(rpc(401, 'AUTH_KEY_UNREGISTERED'));
    telegram.start.mockResolvedValue(OWNER);
    await login(config, '0.0.0-test');
    expect(telegram.start).toHaveBeenCalledOnce();
    expect(readProfile(config.profileFile)?.account?.id).toBe(1000);
  });

  it('tells the user to run logout, then login, for a key that is dead for another reason, instead of telling them to run login', async () => {
    const config = setUp();
    telegram.getMe.mockRejectedValue(rpc(406, 'AUTH_KEY_DUPLICATED'));
    const failure = login(config, '0.0.0-test');
    await expect(failure).rejects.toThrow(
      'Telegram no longer accepts the session saved in this profile (AUTH_KEY_DUPLICATED). Run `mcp-server-tg logout`, then `mcp-server-tg login`.',
    );
    expect(telegram.start).not.toHaveBeenCalled();
  });

  it('says the same when Telegram drops the session during the sign-in', async () => {
    const config = setUp();
    telegram.getMe.mockRejectedValue(rpc(401, 'AUTH_KEY_UNREGISTERED'));
    telegram.start.mockRejectedValue(rpc(406, 'AUTH_KEY_DUPLICATED'));
    await expect(login(config, '0.0.0-test')).rejects.toThrow(/Run `mcp-server-tg logout`, then `mcp-server-tg login`\.$/);
  });
});
