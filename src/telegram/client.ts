import { readFile } from 'node:fs/promises';
import { type as osType } from 'node:os';
import { format } from 'node:util';
import { NodePlatform, TelegramClient, proxyTransportFromUrl } from '@mtcute/node';
import { NodeCryptoProvider } from '@mtcute/node/utils.js';
import { SIMD_AVAILABLE, initSync } from '@mtcute/wasm';
import { NodeSqliteStorage } from './sqlite-storage.js';

export interface ClientSettings {
  apiId: number;
  apiHash: string;
  /** SQLite file holding the auth key. */
  sessionFile: string;
  /** Shown as the app version in Telegram's device list. */
  version: string;
  /** `socks5://`, `http://` or MTProxy URL; `null` connects directly. */
  proxy: string | null;
  /** mtcute log level: 0 off, 1 errors, 2 warnings, 3 info. Higher levels print message content and are not used. */
  logLevel: number;
}

const LEVEL_NAMES = ['', 'error', 'warn', 'info', 'debug', 'verbose'];

/**
 * mtcute's default log handler prints to stdout. On the stdio transport stdout carries the MCP
 * protocol, so one stray log line would corrupt the session: everything goes to stderr instead.
 */
class StderrPlatform extends NodePlatform {
  override log: NodePlatform['log'] = (_color, level, tag, fmt, args) => {
    process.stderr.write(`[mcp-server-tg] mtcute ${LEVEL_NAMES[level] ?? level} [${tag}] ${format(fmt, ...args)}\n`);
  };
}

/**
 * mtcute finds its WebAssembly crypto by asking Node.js where the `@mtcute/wasm` package is
 * installed. This server ships as one bundled file with no installed packages, so the build
 * (scripts/build.mjs) puts the two `.wasm` files next to that file and they are read from there.
 */
class BundledCrypto extends NodeCryptoProvider {
  override async initialize(): Promise<void> {
    initSync(await readFile(new URL(SIMD_AVAILABLE ? './mtcute-simd.wasm' : './mtcute.wasm', import.meta.url)));
  }
}

const OS_NAMES: Record<string, string> = { Darwin: 'macOS', Windows_NT: 'Windows', Linux: 'Linux' };

/**
 * Builds the Telegram client. For serving, updates are disabled: the server only answers tool
 * calls, so it keeps no update loop and receives nothing it did not ask for. A login needs them:
 * Telegram announces a scanned QR code with an update.
 */
export function createClient(settings: ClientSettings, purpose: 'serve' | 'login' = 'serve'): TelegramClient {
  const os = osType();
  return new TelegramClient({
    apiId: settings.apiId,
    apiHash: settings.apiHash,
    storage: new NodeSqliteStorage(settings.sessionFile),
    platform: new StderrPlatform(),
    crypto: new BundledCrypto(),
    // An explicit `transport: undefined` would replace mtcute's default TCP transport.
    ...(settings.proxy ? { transport: proxyTransportFromUrl(settings.proxy) } : {}),
    disableUpdates: purpose === 'serve',
    logLevel: settings.logLevel,
    // This is the name the session carries in Telegram > Settings > Devices, where it can be revoked.
    initConnectionOptions: {
      deviceModel: `mcp-server-tg (${Object.hasOwn(OS_NAMES, os) ? OS_NAMES[os] : os})`,
      systemVersion: `Node.js ${process.versions.node}`,
      appVersion: settings.version,
    },
  });
}
