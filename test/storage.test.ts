import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NodePlatform } from '@mtcute/node';
import { LogManager } from '@mtcute/node/utils.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeSqliteStorage } from '../src/telegram/sqlite-storage.js';

/** mtcute's platform without its process-exit hooks and console output. */
class QuietPlatform extends NodePlatform {
  override beforeExit: NodePlatform['beforeExit'] = () => () => undefined;
  override log: NodePlatform['log'] = () => undefined;
}

let dir: string;
let file: string;
let opened: NodeSqliteStorage[];
let previousUmask: number;

beforeEach(() => {
  // The server sets this umask at startup; the session file must come out private under it.
  previousUmask = process.umask(0o077);
  dir = mkdtempSync(join(tmpdir(), 'tgmcp-'));
  file = join(dir, 'session.db');
  opened = [];
});
afterEach(async () => {
  for (const storage of opened) await storage.driver.destroy();
  rmSync(dir, { recursive: true, force: true });
  process.umask(previousUmask);
});

/** Opens the storage the way mtcute does: set up, then load (which runs the migrations). */
async function open(path: string): Promise<NodeSqliteStorage> {
  const storage = new NodeSqliteStorage(path);
  const platform = new QuietPlatform();
  storage.driver.setup(new LogManager(undefined, platform), platform);
  await storage.driver.load();
  opened.push(storage);
  return storage;
}

const key = (seed: number) => Uint8Array.from({ length: 256 }, (_, index) => (index * 7 + seed) % 256);

describe('session storage on node:sqlite', () => {
  it('keeps the auth key across restarts, byte for byte', async () => {
    const first = await open(file);
    first.authKeys.set(2, key(1));
    await first.driver.destroy();
    opened = [];

    const second = await open(file);
    expect(second.authKeys.get(2)).toEqual(key(1));
    expect(second.authKeys.get(4)).toBeNull();
  });

  it('forgets an auth key when it is cleared', async () => {
    const storage = await open(file);
    storage.authKeys.set(2, key(1));
    storage.authKeys.set(2, null);
    expect(storage.authKeys.get(2)).toBeNull();
  });

  it('creates the session file readable by its owner only', async () => {
    const storage = await open(file);
    storage.authKeys.set(2, key(1));
    expect(existsSync(file)).toBe(true);
    for (const path of [file, `${file}-wal`, `${file}-shm`].filter((candidate) => existsSync(candidate))) {
      expect(statSync(path).mode & 0o777, path).toBe(0o600);
    }
  });

  it('stores what mtcute writes lazily once it is saved', async () => {
    const storage = await open(file);
    storage.kv.set('self', new Uint8Array([1, 2, 3]));
    storage.driver.save();
    expect(storage.kv.get('self')).toEqual(new Uint8Array([1, 2, 3]));
    storage.kv.delete('self');
    expect(storage.kv.get('self')).toBeNull();
  });

  it('finds cached peers by id and by username', async () => {
    const storage = await open(file);
    storage.peers.store({ id: 2001, accessHash: '-5123456789012345678', isMin: false, usernames: ['alice_k', 'alice2'], updated: 1, complete: new Uint8Array([9]) });
    storage.peers.store({ id: -1004001000001, accessHash: '77', isMin: false, usernames: [], updated: 2, complete: new Uint8Array([8]) });
    storage.driver.save();

    expect(storage.peers.getById(2001)).toMatchObject({ id: 2001, accessHash: '-5123456789012345678', usernames: ['alice_k', 'alice2'], isMin: false });
    expect(storage.peers.getByUsername('alice2')).toMatchObject({ id: 2001 });
    expect(storage.peers.getById(-1004001000001)).toMatchObject({ accessHash: '77', complete: new Uint8Array([8]) });
    expect(storage.peers.getByUsername('nobody')).toBeNull();
    expect(storage.peers.getById(5)).toBeNull();
  });

  it('lets two server processes share one session file', async () => {
    const one = await open(file);
    const two = await open(file);
    one.authKeys.set(2, key(1));
    expect(two.authKeys.get(2)).toEqual(key(1));

    two.kv.set('from-two', new Uint8Array([2]));
    two.driver.save();
    one.kv.set('from-one', new Uint8Array([1]));
    one.driver.save();
    expect(one.kv.get('from-two')).toEqual(new Uint8Array([2]));
    expect(two.kv.get('from-one')).toEqual(new Uint8Array([1]));
  });

  it('rolls a failed transaction back and keeps the outer one when a nested one fails', async () => {
    const { db } = (await open(file)).driver;
    db.exec('create table t (value integer)');
    const insert = db.prepare('insert into t (value) values (?)');
    const rows = db.prepare('select value from t order by value');

    const failing = db.transaction(() => {
      insert.run(1);
      throw new Error('boom');
    });
    expect(() => failing()).toThrow('boom');
    expect(rows.all()).toEqual([]);

    db.transaction(() => {
      insert.run(2);
      expect(() => failing()).toThrow('boom');
      insert.run(3);
    })();
    expect(rows.all()).toEqual([{ value: 2 }, { value: 3 }]);
  });

  it('accepts the parameter types better-sqlite3 callers pass', async () => {
    const { db } = (await open(file)).driver;
    db.exec('create table t (a, b, c)');
    db.prepare('insert into t values (?, ?, ?)').run(undefined, true, false);
    expect(db.prepare('select a, b, c from t').get()).toEqual({ a: null, b: 1, c: 0 });
  });

  it('can be closed twice: mtcute closes it from its exit hook and again when the client is destroyed', async () => {
    const { db } = (await open(file)).driver;
    db.close();
    expect(() => db.close()).not.toThrow();
  });
});
