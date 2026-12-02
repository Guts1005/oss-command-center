import Database from 'better-sqlite3';
import pg from 'pg';
import path from 'path';
import { AsyncLocalStorage } from 'async_hooks';

// Parse Postgres BIGINT (OID 20) as JS number and NUMERIC/DECIMAL (OID 1700) as float
// so SUM(...), COUNT(*) and numeric aggregates match SQLite behavior seamlessly.
pg.types.setTypeParser(20, (val: string) => parseInt(val, 10));
pg.types.setTypeParser(1700, (val: string) => parseFloat(val));

export interface RunResult {
  changes: number;
  lastInsertRowid?: number | bigint;
}

export interface PreparedStatement {
  run: (...params: any[]) => Promise<RunResult>;
  get: <T = any>(...params: any[]) => Promise<T | undefined>;
  all: <T = any>(...params: any[]) => Promise<T[]>;
}

export interface DatabaseAdapter {
  prepare: (sql: string) => PreparedStatement;
  exec: (sql: string) => Promise<void>;
  pragma: (statement: string) => any;
  close: () => Promise<void>;
}

/**
 * Converts SQLite positional `?` parameters into PostgreSQL `$1, $2, ...` parameters
 * while preserving question marks inside string literals, quoted identifiers, and SQL comments.
 */
export function convertSqlitePlaceholdersToPostgres(sql: string): string {
  let out = '';
  let paramIndex = 1;
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = i + 1 < sql.length ? sql[i + 1] : '';

    if (inLineComment) {
      out += ch;
      if (ch === '\n') inLineComment = false;
      continue;
    }

    if (inBlockComment) {
      out += ch;
      if (ch === '*' && next === '/') {
        out += '/';
        i++;
        inBlockComment = false;
      }
      continue;
    }

    if (inSingleQuote) {
      out += ch;
      if (ch === "'" && next === "'") {
        out += "'";
        i++;
      } else if (ch === "'") {
        inSingleQuote = false;
      }
      continue;
    }

    if (inDoubleQuote) {
      out += ch;
      if (ch === '"' && next === '"') {
        out += '"';
        i++;
      } else if (ch === '"') {
        inDoubleQuote = false;
      }
      continue;
    }

    if (ch === '-' && next === '-') {
      inLineComment = true;
      out += '--';
      i++;
      continue;
    }

    if (ch === '/' && next === '*') {
      inBlockComment = true;
      out += '/*';
      i++;
      continue;
    }

    if (ch === "'") {
      inSingleQuote = true;
      out += ch;
      continue;
    }

    if (ch === '"') {
      inDoubleQuote = true;
      out += ch;
      continue;
    }

    if (ch === '?') {
      out += `$${paramIndex++}`;
      continue;
    }

    out += ch;
  }

  return out;
}

const txContext = new AsyncLocalStorage<pg.PoolClient | 'sqlite-tx'>();

export function createPgBackedDatabase(pool: Pick<pg.Pool, 'query' | 'connect' | 'end'>): {
  db: DatabaseAdapter;
  getCachedStatement: (sql: string) => PreparedStatement;
  runInTransaction: <T>(fn: () => Promise<T> | T) => Promise<T>;
} {
  const stmtCache = new Map<string, PreparedStatement>();

  const runQuery = async (sql: string, params: any[]) => {
    const activeClient = txContext.getStore();
    const pgSql = convertSqlitePlaceholdersToPostgres(sql);
    if (activeClient && activeClient !== 'sqlite-tx') {
      return activeClient.query(pgSql, params);
    }
    return pool.query(pgSql, params);
  };

  const prepare = (sql: string): PreparedStatement => ({
    run: async (...params: any[]): Promise<RunResult> => {
      const result = await runQuery(sql, params);
      return { changes: result.rowCount ?? 0 };
    },
    get: async <T = any>(...params: any[]): Promise<T | undefined> => {
      const result = await runQuery(sql, params);
      return (result.rows[0] as T | undefined) ?? undefined;
    },
    all: async <T = any>(...params: any[]): Promise<T[]> => {
      const result = await runQuery(sql, params);
      return result.rows as T[];
    },
  });

  const adapter: DatabaseAdapter = {
    prepare,
    exec: async (sql: string): Promise<void> => {
      const activeClient = txContext.getStore();
      if (activeClient && activeClient !== 'sqlite-tx') {
        await activeClient.query(sql);
      } else {
        await pool.query(sql);
      }
    },
    pragma: () => undefined,
    close: async (): Promise<void> => {
      await pool.end();
    },
  };

  const getCachedStatement = (sql: string): PreparedStatement => {
    let stmt = stmtCache.get(sql);
    if (!stmt) {
      stmt = prepare(sql);
      stmtCache.set(sql, stmt);
    }
    return stmt;
  };

  const runInTransaction = async <T>(fn: () => Promise<T> | T): Promise<T> => {
    const existing = txContext.getStore();
    if (existing && existing !== 'sqlite-tx') {
      return fn();
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await txContext.run(client, () => fn());
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Ignore secondary rollback error
      }
      throw err;
    } finally {
      client.release();
    }
  };

  return { db: adapter, getCachedStatement, runInTransaction };
}

function createSqliteBackedDatabase(sqlite: Database.Database): {
  db: DatabaseAdapter;
  getCachedStatement: (sql: string) => PreparedStatement;
  runInTransaction: <T>(fn: () => Promise<T> | T) => Promise<T>;
} {
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');
  sqlite.pragma('synchronous = NORMAL');
  sqlite.pragma('cache_size = -64000');

  const rawStmtCache = new Map<string, Database.Statement>();
  let sqliteTxTail: Promise<void> = Promise.resolve();

  const getRawStatement = (sql: string) => {
    let stmt = rawStmtCache.get(sql);
    if (!stmt) {
      stmt = sqlite.prepare(sql);
      rawStmtCache.set(sql, stmt);
    }
    return stmt;
  };

  const wrapPrepared = (stmt: Database.Statement): PreparedStatement => ({
    run: async (...params: any[]): Promise<RunResult> => {
      const info = stmt.run(...params);
      return { changes: info.changes, lastInsertRowid: info.lastInsertRowid };
    },
    get: async <T = any>(...params: any[]): Promise<T | undefined> => {
      return stmt.get(...params) as T | undefined;
    },
    all: async <T = any>(...params: any[]): Promise<T[]> => {
      return stmt.all(...params) as T[];
    },
  });

  const adapter: DatabaseAdapter = {
    prepare: (sql: string) => wrapPrepared(sqlite.prepare(sql)),
    exec: async (sql: string) => {
      sqlite.exec(sql);
    },
    pragma: (statement: string) => sqlite.pragma(statement),
    close: async () => {
      try {
        sqlite.pragma('wal_checkpoint(TRUNCATE)');
      } catch {
        // Ignore checkpoint error on :memory: or closing db
      }
      sqlite.close();
    },
  };

  const getCachedStatement = (sql: string): PreparedStatement => {
    return wrapPrepared(getRawStatement(sql));
  };

  const runInTransaction = async <T>(fn: () => Promise<T> | T): Promise<T> => {
    if (txContext.getStore() === 'sqlite-tx') {
      return fn();
    }

    let releaseLock!: () => void;
    const prev = sqliteTxTail;
    sqliteTxTail = new Promise<void>(resolve => {
      releaseLock = resolve;
    });
    await prev;

    try {
      sqlite.exec('BEGIN IMMEDIATE');
      const result = await txContext.run('sqlite-tx', () => fn());
      sqlite.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        sqlite.exec('ROLLBACK');
      } catch {
        // Ignore secondary rollback error
      }
      throw err;
    } finally {
      releaseLock();
    }
  };

  return { db: adapter, getCachedStatement, runInTransaction };
}

const rawDatabaseUrl = process.env.DATABASE_URL?.trim();
const usePostgres = Boolean(rawDatabaseUrl && /^postgres(ql)?:\/\//i.test(rawDatabaseUrl));

let activePool: pg.Pool | null = null;
let activeBackend: ReturnType<typeof createPgBackedDatabase>;

if (usePostgres && rawDatabaseUrl) {
  const isLocalHost = /@(localhost|127\.0\.0\.1)(:|\/)/i.test(rawDatabaseUrl);
  const sslDisabled = process.env.PGSSLMODE === 'disable' || (isLocalHost && process.env.PGSSLMODE !== 'require');

  activePool = new pg.Pool({
    connectionString: rawDatabaseUrl,
    ssl: sslDisabled ? false : { rejectUnauthorized: false },
    max: Number(process.env.PG_POOL_MAX || 10),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 15000,
  });

  activePool.on('error', (err) => {
    console.error('[PostgreSQL Pool Error]:', err.message || err);
  });

  activeBackend = createPgBackedDatabase(activePool);
} else {
  const dbPath = process.env.DB_PATH
    ? (process.env.DB_PATH === ':memory:' ? ':memory:' : path.resolve(process.cwd(), process.env.DB_PATH))
    : path.resolve(process.cwd(), 'contributions.db');
  const sqlite = new Database(dbPath);
  activeBackend = createSqliteBackedDatabase(sqlite);
}

export const db: DatabaseAdapter = activeBackend.db;
export const getCachedStatement = activeBackend.getCachedStatement;
export const runInTransaction = activeBackend.runInTransaction;

export function isPostgres(): boolean {
  return usePostgres;
}

let initPromise: Promise<void> | null = null;

async function getTableColumns(tableName: string): Promise<Set<string>> {
  if (usePostgres) {
    const rows = await db
      .prepare(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ?`
      )
      .all<{ column_name: string }>(tableName);
    return new Set(rows.map(r => r.column_name));
  }
  const rows = await db.prepare(`PRAGMA table_info(${tableName})`).all<{ name: string }>();
  return new Set(rows.map(r => r.name));
}

async function runSchemaInit(): Promise<void> {
  // 1. Core auth, session, OAuth, recovery, integrations, settings, contributions, notes
  await db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      display_name TEXT,
      avatar_url TEXT,
      github_id TEXT,
      gitlab_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_github_id ON users(github_id) WHERE github_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_gitlab_id ON users(gitlab_id) WHERE gitlab_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS oauth_states (
      state TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      redirect_url TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_oauth_states_expires ON oauth_states(expires_at);

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL,
      ip_hash TEXT,
      user_agent TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT UNIQUE NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_pwd_reset_user ON password_reset_tokens(user_id);
    CREATE INDEX IF NOT EXISTS idx_pwd_reset_expires ON password_reset_tokens(expires_at);

    CREATE TABLE IF NOT EXISTS user_recovery_codes (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      code_hash TEXT NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_recovery_codes_user ON user_recovery_codes(user_id);

    CREATE TABLE IF NOT EXISTS user_integrations (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      platform TEXT NOT NULL,
      username TEXT NOT NULL,
      host TEXT NOT NULL DEFAULT 'https://gitlab.com',
      encrypted_token TEXT,
      token_iv TEXT,
      token_auth_tag TEXT,
      last_synced_at TEXT,
      sync_status TEXT DEFAULT 'idle',
      sync_error TEXT,
      created_at TEXT NOT NULL,
      UNIQUE(user_id, platform, host)
    );
    CREATE INDEX IF NOT EXISTS idx_integrations_user ON user_integrations(user_id);

    CREATE TABLE IF NOT EXISTS user_settings (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      audio_chime_enabled INTEGER NOT NULL DEFAULT 1,
      sync_cadence_minutes INTEGER NOT NULL DEFAULT 30,
      webhook_url TEXT,
      webhook_secret TEXT,
      webhook_events TEXT NOT NULL DEFAULT '["action_needed","review","merged"]',
      slack_webhook_url TEXT,
      discord_webhook_url TEXT,
      n8n_webhook_url TEXT,
      n8n_webhook_secret TEXT,
      background_sync_enabled INTEGER NOT NULL DEFAULT 1,
      email_digest_enabled INTEGER NOT NULL DEFAULT 0,
      email_digest_cadence TEXT NOT NULL DEFAULT 'weekly',
      email_digest_address TEXT,
      last_email_digest_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  // Migrate user_settings for pre-existing databases
  const existingSettingsCols = await getTableColumns('user_settings');
  const settingsColumnMigrations: Array<[string, string]> = [
    ['slack_webhook_url', 'TEXT'],
    ['discord_webhook_url', 'TEXT'],
    ['n8n_webhook_url', 'TEXT'],
    ['n8n_webhook_secret', 'TEXT'],
    ['background_sync_enabled', 'INTEGER NOT NULL DEFAULT 1'],
    ['email_digest_enabled', 'INTEGER NOT NULL DEFAULT 0'],
    ['email_digest_cadence', "TEXT NOT NULL DEFAULT 'weekly'"],
    ['email_digest_address', 'TEXT'],
    ['last_email_digest_at', 'TEXT'],
  ];
  for (const [colName, colDef] of settingsColumnMigrations) {
    if (!existingSettingsCols.has(colName)) {
      await db.exec(`ALTER TABLE user_settings ADD COLUMN ${colName} ${colDef};`);
    }
  }

  // Migrate users table for pre-existing databases
  const existingUsersCols = await getTableColumns('users');
  if (!existingUsersCols.has('github_id')) {
    await db.exec(`
      ALTER TABLE users ADD COLUMN github_id TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_users_github_id ON users(github_id) WHERE github_id IS NOT NULL;
    `);
  }
  if (!existingUsersCols.has('gitlab_id')) {
    await db.exec(`
      ALTER TABLE users ADD COLUMN gitlab_id TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_users_gitlab_id ON users(gitlab_id) WHERE gitlab_id IS NOT NULL;
    `);
  }

  // Check if legacy single-tenant SQLite table needs multi-tenant rebuild
  const existingContribCols = await getTableColumns('contributions');
  if (existingContribCols.size > 0 && !existingContribCols.has('user_id')) {
    console.log('[DB Migration] Migrating legacy schema to secure multi-tenant schema...');
    await db.exec(`
      DROP TABLE IF EXISTS contributions;
      DROP TABLE IF EXISTS activity_events;
    `);
  }

  await db.exec(`
    CREATE TABLE IF NOT EXISTS contributions (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      platform TEXT NOT NULL,
      repo TEXT NOT NULL,
      number INTEGER NOT NULL,
      title TEXT NOT NULL,
      type TEXT NOT NULL,
      url TEXT NOT NULL,
      author TEXT NOT NULL,
      status TEXT NOT NULL,
      action_needed TEXT NOT NULL DEFAULT 'none',
      difficulty TEXT DEFAULT 'medium',
      bounty_amount TEXT,
      created_at TEXT NOT NULL,
      last_activity_at TEXT NOT NULL,
      last_viewed_at TEXT,
      last_synced_at TEXT NOT NULL,
      unread INTEGER NOT NULL DEFAULT 1,
      notes TEXT,
      PRIMARY KEY (user_id, id)
    );

    CREATE TABLE IF NOT EXISTS activity_events (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      contribution_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      actor_avatar TEXT,
      type TEXT NOT NULL,
      review_state TEXT,
      body_excerpt TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_contrib_user_status ON contributions(user_id, status);
    CREATE INDEX IF NOT EXISTS idx_contrib_user_action ON contributions(user_id, action_needed);
    CREATE INDEX IF NOT EXISTS idx_contrib_user_activity ON contributions(user_id, last_activity_at);
    CREATE INDEX IF NOT EXISTS idx_events_user_contrib ON activity_events(user_id, contribution_id);

    CREATE TABLE IF NOT EXISTS sync_meta (
      key TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS developer_notes (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      content TEXT NOT NULL,
      target_date TEXT,
      is_completed INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_dev_notes_user ON developer_notes(user_id);
    CREATE INDEX IF NOT EXISTS idx_dev_notes_date ON developer_notes(target_date);
  `);

  // Clean up any legacy default-local-user artifacts on startup to guarantee zero data leakage
  try {
    await db.prepare("DELETE FROM contributions WHERE user_id = 'default-local-user'").run();
    await db.prepare("DELETE FROM activity_events WHERE user_id = 'default-local-user'").run();
    await db.prepare("DELETE FROM user_integrations WHERE user_id = 'default-local-user'").run();
    await db.prepare("DELETE FROM user_settings WHERE user_id = 'default-local-user'").run();
    await db.prepare("DELETE FROM sessions WHERE user_id = 'default-local-user'").run();
    await db.prepare("DELETE FROM users WHERE id = 'default-local-user'").run();
  } catch {
    // Ignore cleanup failures
  }

  // Reset any orphaned 'syncing' status on startup to avoid permanent zombie states
  await db.prepare("UPDATE user_integrations SET sync_status = 'idle' WHERE sync_status = 'syncing'").run();
}

export function initDatabase(): Promise<void> {
  if (!initPromise) {
    initPromise = runSchemaInit().catch(err => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

export async function closeDatabase(): Promise<void> {
  initPromise = null;
  await db.close();
}

export interface UserRecord {
  id: string;
  email: string;
  password_hash: string;
  display_name?: string | null;
  avatar_url?: string | null;
  github_id?: string | null;
  gitlab_id?: string | null;
  created_at: string;
  updated_at: string;
}

export interface UserIntegrationRecord {
  id: string;
  user_id: string;
  platform: 'github' | 'gitlab';
  username: string;
  host: string;
  encrypted_token?: string | null;
  token_iv?: string | null;
  token_auth_tag?: string | null;
  last_synced_at?: string | null;
  sync_status: 'idle' | 'syncing' | 'success' | 'failed';
  sync_error?: string | null;
  created_at: string;
}

export interface ContributionRecord {
  user_id: string;
  id: string;
  platform: 'github' | 'gitlab';
  repo: string;
  number: number;
  title: string;
  type: 'pr' | 'issue';
  url: string;
  author: string;
  status: string;
  action_needed: 'reply' | 'push-changes' | 'none';
  difficulty?: string;
  bounty_amount?: string;
  created_at: string;
  last_activity_at: string;
  last_viewed_at?: string | null;
  last_synced_at: string;
  unread: number;
  notes?: string | null;
}

export interface ActivityEventRecord {
  id: string;
  user_id: string;
  contribution_id: string;
  actor: string;
  actor_avatar?: string | null;
  type: 'comment' | 'review' | 'commit' | 'status-change';
  review_state?: string | null;
  body_excerpt?: string | null;
  created_at: string;
}

export interface UserSettingsRecord {
  user_id: string;
  audio_chime_enabled: number;
  sync_cadence_minutes: number;
  webhook_url?: string | null;
  webhook_secret?: string | null;
  webhook_events: string;
  slack_webhook_url?: string | null;
  discord_webhook_url?: string | null;
  n8n_webhook_url?: string | null;
  n8n_webhook_secret?: string | null;
  background_sync_enabled: number;
  email_digest_enabled?: number;
  email_digest_cadence?: string;
  email_digest_address?: string | null;
  last_email_digest_at?: string | null;
  created_at: string;
  updated_at: string;
}
