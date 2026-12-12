import { readFileSync } from 'node:fs';
import * as z from 'zod/v4';

// Its own module: the server and the error texts both need it, and errors.ts must not import the server.
const manifest = z.object({ version: z.string() }).parse(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')));
export const VERSION = manifest.version;
