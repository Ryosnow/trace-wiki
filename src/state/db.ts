import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureDirSafe } from '../util/paths.ts';

export function stateDir(root: string): string {
  return path.join(root, '.tracewiki', 'state');
}

export function dbPath(root: string): string {
  return path.join(stateDir(root), 'state.sqlite');
}

export function openState(root: string): DatabaseSync {
  ensureDirSafe(stateDir(root), 0o700);
  const db = new DatabaseSync(dbPath(root));
  try { fs.chmodSync(dbPath(root), 0o600); } catch { /* ignore */ }
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  initSchema(db);
  return db;
}

export function initSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sources (
      source_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      agent TEXT NOT NULL,
      native_session_id TEXT,
      trace_id TEXT NOT NULL,
      path TEXT NOT NULL,
      inode TEXT,
      offset INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (source_id, generation)
    );
    CREATE TABLE IF NOT EXISTS events (
      event_id TEXT PRIMARY KEY,
      source_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      trace_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      kind TEXT NOT NULL,
      completion TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      content_sha256 TEXT NOT NULL,
      event_json TEXT NOT NULL,
      batch_id TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_events_trace ON events(trace_id, seq);
    CREATE INDEX IF NOT EXISTS idx_events_source ON events(source_id, generation);
    CREATE TABLE IF NOT EXISTS candidates (
      candidate_id TEXT NOT NULL,
      revision TEXT NOT NULL,
      trace_id TEXT NOT NULL,
      rule_id TEXT NOT NULL,
      primary_anchor_event_id TEXT NOT NULL,
      event_ids_json TEXT NOT NULL,
      labels_json TEXT NOT NULL,
      candidate_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (candidate_id, revision)
    );
    CREATE TABLE IF NOT EXISTS proposals (
      proposal_id TEXT PRIMARY KEY,
      operation_id TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL,
      revision INTEGER NOT NULL,
      action TEXT NOT NULL,
      kind TEXT,
      target_layer TEXT,
      target_page_id TEXT,
      page_type TEXT,
      source_type TEXT,
      title TEXT,
      claim_type TEXT,
      mode TEXT,
      proposal_sha256 TEXT,
      base_files_json TEXT,
      payload_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      reason TEXT
    );
    CREATE TABLE IF NOT EXISTS operations (
      operation_id TEXT PRIMARY KEY,
      proposal_id TEXT,
      kind TEXT,
      status TEXT,
      proposal_revision INTEGER,
      proposal_sha256 TEXT,
      target_page_id TEXT,
      mode TEXT,
      base_files_json TEXT,
      approval_id TEXT,
      created_at TEXT,
      applied_at TEXT,
      result_json TEXT
    );
    CREATE TABLE IF NOT EXISTS skip_cache (
      fingerprint TEXT PRIMARY KEY,
      reason TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      detail_json TEXT
    );
    CREATE TABLE IF NOT EXISTS capture_gaps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent TEXT,
      path TEXT,
      gap_start INTEGER,
      gap_end INTEGER,
      reason TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS overrides (
      override_id TEXT PRIMARY KEY,
      page_id TEXT NOT NULL,
      active INTEGER NOT NULL,
      override_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
}

export function metaGet(db: DatabaseSync, key: string): string | null {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
  return row ? row.value : null;
}

export function metaSet(db: DatabaseSync, key: string, value: string): void {
  db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

export function closeState(db: DatabaseSync): void {
  try { db.close(); } catch { /* ignore */ }
}
