import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Config } from './config.js';
import { resolveCredentials } from './profile.js';
import { AuditLog } from './safety/audit.js';
import { DuplicateGuard, SendLimiter } from './safety/limits.js';
import { AccessPolicy } from './safety/policy.js';
import type { TelegramGateway } from './telegram/gateway.js';
import { MtcuteGateway } from './telegram/mtcute-gateway.js';
import { type ServiceOptions, TelegramService } from './telegram/service.js';

/**
 * Wires the configuration to a guarded service over any gateway (the real one, or a fake in tests, which also bring their own clock).
 * With `upload` on, the upload folder is created private (0700) if it is missing, so send_file works without a manual step.
 * Loading the configuration has already refused a folder that overlaps the profile home or the downloads.
 */
export function createService(
  config: Config,
  gateway: TelegramGateway,
  log: (message: string) => void,
  clock: Pick<ServiceOptions, 'now' | 'pause'> = {},
): TelegramService {
  if (config.capabilities.has('upload')) mkdirSync(config.uploadDir, { recursive: true, mode: 0o700 });
  return new TelegramService({
    ...clock,
    gateway,
    policy: new AccessPolicy(config.policy),
    capabilities: config.capabilities,
    limiter: new SendLimiter(config.sendPerMinute, config.sendPerDay),
    duplicates: new DuplicateGuard(),
    audit: new AuditLog(config.auditFile),
    downloadDir: config.downloadDir,
    maxDownloadBytes: config.maxDownloadBytes,
    uploadDir: config.uploadDir,
    maxUploadBytes: config.maxUploadBytes,
    profileHome: dirname(config.profileDir),
    sendDelayMinutes: config.sendDelayMinutes,
    log,
  });
}

interface Runtime {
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
