// Builds dist/: the server with every package it uses inside one file, so that installing it
// from npm downloads nothing else and runs no install script.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rolldown } from 'rolldown';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
const require = createRequire(import.meta.url);
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

const [, major, minor] = /^>=(\d+)\.(\d+)$/.exec(manifest.engines.node) ?? [];
if (!major) throw new Error(`engines.node is "${manifest.engines.node}": expected the form ">=22.13"`);

// Runs before anything else in the file, so that an old Node.js gets a sentence and not a stack trace.
const banner = `{
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < ${major} || (major === ${major} && minor < ${minor})) {
    console.error('${manifest.name} needs Node.js ${major}.${minor} or newer. This is ' + process.version + '.');
    process.exit(1);
  }
}`;

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist);

const warnings = [];
const bundle = await rolldown({
  input: join(root, 'src/index.ts'),
  platform: 'node',
  resolve: {
    // mtcute's own session storage loads this native addon. The server keeps the session with
    // node:sqlite (src/telegram/sqlite-storage.ts), so the addon is left out.
    alias: { 'better-sqlite3': false },
  },
  onLog: (level, log) => {
    if (level === 'warn') warnings.push(log.message);
  },
});
const { output } = await bundle.write({ file: join(dist, 'index.js'), format: 'esm', banner, codeSplitting: false });
await bundle.close();

if (warnings.length > 0) throw new Error(`The bundler warned:\n${warnings.join('\n')}`);
const [chunk] = output;
if (output.length !== 1 || chunk.type !== 'chunk') throw new Error(`Expected one file, got: ${output.map((file) => file.fileName).join(', ')}`);
// The whole point: nothing is left for npm to install.
const missing = [...chunk.imports, ...chunk.dynamicImports].filter((name) => !isBuiltin(name));
if (missing.length > 0) throw new Error(`These imports were not bundled: ${missing.join(', ')}`);
chmodSync(join(dist, chunk.fileName), 0o755);

// mtcute's crypto is WebAssembly. src/telegram/client.ts reads it from next to the bundle.
for (const file of ['mtcute.wasm', 'mtcute-simd.wasm']) {
  copyFileSync(require.resolve(`@mtcute/wasm/${file}`), join(dist, file));
  chmodSync(join(dist, file), 0o644);
}

/** The package a bundled module came from: the nearest package.json above it that has a name and a version. */
function packageOf(file) {
  for (let dir = dirname(file); dir !== dirname(dir); dir = dirname(dir)) {
    const path = join(dir, 'package.json');
    if (!existsSync(path)) continue;
    const found = JSON.parse(readFileSync(path, 'utf8'));
    if (found.name && found.version) return { dir, ...found };
  }
  throw new Error(`No package.json above ${file}`);
}

// Their licences ask that the notice travels with every copy, and a bundle is a copy.
const packages = new Map();
for (const id of chunk.moduleIds) {
  // The bundler's own helpers and the stand-in for the left-out addon are not files.
  if (!isAbsolute(id) || !id.includes(`${sep}node_modules${sep}`)) continue;
  const found = packageOf(id);
  packages.set(`${found.name}@${found.version}`, found);
}
const rule = '-'.repeat(80);
const notices = [...packages.values()]
  .sort((a, b) => a.name.localeCompare(b.name))
  .map((found) => {
    const licence = typeof found.license === 'string' ? found.license : found.license?.type;
    const file = readdirSync(found.dir).find((name) => /^(licen[cs]e|copying)/i.test(name) && statSync(join(found.dir, name)).isFile());
    if (!licence && !file) throw new Error(`${found.name} names no licence and ships no licence file`);
    const source = typeof found.repository === 'string' ? found.repository : (found.repository?.url ?? found.homepage ?? '');
    const text = file ? readFileSync(join(found.dir, file), 'utf8').trim() : `This package ships no licence file. Its package.json names the licence: ${licence}.`;
    return `${rule}\n${found.name} ${found.version}${licence ? ` (${licence})` : ''}\n${source}\n${rule}\n\n${text}\n`;
  });
writeFileSync(
  join(dist, 'THIRD_PARTY_LICENSES.txt'),
  `${manifest.name} ${manifest.version} is built into one file together with the ${packages.size} packages below, at exactly these versions.\nThe two .wasm files in this folder come from @mtcute/wasm.\n\n${notices.join('\n')}`,
);

console.log(`dist/${chunk.fileName}: ${(statSync(join(dist, chunk.fileName)).size / 1024).toFixed(0)} KB, ${packages.size} packages bundled`);
