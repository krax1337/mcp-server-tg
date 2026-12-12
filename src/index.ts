#!/usr/bin/env node
import { StdioServerTransport, serveStdio } from '@modelcontextprotocol/server/stdio';
import { login } from './cli/login.js';
import { chats, logout, status } from './cli/status.js';
import { type Config, USAGE, loadConfig } from './config.js';
import { quotedCommand } from './errors.js';
import { createRuntime } from './runtime.js';
import { cleanLine, cleanText } from './safety/untrusted.js';
import { createServer } from './server.js';
import { ToolContext } from './tools/context.js';
import { VERSION } from './version.js';

// Everything this process creates (session, write-ahead log, audit log, downloads) is private to the user.
process.umask(0o077);

// stdout belongs to the MCP protocol; every diagnostic goes to stderr.
const log = (message: string) => console.error(`[mcp-server-tg] ${message}`);
/** What went wrong, with the stack when there is one, cleaned: the message can carry text from Telegram. */
const failure = (error: unknown): string => cleanText(error instanceof Error ? (error.stack ?? error.message) : String(error), 4000);

/** The stdio transport, reporting when the connection is gone: the client closed its end, a write failed, or the server closed it. */
class WatchedTransport extends StdioServerTransport {
  constructor(private readonly gone: () => void) {
    super();
  }

  override async close(): Promise<void> {
    await super.close();
    this.gone();
  }
}

/** Serves MCP over stdio only: no port is opened, so nothing on the network can reach the account. */
function serve(config: Config): void {
  const runtime = createRuntime(config, VERSION, log);
  const ctx = new ToolContext({
    service: runtime.service,
    capabilities: config.capabilities,
    confirmSend: config.confirmSend,
    version: VERSION,
    profile: config.profile,
  });
  if (!runtime.service) log(`no API credentials yet; tools will explain how to run ${quotedCommand('login')}.`);

  // The Telegram connection keeps the process alive, so the process has to end itself when the client is gone.
  let closing = false;
  // The worst code asked for wins: a crash during a shutdown that a signal started still ends non-zero.
  let exitCode = 0;
  const shutdown = (code = 0) => {
    exitCode = Math.max(exitCode, code);
    if (closing) return;
    closing = true;
    // First, and synchronously: nothing after this line is certain to run.
    runtime.service?.discardPartialDownloads();
    setTimeout(() => process.exit(exitCode), 5000).unref();
    void Promise.allSettled([handle.close(), runtime.gateway?.close()]).finally(() => process.exit(exitCode));
  };
  const handle = serveStdio(() => createServer(ctx), {
    transport: new WatchedTransport(() => shutdown()),
    // Error messages can carry text from Telegram or from the client: they are cleaned like any other.
    onerror: (error) => log(`transport error: ${cleanLine(error.message, 500)}`),
  });
  const changes = config.capabilities.size > 0 ? `may ${[...config.capabilities].join(', ')}` : 'read-only';
  log(`v${VERSION} ready on stdio (profile ${config.profile}, ${changes})`);

  // A closed terminal (SIGHUP) ends the server like Ctrl-C does, so it too leaves no half-written download behind.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => shutdown());
  // A failure inside the client library must not take the server down mid-conversation.
  process.on('unhandledRejection', (reason) => log(`unhandled rejection: ${failure(reason)}`));
  // A bug of this server's own does end it, but through the same shutdown, and with a failing exit code.
  process.on('uncaughtException', (error) => {
    log(`uncaught exception: ${failure(error)}`);
    shutdown(1);
  });
}

async function main(): Promise<void> {
  const config = loadConfig(process.argv.slice(2), process.env);
  if (config.help) {
    process.stdout.write(USAGE);
    return;
  }
  if (config.version) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  switch (config.command) {
    case 'serve':
      serve(config);
      return;
    case 'login':
      await login(config, VERSION);
      break;
    case 'logout':
      process.exitCode = await logout(config, VERSION);
      break;
    case 'status':
      process.exitCode = await status(config, VERSION);
      break;
    case 'chats':
      process.exitCode = await chats(config, VERSION);
      break;
  }
  // A one-shot command ends here even if the Telegram client left a timer or socket behind.
  process.exit();
}

main().catch((error: unknown) => {
  // These are this program's own messages, some of several lines: they are cleaned, not flattened.
  log(cleanText(error instanceof Error ? error.message : String(error), 4000));
  process.exit(1);
});
