import type { Config } from './config.js';
import { resolveCredentials } from './profile.js';
import { AuditLog } from './safety/audit.js';
import { DuplicateGuard, SendLimiter } from './safety/limits.js';
import { AccessPolicy } from './safety/policy.js';
import type { TelegramGateway } from './telegram/gateway.js';
import { MtcuteGateway } from './telegram/mtcute-gateway.js';
import { TelegramService } from './telegram/service.js';

/** Wires the configuration to a guarded service over any gateway (the real one, or a fake in tests). */
export function createService(config: Config, gateway: TelegramGateway, log: (message: string) => void): TelegramService {
  return new TelegramService({
    gateway,
    policy: new AccessPolicy(config.policy),
    capabilities: config.capabilities,
    limiter: new SendLimiter(config.sendPerMinute, config.sendPerDay),
    duplicates: new DuplicateGuard(),
    audit: new AuditLog(config.auditFile),
    downloadDir: config.downloadDir,
    maxDownloadBytes: config.maxDownloadBytes,
    log,
  });
}

export interface Runtime {
  /** `null` until API credentials exist (from the environment or `login`). */
  gateway: TelegramGateway | null;
  service: TelegramService | null;
}

/** Builds the real thing. Nothing connects here: Telegram is contacted on the first tool call. */
export function createRuntime(config: Config, version: string, log: (message: string) => void): Runtime {
  const credentials = resolveCredentials(config);
  if (!credentials) return { gateway: null, service: null };
  const gateway = new MtcuteGateway({
    ...credentials,
    sessionFile: config.sessionFile,
    version,
    proxy: config.proxy,
    logLevel: config.logLevel,
    callTimeoutMs: config.callTimeoutMs,
    log,
  });
  return { gateway, service: createService(config, gateway, log) };
}
