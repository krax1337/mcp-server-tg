import { type User, tl } from '@mtcute/node';
import { renderUnicodeCompact } from 'uqr';
import type { Config } from '../config.js';
import { quotedCommand } from '../errors.js';
import { readProfile, writeProfile } from '../profile.js';
import { ensurePrivateDir } from '../safety/files.js';
import { cleanLine } from '../safety/untrusted.js';
import { createClient } from '../telegram/client.js';
import { translateError } from '../telegram/mtcute-gateway.js';
import { Cancelled, Terminal } from './terminal.js';

const API_HELP = [
  'Telegram needs an app id for every client. Create yours once (it is free):',
  '  1. Open https://my.telegram.org and sign in with your phone number.',
  '  2. API development tools -> create an application (any name, platform "Desktop").',
  '  3. Copy api_id and api_hash from that page.',
  '',
];

async function askCredentials(terminal: Terminal): Promise<{ apiId: number; apiHash: string }> {
  for (const line of API_HELP) terminal.say(line);
  const apiId = await terminal.ask('api_id: ');
  if (!/^[1-9]\d{0,11}$/.test(apiId)) throw new Error('api_id must be the number shown on my.telegram.org.');
  const apiHash = (await terminal.askHidden('api_hash (hidden): ')).trim().toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(apiHash)) throw new Error('api_hash must be the 32-character value shown on my.telegram.org.');
  return { apiId: Number(apiId), apiHash };
}

/**
 * Signs in from the user's own terminal and stores the session in the profile directory.
 * This is the only place a login code or two-step password is ever typed; no MCP tool can start it.
 */
export async function login(config: Config, version: string): Promise<void> {
  const terminal = new Terminal();
  if (!terminal.interactive) {
    throw new Error('login needs an interactive terminal. Run it yourself in a terminal window: it cannot run through an agent or a pipe.');
  }
  ensurePrivateDir(config.profileDir);

  const profile = readProfile(config.profileFile);
  const stored = config.apiId && config.apiHash ? { apiId: config.apiId, apiHash: config.apiHash } : profile;
  const credentials = stored ?? (await askCredentials(terminal));

  // Updates stay on for this client: Telegram announces a scanned QR code with one.
  const client = createClient({ ...credentials, sessionFile: config.sessionFile, version, proxy: config.proxy, logLevel: config.logLevel }, 'login');
  // Every request gives up after the configured time: offline or behind a dead proxy, login would otherwise wait for ever.
  const tg = client.withParams({ timeout: config.callTimeoutMs });
  const who = (user: User) => `${cleanLine(user.displayName)}${user.username ? ` (@${user.username})` : ''}, id ${user.id}`;
  const remember = (user: User) =>
    writeProfile(config.profileFile, {
      ...credentials,
      account: { id: user.id, name: cleanLine(user.displayName, 200), username: user.username, loggedInAt: new Date().toISOString() },
    });
  try {
    // A session that still works is kept: signing in again would only add a second entry to the device list.
    const current = await tg.getMe().catch((error: unknown) => {
      if (tl.RpcError.is(error) && error.code === 401) return null;
      throw error;
    });
    if (current) {
      remember(current);
      terminal.say(`Already logged in as ${who(current)}. To sign in to another account, run ${quotedCommand('logout')} first.`);
      return;
    }

    let method = config.loginMethod;
    if (!method) {
      terminal.say('Sign in with:');
      terminal.say('  1. QR code   scan it in Telegram on your phone: Settings -> Devices -> Link Desktop Device');
      terminal.say('  2. Phone     type your number and the code Telegram sends you');
      method = (await terminal.ask('Choose 1 or 2 [1]: ')) === '2' ? 'phone' : 'qr';
    }
    const password = () => terminal.askHidden('Two-step verification password (hidden): ');
    const invalidCodeCallback = (kind: 'code' | 'password') =>
      terminal.say(kind === 'code' ? 'That code is wrong or has expired. Try again, or press Ctrl-C and run login again for a new one.' : 'That password is wrong. Try again.');
    const user =
      method === 'qr'
        ? await tg.start({
            qrCodeHandler: (url, expires) => {
              terminal.say();
              terminal.say(renderUnicodeCompact(url, { border: 2 }));
              terminal.say(`Scan with Telegram on your phone (Settings -> Devices -> Link Desktop Device). Valid until ${expires.toLocaleTimeString()}.`);
            },
            password,
            invalidCodeCallback,
          })
        : await tg.start({
            phone: () => terminal.ask('Phone number, international format (+7 701 ...): '),
            code: () => terminal.ask('Login code: '),
            codeSentCallback: (sent) => terminal.say(`Telegram sent a login code (${sent.type}). It is for you only: never share it.`),
            password,
            invalidCodeCallback,
          });

    remember(user);
    terminal.say();
    terminal.say(`Logged in as ${who(user)}.`);
    terminal.say(`Session saved in ${config.profileDir} (private to your user). It shows up in Telegram -> Settings -> Devices as "mcp-server-tg".`);
    terminal.say(`Next: ${quotedCommand('status')} checks it; then add the server to your MCP client. It starts read-only.`);
  } catch (error) {
    // Ctrl-C at a prompt is the user's decision, not a failure to translate.
    if (error instanceof Cancelled) throw error;
    const translated = translateError(error, (detail) => terminal.say(detail));
    // A session Telegram no longer takes for a reason other than a plain 401 (one used from two places, for one) cannot be signed in again:
    // its key is dead. logout deletes it whatever Telegram answers, and the login after that starts from a new key. The general
    // advice of the error is written for the agent ("ask the user to run login"), and the user is running login.
    if (translated.kind === 'not_logged_in') {
      const code = tl.RpcError.is(error) ? ` (${cleanLine(error.text, 64)})` : '';
      throw new Error(`Telegram no longer accepts the session saved in this profile${code}. Run ${quotedCommand('logout')}, then ${quotedCommand('login')}.`);
    }
    throw translated;
  } finally {
    await client.destroy().catch(() => undefined);
  }
}
