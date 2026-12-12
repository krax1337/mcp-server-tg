import * as z from 'zod/v4';
import type { Config } from './config.js';
import { quotedCommand } from './errors.js';
import { readPrivateFile, writePrivateFile } from './safety/files.js';

const profileSchema = z.object({
  apiId: z.number().int().positive(),
  apiHash: z.string().regex(/^[0-9a-f]{32}$/),
  /** Who logged in. A session that turns out to belong to someone else is refused. */
  account: z
    .object({
      id: z.number().int().positive(),
      name: z.string().max(200),
      username: z.string().max(64).nullable(),
      loggedInAt: z.string(),
    })
    .nullable(),
});

/** `profile.json`: the app credentials from my.telegram.org and the account recorded at login. */
export type Profile = z.infer<typeof profileSchema>;

/** `null` when there is no profile yet. Throws when the file is readable by others or malformed. */
export function readProfile(file: string): Profile | null {
  const text = readPrivateFile(file);
  if (text === null) return null;
  try {
    return profileSchema.parse(JSON.parse(text));
  } catch {
    throw new Error(`${file} is not a valid profile. Delete it and run ${quotedCommand('login')} again.`);
  }
}

export function writeProfile(file: string, profile: Profile): void {
  writePrivateFile(file, `${JSON.stringify(profile, null, 2)}\n`);
}

export interface Credentials {
  apiId: number;
  apiHash: string;
  /** The account recorded by the last finished login, read from the profile each time it is asked. */
  account: () => number | null;
}

/**
 * API credentials for this run: the environment wins, the profile written by `login` is the
 * default. Keeping them in the profile means an MCP client config needs no secret at all.
 */
export function resolveCredentials(config: Config): Credentials | null {
  const profile = readProfile(config.profileFile);
  const apiId = config.apiId ?? profile?.apiId;
  const apiHash = config.apiHash ?? profile?.apiHash;
  if (!apiId || !apiHash) return null;
  return { apiId, apiHash, account: () => readProfile(config.profileFile)?.account?.id ?? null };
}
