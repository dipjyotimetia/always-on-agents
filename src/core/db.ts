import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { errorMessage } from "../util/errors.js";
import { isDamaged, needsSchema, SCHEMA_VERSION } from "./schema-version.js";

/** The whole schema, created once in an empty database. Raise SCHEMA_VERSION when it changes. */
const SCHEMA = `
CREATE TABLE schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  inbox_id TEXT NOT NULL DEFAULT 'default',
  source TEXT NOT NULL,
  source_id TEXT NOT NULL,
  session_key TEXT,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','running','done','failed','dead')),
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  next_attempt_at TEXT,
  last_error TEXT,
  trace_parent TEXT,
  outage_attempts INTEGER NOT NULL DEFAULT 0,
  -- The routine this event started, and when that run is due (its hourly limit can put it later).
  routine TEXT,
  routine_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (inbox_id, source, source_id)
);

CREATE INDEX idx_events_pending
  ON events (inbox_id, status, COALESCE(next_attempt_at, created_at));

CREATE INDEX idx_events_routine ON events (routine, routine_at) WHERE routine IS NOT NULL;

CREATE TABLE timers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  inbox_id TEXT NOT NULL DEFAULT 'default',
  kind TEXT NOT NULL CHECK (kind IN ('followup','schedule')),
  due_at TEXT NOT NULL,
  every_s INTEGER,
  cron TEXT,
  session_key TEXT,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','done','cancelled')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX idx_timers_due
  ON timers (status, due_at);

-- A routine runs on a timer, or on inbox events that match its trigger. Only the
-- second kind uses this status; a timer has its own.
CREATE TABLE routines (
  name TEXT PRIMARY KEY,
  instruction TEXT NOT NULL,
  agent TEXT,
  skill TEXT,
  timer_id INTEGER UNIQUE REFERENCES timers(id),
  trigger_json TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','cancelled')),
  CHECK ((timer_id IS NULL) <> (trigger_json IS NULL))
);

CREATE TABLE outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  inbox_id TEXT NOT NULL DEFAULT 'default',
  channel TEXT NOT NULL DEFAULT 'log',
  body TEXT NOT NULL,
  meta TEXT NOT NULL DEFAULT '{}',
  idempotency_key TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','sending','sent','failed','suppressed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  sent_at TEXT,
  UNIQUE (inbox_id, idempotency_key)
);

CREATE INDEX idx_outbox_pending
  ON outbox (status, created_at);

CREATE TABLE leases (
  inbox_id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  fence INTEGER NOT NULL DEFAULT 1,
  heartbeat_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE deferred_calls (
  id TEXT PRIMARY KEY,
  inbox_id TEXT NOT NULL DEFAULT 'default',
  session_key TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  arguments_json TEXT NOT NULL,
  trace_parent TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','approved','denied','expired','executed','failed')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at TEXT NOT NULL,
  resolved_at TEXT,
  resolved_by TEXT,
  executed_at TEXT,
  result_json TEXT
);

CREATE TABLE deferred_execution_attempts (
  deferred_id TEXT PRIMARY KEY REFERENCES deferred_calls(id)
);

CREATE TABLE sessions (
  session_key TEXT PRIMARY KEY,
  inbox_id TEXT NOT NULL DEFAULT 'default',
  transcript_json TEXT NOT NULL DEFAULT '[]',
  compact_summary TEXT,
  sdk_session_id TEXT,
  sdk_cost_total REAL NOT NULL DEFAULT 0,
  sdk_tokens_total TEXT NOT NULL DEFAULT '{}',
  tainted INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open','closed')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Workspace files that an untrusted session wrote, by their path in the workspace.
CREATE TABLE untrusted_files (
  path TEXT PRIMARY KEY,
  session_key TEXT NOT NULL,
  written_at TEXT NOT NULL
);

CREATE TABLE run_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  inbox_id TEXT NOT NULL,
  session_key TEXT,
  event_ids TEXT NOT NULL,
  outcome TEXT NOT NULL,
  silence_reason TEXT,
  tokens_in INTEGER,
  tokens_out INTEGER,
  cost_usd REAL,
  agent TEXT,
  trace_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- The control UI looks runs, events and approvals up by session.
CREATE INDEX idx_run_log_session ON run_log(session_key, id);
CREATE INDEX idx_events_session ON events(session_key, id);
CREATE INDEX idx_deferred_session ON deferred_calls(session_key, status);

CREATE TABLE daily_budget (
  day TEXT NOT NULL,
  inbox_id TEXT NOT NULL,
  runs INTEGER NOT NULL DEFAULT 0,
  tokens INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, inbox_id)
);

CREATE TABLE tool_idempotency (
  key TEXT PRIMARY KEY,
  tool_name TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Every request to use a secret and what came of it. Values are never stored.
CREATE TABLE secret_access (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  secret TEXT NOT NULL,
  inbox_id TEXT NOT NULL,
  session_key TEXT NOT NULL,
  tool TEXT NOT NULL,
  target TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('requested','denied','used','failed')),
  deferred_id TEXT,
  detail TEXT
);

-- Signed-in browsers and CLIs; only a digest of each token is stored.
CREATE TABLE operator_sessions (
  digest TEXT PRIMARY KEY,
  credential TEXT NOT NULL,
  client TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE rate_limits (
  bucket TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE mcp_servers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  url TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  auth_type TEXT NOT NULL CHECK (auth_type IN
    ('none','bearer','header','oauth','client_credentials','private_key_jwt','enterprise')),
  header_name TEXT NOT NULL DEFAULT '',
  client_id TEXT NOT NULL DEFAULT '',
  scopes TEXT NOT NULL DEFAULT '',
  issuer TEXT NOT NULL DEFAULT '',
  idp_issuer TEXT NOT NULL DEFAULT '',
  idp_client_id TEXT NOT NULL DEFAULT '',
  algorithm TEXT NOT NULL DEFAULT 'RS256' CHECK (algorithm IN
    ('RS256','RS384','RS512','PS256','PS384','PS512','ES256','ES384','ES512')),
  approval TEXT NOT NULL DEFAULT 'writes' CHECK (approval IN ('always','writes','never')),
  log_level TEXT NOT NULL DEFAULT '',
  features_json TEXT NOT NULL,
  capabilities_json TEXT NOT NULL,
  roots_json TEXT NOT NULL,
  discovered_json TEXT,
  last_error TEXT,
  last_checked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE mcp_secrets (
  server_id TEXT PRIMARY KEY REFERENCES mcp_servers(id) ON DELETE CASCADE,
  secrets_json TEXT NOT NULL
);

CREATE TABLE mcp_tokens (
  server_id TEXT PRIMARY KEY REFERENCES mcp_servers(id) ON DELETE CASCADE,
  access_token TEXT NOT NULL,
  refresh_token TEXT,
  expires_at TEXT,
  scope TEXT NOT NULL DEFAULT '',
  issuer TEXT NOT NULL
);

CREATE TABLE mcp_auth_state (
  server_id TEXT PRIMARY KEY REFERENCES mcp_servers(id) ON DELETE CASCADE,
  tokens_json TEXT,
  discovery_json TEXT,
  verifier TEXT,
  oauth_state TEXT,
  redirect_uri TEXT,
  -- The client an authorization server registered for this runtime, and the scopes a call was refused for.
  client_json TEXT,
  wanted_scope TEXT,
  -- Enterprise-managed authorization: the company sign-in that other tokens are made from.
  idp_tokens_json TEXT
);

CREATE TABLE mcp_elicitations (
  id TEXT PRIMARY KEY,
  server_id TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  inbox_id TEXT NOT NULL,
  session_key TEXT NOT NULL,
  method TEXT NOT NULL,
  params_json TEXT NOT NULL,
  manual_json TEXT NOT NULL,
  auto_json TEXT NOT NULL,
  request_state TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','submitting','done','failed')),
  error TEXT,
  result_json TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX idx_mcp_elicitations_pending
  ON mcp_elicitations (status, created_at);

-- Append-only spend ledger. Amounts are integer micro-USD (1e-6 USD).
CREATE TABLE wallet_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('fund','debit','hold','release','commit','transfer_in','transfer_out')),
  amount INTEGER NOT NULL CHECK (amount > 0),
  idempotency_key TEXT NOT NULL,
  hold_id INTEGER REFERENCES wallet_entries(id),
  reason TEXT NOT NULL,
  actor TEXT NOT NULL CHECK (actor IN ('operator','runtime','approval','tool')),
  expires_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (account_id, idempotency_key)
);

CREATE INDEX idx_wallet_account ON wallet_entries (account_id, id);
CREATE INDEX idx_wallet_hold ON wallet_entries (hold_id);
CREATE INDEX idx_wallet_hold_expiry ON wallet_entries (kind, expires_at);

-- Sealed secret values. The catalog (secrets.json) decides where a vault: name may be used.
CREATE TABLE vault_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  inbox_id TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('secret','note')),
  label TEXT NOT NULL,
  version INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active','retired','replaced')),
  ciphertext TEXT NOT NULL,
  nonce TEXT NOT NULL,
  tag TEXT NOT NULL,
  key_id TEXT NOT NULL,
  expires_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (inbox_id, name, version)
);

CREATE INDEX idx_vault_name ON vault_entries (inbox_id, name, version);

-- Unsolicited suggestions sent through offer_help. The outreach budget is computed from these rows.
CREATE TABLE offers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  inbox_id TEXT NOT NULL DEFAULT 'default',
  topic TEXT NOT NULL,
  message TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'sent'
    CHECK (status IN ('sent','accepted','declined','reopened')),
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE INDEX idx_offers_created ON offers (inbox_id, created_at);
CREATE INDEX idx_offers_topic ON offers (inbox_id, topic, status);

-- Permission rules the operator added in the control UI or CLI, applied on top of policy.json.
CREATE TABLE standing_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tool TEXT NOT NULL,
  command TEXT,
  cwd TEXT,
  path TEXT,
  host TEXT,
  decision TEXT NOT NULL CHECK (decision IN ('allow','ask','deny')),
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  last_used_at TEXT,
  uses INTEGER NOT NULL DEFAULT 0,
  CHECK (decision <> 'allow' OR expires_at IS NOT NULL)
);

-- Every operator decision and control change. Each row's hash covers the row before it,
-- so an edited or removed row shows up in \`nightporter audit verify\` (src/ops/audit.ts).
CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  detail TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL
);

CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
  BEGIN SELECT RAISE(ABORT, 'the audit log is append-only'); END;
CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
  BEGIN SELECT RAISE(ABORT, 'the audit log is append-only'); END;

-- Where retention cut the tool-call log; see tool_calls_no_delete.
CREATE INDEX audit_log_prunes ON audit_log(id) WHERE action = 'tool_log.prune';

-- Every tool call and what became of it (src/ops/tool-log.ts), hash-chained like audit_log.
CREATE TABLE tool_calls (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  session_key TEXT NOT NULL,
  agent TEXT NOT NULL,
  tool TEXT NOT NULL,
  target TEXT NOT NULL,
  outcome TEXT NOT NULL,
  reason TEXT NOT NULL,
  tainted INTEGER NOT NULL,
  flags TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL
);
CREATE INDEX tool_calls_session ON tool_calls(session_key, at);
CREATE INDEX tool_calls_flagged ON tool_calls(at) WHERE flags <> '';

CREATE TRIGGER tool_calls_no_update BEFORE UPDATE ON tool_calls
  BEGIN SELECT RAISE(ABORT, 'the tool-call log is append-only'); END;
CREATE TRIGGER tool_calls_no_delete BEFORE DELETE ON tool_calls
  WHEN OLD.id > COALESCE((SELECT CAST(target AS INTEGER) FROM audit_log WHERE action = 'tool_log.prune' ORDER BY id DESC LIMIT 1), 0)
  BEGIN SELECT RAISE(ABORT, 'the tool-call log is append-only'); END;

-- What each plugin remembers between checks, as JSON values. A plugin sees only its own rows.
CREATE TABLE plugin_state (
  plugin TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (plugin, key)
);

-- One counter per control UI topic, bumped by the CHANGE_TRIGGERS triggers on
-- every write from any process, so the server can tell the UI what changed.
CREATE TABLE change_versions (
  topic TEXT PRIMARY KEY,
  version INTEGER NOT NULL DEFAULT 0
);

CREATE VIRTUAL TABLE transcript_fts USING fts5(
  session_key UNINDEXED, role UNINDEXED, content, at UNINDEXED,
  tokenize = 'porter unicode61'
);
`;

/**
 * Indexes that only make reads faster. They are added on open when missing and
 * hold no meaning of their own, so they need no new SCHEMA_VERSION: a build
 * without them reads the same database. Anything else belongs in SCHEMA.
 */
const READ_INDEXES = `
CREATE INDEX IF NOT EXISTS read_sessions_recent ON sessions(updated_at, session_key);
CREATE INDEX IF NOT EXISTS read_run_log_day ON run_log(inbox_id, created_at, tokens_in, tokens_out, cost_usd);
CREATE INDEX IF NOT EXISTS read_events_session ON events(session_key, status);
CREATE INDEX IF NOT EXISTS read_events_unanswered ON events(session_key, created_at, inbox_id) WHERE status IN ('pending','running','dead');
CREATE INDEX IF NOT EXISTS read_deferred_recent ON deferred_calls(status, created_at);
CREATE INDEX IF NOT EXISTS read_wallet_sums ON wallet_entries(account_id, kind, amount);
CREATE INDEX IF NOT EXISTS read_outbox_reported ON outbox(json_extract(meta, '$.sessionKey'), id) WHERE channel = 'notification' AND status = 'sent';
`;

/**
 * Tables whose writes bump a change topic (see src/ops/changes.ts). Constants,
 * not input: they are interpolated into the trigger DDL below.
 */
const CHANGE_TRIGGERS: readonly (readonly [table: string, topic: string])[] = [
  ["events", "events"],
  ["outbox", "outbox"],
  ["deferred_calls", "approvals"],
  ["sessions", "sessions"],
  ["run_log", "runs"],
  ["timers", "schedules"],
  ["routines", "schedules"],
  ["wallet_entries", "wallet"],
  ["offers", "outreach"],
  ["mcp_servers", "mcp"],
  ["mcp_elicitations", "mcp"],
  ["secret_access", "secrets"],
  ["vault_entries", "secrets"],
  ["standing_rules", "rules"],
  ["audit_log", "audit"],
  ["tool_calls", "tool_calls"],
];

function createSchema(db: Db): void {
  db.run(SCHEMA);
  for (const [table, topic] of CHANGE_TRIGGERS) {
    db.run("INSERT OR IGNORE INTO change_versions (topic, version) VALUES (?, 0)", [topic]);
    for (const op of ["INSERT", "UPDATE", "DELETE"]) {
      db.run(`CREATE TRIGGER changes_${table}_${op.toLowerCase()} AFTER ${op} ON ${table}
        BEGIN UPDATE change_versions SET version = version + 1 WHERE topic = '${topic}'; END`);
    }
  }
  db.query("INSERT INTO schema_meta (key, value) VALUES ('instance_id', ?)").run(randomUUID());
  db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`);
}

/** True once a session has read untrusted content; it stays set for the life of the session. */
export function isSessionTainted(db: Db, inboxId: string, sessionKey: string): boolean {
  return (
    db
      .query<{ tainted: number }, [string, string]>(
        "SELECT tainted FROM sessions WHERE session_key = ? AND inbox_id = ?",
      )
      .get(sessionKey, inboxId)?.tainted === 1
  );
}

export function markSessionTainted(db: Db, inboxId: string, sessionKey: string): void {
  db.query(
    `INSERT INTO sessions (session_key, inbox_id, transcript_json, tainted, updated_at)
     VALUES (?, ?, '[]', 1, ?)
     ON CONFLICT(session_key) DO UPDATE SET tainted = 1 WHERE sessions.inbox_id = excluded.inbox_id`,
  ).run(sessionKey, inboxId, new Date().toISOString());
}

export type Db = Database;

// `db.query` keeps a statement compiled for the next call. Bun keeps 20 by default, and the runtime uses a few hundred.
Database.MAX_QUERY_CACHE_SIZE = 500;

function openFile(dbPath: string): Db {
  try {
    return new Database(dbPath, { strict: true });
  } catch (error) {
    throw new Error(
      `cannot open the database ${dbPath} (${errorMessage(error)}); \`nightporter doctor\` says what to look at`,
      { cause: error },
    );
  }
}

/**
 * Open the database, creating the schema when it is empty. Throws
 * SchemaMismatchError, without changing the file, when another schema version wrote it.
 */
export function openDb(dbPath: string): Db {
  const db = openFile(dbPath);
  try {
    db.run("PRAGMA busy_timeout = 5000");
    needsSchema(db);
    db.run("PRAGMA journal_mode = WAL");
    db.run("PRAGMA foreign_keys = ON");
    // Checked again under the lock: another process may be creating it too.
    db.transaction(() => {
      if (needsSchema(db)) createSchema(db);
      db.run(READ_INDEXES);
    }).immediate();
    return db;
  } catch (error) {
    db.close();
    if (isDamaged(error))
      throw new Error(
        `the database ${dbPath} is damaged (${errorMessage(error)}); \`nightporter doctor\` names the backup to restore`,
        { cause: error },
      );
    throw error;
  }
}

export function nowIso(): string {
  return new Date().toISOString();
}

const txDepth = new WeakMap<Db, number>();

/**
 * Run fn inside an IMMEDIATE transaction.
 * A call made while one is already open joins it, so a fenced write can call
 * another helper that also wants a transaction without starting a second one.
 */
export function withTransaction<T>(db: Db, fn: () => T): T {
  if ((txDepth.get(db) ?? 0) > 0) return fn();
  return db
    .transaction(() => {
      txDepth.set(db, 1);
      try {
        return fn();
      } finally {
        txDepth.set(db, 0);
      }
    })
    .immediate();
}
