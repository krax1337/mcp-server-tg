#!/usr/bin/env node
import { StdioServerTransport, serveStdio } from '@modelcontextprotocol/server/stdio';
import { login } from './cli/login.js';
import { chats, logout, status } from './cli/status.js';
import { type Config, USAGE, loadConfig } from './config.js';
import { COMMAND } from './errors.js';
import { createRuntime } from './runtime.js';
import { VERSION, createServer } from './server.js';
import { ToolContext } from './tools/context.js';

// Everything this process creates (session, write-ahead log, audit log, downloads) is private to the user.
process.umask(0o077);

// stdout belongs to the MCP protocol; every diagnostic goes to stderr.
const log = (message: string) => console.error(`[mcp-server-telegram] ${message}`);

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
  if (!runtime.service) log(`no API credentials yet; tools will explain how to run \`${COMMAND} login\`.`);

  // The Telegram connection keeps the process alive, so the process has to end itself when the client is gone.
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    // First, and synchronously: nothing after this line is certain to run.
    runtime.service?.discardPartialDownloads();
    setTimeout(() => process.exit(0), 5000).unref();
    void Promise.allSettled([handle.close(), runtime.gateway?.close()]).finally(() => process.exit(0));
  };
  const handle = serveStdio(() => createServer(ctx), {
    transport: new WatchedTransport(shutdown),
    onerror: (error) => log(`transport error: ${error.message}`),
  });
  const changes = config.capabilities.size > 0 ? `may ${[...config.capabilities].join(', ')}` : 'read-only';
  log(`v${VERSION} ready on stdio (profile ${config.profile}, ${changes})`);

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // A failure inside the client library must not take the server down mid-conversation.
  process.on('unhandledRejection', (reason) => log(`unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`));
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
      await logout(config, VERSION);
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
  log(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
