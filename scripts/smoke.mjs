// Checks the package the way a user gets it: packed by npm, installed by npm into an empty
// folder, and started through the command npm puts on the PATH. `npm run smoke` builds first.
// Nothing here reaches Telegram. `--keep <folder>` leaves the checked file there, so that a
// release uploads the very file that passed.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const work = mkdtempSync(join(tmpdir(), 'mcp-server-tg-smoke-'));
const { values: options } = parseArgs({ options: { keep: { type: 'string' } } });
const installed = join(work, 'install', 'node_modules');
// The link npm makes for `bin`: starting it needs the first line of the file and its mode to be right.
const bin = join(installed, '.bin', manifest.name);
// The server refuses TELEGRAM_* variables it does not know, so nothing of the caller's environment is passed on.
const base = { PATH: process.env.PATH, HOME: join(work, 'home'), TELEGRAM_MCP_HOME: join(work, 'profiles') };

/** Starts the server on stdio and speaks just enough MCP to ask it things. */
function start(env) {
  const child = spawn(bin, [], { env: { ...base, ...env } });
  let out = '';
  let err = '';
  let waiting = [];
  const exited = Promise.withResolvers();
  child.on('exit', (code) => exited.resolve(code));
  const settle = () => {
    waiting = waiting.filter((wait) => !wait());
  };
  child.stdout.setEncoding('utf8').on('data', (text) => {
    out += text;
    settle();
  });
  child.stderr.setEncoding('utf8').on('data', (text) => {
    err += text;
    settle();
  });
  /** Resolves with the first value `look` returns that is not undefined. */
  const until = (what, look) => {
    const { promise, resolve, reject } = Promise.withResolvers();
    // Not a reason to stay alive: a request nobody waits for any more must not hold the script open.
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${what}.\nstdout: ${out}\nstderr: ${err}`)), 15_000).unref();
    waiting.push(() => {
      const found = look();
      if (found === undefined) return false;
      clearTimeout(timer);
      resolve(found);
      return true;
    });
    settle();
    return promise;
  };
  const answers = () =>
    out
      .slice(0, out.lastIndexOf('\n') + 1)
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  let last = 0;
  const request = (method, params = {}) => {
    const id = ++last;
    send({ id, method, params });
    return until(`the answer to ${method}`, () => answers().find((message) => message.id === id)?.result);
  };
  return {
    request,
    until,
    stderr: () => err,
    answers,
    async open() {
      await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } });
      send({ method: 'notifications/initialized' });
    },
    close: () => child.kill(),
    /** What a client does when it goes away: it closes its end. Resolves with the server's exit code. */
    hangUp: () => {
      child.stdin.end();
      return Promise.race([exited.promise, sleep(6000, 'still running', { ref: false })]);
    },
  };
}

try {
  // 1. What npm would upload: exactly these files.
  const packed = spawnSync('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', work], { cwd: root, encoding: 'utf8' });
  assert.equal(packed.status, 0, packed.stderr);
  const [tarball] = JSON.parse(packed.stdout);
  assert.deepEqual(
    tarball.files.map((file) => file.path).sort(),
    ['LICENSE', 'README.md', 'dist/THIRD_PARTY_LICENSES.txt', 'dist/index.js', 'dist/mtcute-simd.wasm', 'dist/mtcute.wasm', 'package.json'],
    'the files in the package',
  );

  // 2. npm installs it into an empty folder: one package, nothing fetched, no script run.
  const install = spawnSync(
    'npm',
    ['install', '--ignore-scripts', '--offline', '--no-audit', '--no-fund', '--cache', join(work, 'cache'), '--prefix', join(work, 'install'), join(work, tarball.filename)],
    { encoding: 'utf8', env: base },
  );
  assert.equal(install.status, 0, install.stderr);
  assert.deepEqual(
    readdirSync(installed).filter((name) => !name.startsWith('.')),
    [manifest.name],
    'what npm installed',
  );
  const program = join(installed, manifest.name, 'dist');
  assert.equal(readFileSync(join(program, 'index.js'), 'utf8').split('\n', 1)[0], '#!/usr/bin/env node', 'the first line of the program');
  // The client loads only one of the two on a given machine, so both are compared with mtcute's own.
  const require = createRequire(import.meta.url);
  for (const file of ['mtcute.wasm', 'mtcute-simd.wasm']) {
    assert.ok(readFileSync(join(program, file)).equals(readFileSync(require.resolve(`@mtcute/wasm/${file}`))), `${file} is not the file from @mtcute/wasm`);
  }

  // 3. It runs with nothing next to it.
  const run = (...args) => spawnSync(bin, args, { encoding: 'utf8', env: base });
  assert.equal(run('--version').stdout.trim(), manifest.version, 'the version it prints');
  const help = run('--help').stdout;
  assert.match(help, /TELEGRAM_ALLOW/, 'the help text');
  assert.deepEqual(help.split('\n').filter((line) => line.length > 100), [], 'help lines wider than 100 columns');

  // The version is written in three more places, and a release has to change them all.
  const server = JSON.parse(readFileSync(join(root, 'server.json'), 'utf8'));
  assert.deepEqual([server.version, server.packages[0].version], [manifest.version, manifest.version], 'the versions in server.json');
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  // The install buttons carry the command inside their links: Cursor's in base64, VS Code's percent-encoded.
  const cursor = /cursor\.com\/[^)\s]*[?&]config=([A-Za-z0-9+/=]+)/.exec(readme)?.[1] ?? '';
  const vscode = /vscode\.dev\/[^)\s]*[?&]config=([^)\s&]+)/.exec(readme)?.[1] ?? '';
  const spelled = [readme, Buffer.from(cursor, 'base64').toString('utf8'), decodeURIComponent(vscode)].join('\n');
  const pinned = new Set([...spelled.matchAll(/mcp-server-tg@(\d+\.\d+\.\d+)/g)].map((match) => match[1]));
  assert.deepEqual([...pinned], [manifest.version], 'the versions the README tells people to install');

  // 4. It speaks MCP: read-only by default, and it says how to log in.
  const plain = start({});
  await plain.open();
  const names = (await plain.request('tools/list')).tools.map((tool) => tool.name);
  assert.ok(names.includes('get_me') && !names.includes('send_message'), `read-only tools, got: ${names.join(', ')}`);
  const refused = await plain.request('tools/call', { name: 'get_me', arguments: {} });
  assert.ok(refused.isError && /login/.test(refused.content[0].text), 'a tool without credentials explains the login');
  // The client going away ends the server, so no process is left behind.
  assert.equal(await plain.hangUp(), 0, 'the exit code after the client closed its end');

  const sending = start({ TELEGRAM_ALLOW: 'send' });
  await sending.open();
  assert.ok((await sending.request('tools/list')).tools.some((tool) => tool.name === 'send_message'), 'a capability adds its tool');
  sending.close();

  // 5. The Telegram client starts: session storage, the WebAssembly crypto and the transport all load.
  // A made-up profile that says "logged in" and a proxy on a closed local port, so the first
  // connection attempt is refused on this machine and nothing leaves it.
  const profile = join(base.TELEGRAM_MCP_HOME, 'default');
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  writeFileSync(join(profile, 'session.db'), '', { mode: 0o600 });
  const account = { id: 1, name: 'Smoke', username: null, loggedInAt: new Date().toISOString() };
  writeFileSync(join(profile, 'profile.json'), JSON.stringify({ apiId: 1, apiHash: '0'.repeat(32), account }), { mode: 0o600 });
  const offline = start({ TELEGRAM_PROXY: 'socks5://127.0.0.1:1' });
  await offline.open();
  offline.request('tools/call', { name: 'get_me', arguments: {} }).catch(() => undefined);
  const reached = await offline.until('the client to try the network', () => {
    if (offline.stderr().includes('ECONNREFUSED 127.0.0.1:1')) return 'network';
    // An answer before any connection attempt means the client failed to start.
    return offline.answers().some((message) => message.id === 2) ? 'answer' : undefined;
  });
  assert.equal(reached, 'network', `the client did not start:\n${JSON.stringify(offline.answers().at(-1))}\n${offline.stderr()}`);
  offline.close();

  if (options.keep) {
    mkdirSync(options.keep, { recursive: true });
    copyFileSync(join(work, tarball.filename), join(options.keep, tarball.filename));
  }
  console.log(`smoke ok: ${tarball.files.length} files, ${(tarball.size / 1024).toFixed(0)} KB packed, ${names.length} read tools, client starts offline`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
