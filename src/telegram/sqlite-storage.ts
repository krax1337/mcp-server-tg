import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import { BaseSqliteStorage, BaseSqliteStorageDriver, type ISqliteDatabase, type ISqliteStatement } from '@mtcute/node';

/**
 * mtcute session storage on Node's built-in SQLite.
 *
 * mtcute ships a better-sqlite3 driver, a native addon that needs an install script. This one
 * needs neither, so the server runs from `npm ci --ignore-scripts` and from `npx` on any platform
 * without a compiler or a prebuilt binary.
 */

/** node:sqlite rejects `undefined` and booleans, which better-sqlite3 callers sometimes pass. */
function bind(params: unknown[]): SQLInputValue[] {
  return params.map((value): SQLInputValue => {
    if (value === undefined || value === null) return null;
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'string' || value instanceof Uint8Array) return value;
    throw new TypeError(`Unsupported SQLite parameter of type ${typeof value}`);
  });
}

class Statement implements ISqliteStatement {
  constructor(private readonly statement: StatementSync) {}

  run = (...params: unknown[]): void => {
    this.statement.run(...bind(params));
  };
  get = (...params: unknown[]): unknown => this.statement.get(...bind(params));
  all = (...params: unknown[]): unknown[] => this.statement.all(...bind(params));
}

class Database implements ISqliteDatabase {
  private depth = 0;
  private open = true;

  constructor(private readonly db: DatabaseSync) {}

  prepare: ISqliteDatabase['prepare'] = (sql) => new Statement(this.db.prepare(sql));

  exec = (sql: string): void => {
    this.db.exec(sql);
  };

  /** mtcute closes the database from its exit hook and again from `destroy()`; like better-sqlite3, the second call does nothing. */
  close = (): void => {
    if (!this.open) return;
    this.open = false;
    this.db.close();
  };

  /**
   * better-sqlite3 semantics: the returned function runs `fn` in a transaction, nested calls
   * become savepoints. `BEGIN IMMEDIATE` takes the write lock up front, so two server
   * processes sharing one session wait for each other instead of failing mid-transaction.
   */
  transaction: ISqliteDatabase['transaction'] = (fn) => {
    const wrapped = (...args: unknown[]): unknown => {
      const nested = this.depth > 0;
      const savepoint = `mcp_sp_${this.depth}`;
      this.db.exec(nested ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
      this.depth++;
      try {
        const result: unknown = fn(...args);
        this.db.exec(nested ? `RELEASE ${savepoint}` : 'COMMIT');
        return result;
      } catch (error) {
        this.db.exec(nested ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : 'ROLLBACK');
        throw error;
      } finally {
        this.depth--;
      }
    };
    // mtcute types the wrapper as the wrapped function itself; it has the same call signature.
    return wrapped as unknown as typeof fn;
  };
}

class NodeSqliteDriver extends BaseSqliteStorageDriver {
  constructor(private readonly filename: string) {
    super();
  }

  override _createDatabase(): ISqliteDatabase {
    // Asked for here and not imported at the top: on a Node.js too old to have node:sqlite, an
    // import would fail before the version check in the built file could say what is wrong.
    const sqlite = process.getBuiltinModule('node:sqlite');
    const db = new sqlite.DatabaseSync(this.filename);
    // Several agent sessions may run one server process each over the same session file.
    db.exec('PRAGMA busy_timeout = 5000');
    if (this.filename !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    return new Database(db);
  }
}

/** Session storage backed by a SQLite file (or `:memory:`). The file holds the account's auth key. */
export class NodeSqliteStorage extends BaseSqliteStorage {
  constructor(readonly filename: string) {
    super(new NodeSqliteDriver(filename));
  }
}
