import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";

const SCHEMA = `
PRAGMA busy_timeout = 5000;
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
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
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (inbox_id, source, source_id)
);

CREATE INDEX IF NOT EXISTS idx_events_pending
  ON events (inbox_id, status, COALESCE(next_attempt_at, created_at));

CREATE TABLE IF NOT EXISTS timers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  inbox_id TEXT NOT NULL DEFAULT 'default',
  kind TEXT NOT NULL CHECK (kind IN ('followup','schedule')),
  due_at TEXT NOT NULL,
  every_s INTEGER,
  session_key TEXT,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','done','cancelled')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_timers_due
  ON timers (status, due_at);

CREATE TABLE IF NOT EXISTS routines (
  name TEXT PRIMARY KEY,
  instruction TEXT NOT NULL,
  timer_id INTEGER NOT NULL UNIQUE REFERENCES timers(id)
);

CREATE TABLE IF NOT EXISTS outbox (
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

CREATE INDEX IF NOT EXISTS idx_outbox_pending
  ON outbox (status, created_at);

CREATE TABLE IF NOT EXISTS leases (
  inbox_id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  fence INTEGER NOT NULL DEFAULT 1,
  heartbeat_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS deferred_calls (
  id TEXT PRIMARY KEY,
  inbox_id TEXT NOT NULL DEFAULT 'default',
  session_key TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  arguments_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','approved','denied','expired','executed','failed')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at TEXT NOT NULL,
  resolved_at TEXT,
  executed_at TEXT,
  result_json TEXT
);

CREATE TABLE IF NOT EXISTS deferred_execution_attempts (
  deferred_id TEXT PRIMARY KEY REFERENCES deferred_calls(id)
);

CREATE TABLE IF NOT EXISTS sessions (
  session_key TEXT PRIMARY KEY,
  inbox_id TEXT NOT NULL DEFAULT 'default',
  transcript_json TEXT NOT NULL DEFAULT '[]',
  compact_summary TEXT,
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open','closed')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS run_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  inbox_id TEXT NOT NULL,
  session_key TEXT,
  event_ids TEXT NOT NULL,
  outcome TEXT NOT NULL,
  silence_reason TEXT,
  tokens_in INTEGER,
  tokens_out INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS daily_budget (
  day TEXT NOT NULL,
  inbox_id TEXT NOT NULL,
  runs INTEGER NOT NULL DEFAULT 0,
  tokens INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, inbox_id)
);

CREATE TABLE IF NOT EXISTS tool_idempotency (
  key TEXT PRIMARY KEY,
  tool_name TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS mcp_servers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  url TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  auth_type TEXT NOT NULL CHECK (auth_type IN ('none','bearer','oauth','client_credentials','private_key_jwt')),
  client_id TEXT NOT NULL DEFAULT '',
  scopes TEXT NOT NULL DEFAULT '',
  issuer TEXT NOT NULL DEFAULT '',
  algorithm TEXT NOT NULL DEFAULT 'RS256' CHECK (algorithm IN ('RS256','PS256','ES256')),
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

CREATE TABLE IF NOT EXISTS mcp_secrets (
  server_id TEXT PRIMARY KEY REFERENCES mcp_servers(id) ON DELETE CASCADE,
  secrets_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mcp_tokens (
  server_id TEXT PRIMARY KEY REFERENCES mcp_servers(id) ON DELETE CASCADE,
  access_token TEXT NOT NULL,
  refresh_token TEXT,
  expires_at TEXT,
  scope TEXT NOT NULL DEFAULT '',
  issuer TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mcp_auth_state (
  server_id TEXT PRIMARY KEY REFERENCES mcp_servers(id) ON DELETE CASCADE,
  tokens_json TEXT,
  discovery_json TEXT,
  verifier TEXT,
  oauth_state TEXT,
  redirect_uri TEXT
);

CREATE TABLE IF NOT EXISTS mcp_oauth_states (
  state TEXT PRIMARY KEY,
  server_id TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  code_verifier TEXT NOT NULL,
  issuer TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  resource TEXT NOT NULL,
  scopes TEXT NOT NULL DEFAULT '',
  token_endpoint TEXT NOT NULL,
  iss_required INTEGER NOT NULL DEFAULT 0 CHECK (iss_required IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mcp_elicitations (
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

CREATE INDEX IF NOT EXISTS idx_mcp_elicitations_pending
  ON mcp_elicitations (status, created_at);
`;

export type Db = Database;

export function openDb(dbPath: string): Db {
  const db = new Database(dbPath, { strict: true });
  db.exec(SCHEMA);
  db.prepare(
    `INSERT INTO schema_meta (key, value) VALUES ('version', '4')
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run();
  db.prepare("INSERT OR IGNORE INTO schema_meta (key, value) VALUES ('instance_id', ?)")
    .run(randomUUID());
  return db;
}

export function nowIso(): string {
  return new Date().toISOString();
}

/** Run fn inside an IMMEDIATE transaction. */
export function withTransaction<T>(db: Db, fn: () => T): T {
  return db.transaction(fn).immediate();
}
