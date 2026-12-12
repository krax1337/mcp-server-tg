import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import * as z from 'zod/v4';
import { type Config, loadConfig } from '../src/config.js';
import { createService } from '../src/runtime.js';
import { createServer } from '../src/server.js';
import type { TelegramService } from '../src/telegram/service.js';
import { ToolContext } from '../src/tools/context.js';
import { FakeTelegram } from './fake-telegram.js';
import { NOW, type SeedChat, seed } from './fixtures.js';

/** How the user answers a confirmation prompt. */
export type Answer = 'accept' | 'decline' | 'untick';

export interface HarnessOptions {
  /** `TELEGRAM_*` settings, exactly as a user would put them into the MCP client config. */
  env?: Record<string, string>;
  /** No API credentials configured at all. */
  withoutCredentials?: boolean;
  /**
   * The client can show forms and the user answers every confirmation this way, or as the
   * function decides once it resolves (a test can hold the answer back).
   * Leave out for a client without elicitation support.
   */
  confirm?: Answer | ((message: string) => Promise<Answer>);
  /** Chats the account has on top of the ones in the fixtures. */
  extraChats?: SeedChat[];
  /** Chats of the fixtures the account does not have, by id. */
  withoutChats?: number[];
  /** The clock of the service, for a test that moves time itself. */
  now?: () => number;
  /** Runs in each pause the service takes, after it is recorded: a test can hold the service there. */
  pause?: () => Promise<void>;
}

const chatOut = z.looseObject({
  id: z.number(),
  type: z.string(),
  name: z.string(),
  username: z.string().optional(),
  unread: z.number().optional(),
});
const messageOut = z.looseObject({
  id: z.number(),
  date: z.string(),
  text: z.string().optional(),
  out: z.boolean().optional(),
  from: z.looseObject({ id: z.number(), name: z.string() }).optional(),
  chat: chatOut.optional(),
});
/** What every tool result has in common. Parsing with it types the fields tests read most; the rest stays `unknown`. */
const toolOutput = z.looseObject({
  note: z.string().optional(),
  chat: chatOut.optional(),
  chats: z.array(chatOut.extend({ messages: z.array(messageOut).optional() })).optional(),
  messages: z.array(messageOut).optional(),
  message: messageOut.optional(),
  next_cursor: z.string().optional(),
});
const contentBlocks = z.array(z.looseObject({ type: z.string(), text: z.string().optional(), data: z.string().optional(), mimeType: z.string().optional() }));
const auditEntry = z.record(z.string(), z.unknown());

export type MessageOut = z.infer<typeof messageOut>;
export type ToolOutput = z.infer<typeof toolOutput>;

export function parseOutput(text: string): ToolOutput {
  return toolOutput.parse(JSON.parse(text));
}

export interface RawResult {
  isError: boolean;
  /** All text blocks joined. */
  text: string;
  content: z.infer<typeof contentBlocks>;
}

export interface Harness {
  fake: FakeTelegram;
  /** The service behind the tools, for the checks no tool can be made to skip. `null` without credentials. */
  service: TelegramService | null;
  config: Config;
  client: Client;
  /** Confirmation prompts the user was shown. */
  prompts: string[];
  /** Waits the service asked for between requests, in milliseconds. None of them is waited out. */
  pauses: number[];
  /** Lines the server logged. */
  logs: string[];
  /** Scratch directory holding the profile and the download folder. */
  dir: string;
  /** Calls a tool and parses its JSON output; a tool error throws with the tool's message. */
  call: (name: string, args?: Record<string, unknown>) => Promise<ToolOutput>;
  /** Calls a tool and returns the raw result, for asserting on errors and images. */
  callRaw: (name: string, args?: Record<string, unknown>) => Promise<RawResult>;
  /** The audit log, one parsed entry per line. */
  audit: () => Record<string, unknown>[];
  close: () => Promise<void>;
}

export async function connect(options: HarnessOptions = {}): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'tgmcp-'));
  const logs: string[] = [];
  const prompts: string[] = [];
  const pauses: number[] = [];
  const seeded = seed();
  const kept = seeded.chats.filter((chat) => !options.withoutChats?.includes(chat.peer.id));
  const fake = new FakeTelegram({ ...seeded, chats: [...kept, ...(options.extraChats ?? [])] });
  const config = loadConfig([], { TELEGRAM_MCP_HOME: join(dir, 'home'), TELEGRAM_DOWNLOAD_DIR: join(dir, 'downloads'), ...options.env });
  const clock = {
    now: options.now,
    pause: async (milliseconds: number) => {
      pauses.push(milliseconds);
      await options.pause?.();
    },
  };
  const service = options.withoutCredentials ? null : createService(config, fake, (line) => logs.push(line), clock);
  const ctx = new ToolContext({
    service,
    capabilities: config.capabilities,
    confirmSend: config.confirmSend,
    version: '0.0.0-test',
    profile: config.profile,
    now: () => NOW,
  });

  const server = createServer(ctx);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '1.0.0' }, options.confirm ? { capabilities: { elicitation: {} } } : undefined);
  const answer = options.confirm;
  if (answer) {
    client.setRequestHandler('elicitation/create', async (request) => {
      prompts.push(request.params.message);
      const given = typeof answer === 'function' ? await answer(request.params.message) : answer;
      if (given === 'decline') return { action: 'decline' as const };
      return { action: 'accept' as const, content: { send: given === 'accept' } };
    });
  }
  await client.connect(clientTransport);

  const callRaw = async (name: string, args: Record<string, unknown> = {}): Promise<RawResult> => {
    const result = await client.callTool({ name, arguments: args });
    const content = contentBlocks.parse(result.content);
    return { isError: Boolean(result.isError), text: content.map((block) => block.text ?? '').join(''), content };
  };
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<ToolOutput> => {
    const { isError, text } = await callRaw(name, args);
    if (isError) throw new Error(text);
    return parseOutput(text);
  };
  const audit = () => {
    if (!config.auditFile || !existsSync(config.auditFile)) return [];
    return readFileSync(config.auditFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => auditEntry.parse(JSON.parse(line)));
  };

  return {
    fake,
    config,
    service,
    client,
    prompts,
    logs,
    dir,
    pauses,
    call,
    callRaw,
    audit,
    close: async () => {
      await client.close();
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
