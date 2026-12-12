import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { WikiConfig } from '../config.js';

const cache = new Map<string, Database.Database>();

const SCHEMA = `
CREATE TABLE IF NOT EXISTS pages (
  space TEXT NOT NULL,
  path TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  tags TEXT NOT NULL,
  sources TEXT NOT NULL,
  sha TEXT NOT NULL,
  size INTEGER NOT NULL,
  updated TEXT NOT NULL,
  body TEXT NOT NULL,
  PRIMARY KEY (space, path)
);
CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(
  space UNINDEXED,
  path UNINDEXED,
  title,
  description,
  tags,
  body,
  sources
);
CREATE TABLE IF NOT EXISTS sources (
  space TEXT NOT NULL,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  registered_at TEXT,
  parsed_at TEXT,
  PRIMARY KEY (space, path)
);
CREATE VIRTUAL TABLE IF NOT EXISTS sources_fts USING fts5(
  space UNINDEXED,
  path UNINDEXED,
  content
);
CREATE TABLE IF NOT EXISTS revisions (
  id TEXT PRIMARY KEY,
  space TEXT NOT NULL,
  path TEXT NOT NULL,
  sha TEXT NOT NULL,
  summary TEXT NOT NULL,
  author TEXT NOT NULL,
  operation TEXT NOT NULL,
  created TEXT NOT NULL,
  size INTEGER NOT NULL,
  content TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS revisions_lookup ON revisions (space, path, created);
CREATE TABLE IF NOT EXISTS captures (
  space TEXT NOT NULL,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  title TEXT NOT NULL,
  agent TEXT NOT NULL,
  origin TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  status TEXT NOT NULL,
  page_path TEXT,
  resolved_at TEXT,
  resolved_by TEXT,
  note TEXT,
  PRIMARY KEY (space, path)
);
CREATE INDEX IF NOT EXISTS captures_queue ON captures (space, status, captured_at);
CREATE INDEX IF NOT EXISTS captures_sha ON captures (space, sha256);
`;

export function dbFile(cfg: WikiConfig): string {
  return path.join(cfg.root, '.maus-wiki', 'index.sqlite');
}

/** One SQLite connection per wiki root. SQLite is a rebuildable cache. */
export function getDb(cfg: WikiConfig): Database.Database {
  const existing = cache.get(cfg.root);
  if (existing) return existing;
  const file = dbFile(cfg);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.exec(SCHEMA);
  cache.set(cfg.root, db);
  return db;
}

/** Test helper: close and forget one root, or all roots. */
export function closeDb(root?: string): void {
  if (root) {
    const db = cache.get(root);
    if (db) {
      db.close();
      cache.delete(root);
    }
    return;
  }
  for (const db of cache.values()) db.close();
  cache.clear();
}
