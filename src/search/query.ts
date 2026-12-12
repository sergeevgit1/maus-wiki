import path from 'node:path';
import type { WikiConfig } from '../config.js';
import { WikiError } from '../errors.js';
import type { SearchHit } from '../types.js';
import { getDb } from './db.js';

export interface PageRow {
  path: string;
  title: string;
  description: string;
  tags: string;
  sources: string;
  sha: string;
  size: number;
  updated: string;
  body: string;
}

interface SearchRow {
  path: string;
  title: string;
  description: string;
  updated: string | null;
  snippet: string;
  score: number;
}

export function buildFtsQuery(query: string): string {
  const tokens = query
    .replace(/["'()*:^{}[\]<>~+\\/-]/g, ' ')
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
  if (tokens.length === 0) {
    throw new WikiError('INVALID_ARGUMENT', 'search query must contain at least one word', { query });
  }
  return tokens.map((token) => `"${token.replace(/"/g, '""')}"*`).join(' AND ');
}

export function search(
  cfg: WikiConfig,
  space: string,
  query: string,
  limit = 10,
  includeRaw = false,
): SearchHit[] {
  const db = getDb(cfg);
  const ftsQuery = buildFtsQuery(query);
  const pageHits = searchPages(db, space, ftsQuery, query, limit);
  if (!includeRaw) return pageHits;
  const rawHits = searchRawSources(db, space, ftsQuery, query, limit);
  return [...pageHits, ...rawHits]
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

function searchPages(
  db: ReturnType<typeof getDb>,
  space: string,
  ftsQuery: string,
  rawQuery: string,
  limit: number,
): SearchHit[] {
  try {
    const rows = db
      .prepare(
        `SELECT p.path, p.title, p.description, p.updated,
                snippet(pages_fts, 5, '[', ']', '…', 16) AS snippet,
                bm25(pages_fts, 0.0, 0.0, 6.0, 3.0, 1.5, 2.0, 3.0) AS score
         FROM pages_fts
         JOIN pages p ON p.space = pages_fts.space AND p.path = pages_fts.path
         WHERE pages_fts MATCH ? AND p.space = ?
         ORDER BY score
         LIMIT ?`,
      )
      .all(ftsQuery, space, limit) as SearchRow[];
    return rows.map((row) => ({
      kind: 'page' as const,
      path: row.path,
      title: row.title,
      snippet: cleanSnippet(row.snippet) || row.description,
      score: Math.abs(row.score),
      updated: row.updated,
    }));
  } catch {
    // Malformed FTS query or a damaged index: fall back to LIKE.
    const like = `%${rawQuery.replace(/[%_]/g, ' ').trim()}%`;
    const rows = db
      .prepare(
        `SELECT path, title, description, updated, substr(body, 1, 240) AS snippet
         FROM pages
         WHERE space = ?
           AND (title LIKE ? OR description LIKE ? OR tags LIKE ? OR body LIKE ? OR sources LIKE ?)
         LIMIT ?`,
      )
      .all(space, like, like, like, like, like, limit) as SearchRow[];
    return rows.map((row, index) => ({
      kind: 'page' as const,
      path: row.path,
      title: row.title,
      snippet: cleanSnippet(row.snippet) || row.description,
      score: 1 / (index + 1),
      updated: row.updated,
    }));
  }
}

function searchRawSources(
  db: ReturnType<typeof getDb>,
  space: string,
  ftsQuery: string,
  rawQuery: string,
  limit: number,
): SearchHit[] {
  try {
    const rows = db
      .prepare(
        `SELECT path, snippet(sources_fts, 2, '[', ']', '…', 16) AS snippet,
                bm25(sources_fts, 0.0, 0.0, 1.0) AS score
         FROM sources_fts
         WHERE sources_fts MATCH ? AND space = ?
         ORDER BY score
         LIMIT ?`,
      )
      .all(ftsQuery, space, limit) as Array<{ path: string; snippet: string; score: number }>;
    return rows.map((row) => ({
      kind: 'raw' as const,
      path: row.path,
      title: path.posix.basename(row.path),
      snippet: cleanSnippet(row.snippet),
      score: Math.abs(row.score),
      updated: null,
    }));
  } catch {
    const like = `%${rawQuery.replace(/[%_]/g, ' ').trim()}%`;
    const rows = db
      .prepare(
        `SELECT path, substr(content, 1, 240) AS snippet FROM sources_fts
         WHERE space = ? AND content LIKE ? LIMIT ?`,
      )
      .all(space, like, limit) as Array<{ path: string; snippet: string }>;
    return rows.map((row, index) => ({
      kind: 'raw' as const,
      path: row.path,
      title: path.posix.basename(row.path),
      snippet: cleanSnippet(row.snippet),
      score: 1 / (index + 1),
      updated: null,
    }));
  }
}

function cleanSnippet(snippet: string | null | undefined): string {
  if (!snippet) return '';
  return snippet.replace(/\s+/g, ' ').trim().slice(0, 500);
}

export function allPages(cfg: WikiConfig, space: string): PageRow[] {
  return getDb(cfg)
    .prepare(
      `SELECT path, title, description, tags, sources, sha, size, updated, body
       FROM pages WHERE space = ? ORDER BY path`,
    )
    .all(space) as PageRow[];
}

export function getPageRow(cfg: WikiConfig, space: string, pagePath: string): PageRow | undefined {
  return getDb(cfg)
    .prepare(
      `SELECT path, title, description, tags, sources, sha, size, updated, body
       FROM pages WHERE space = ? AND path = ?`,
    )
    .get(space, pagePath) as PageRow | undefined;
}

export function getSourceRow(
  cfg: WikiConfig,
  space: string,
  sourcePath: string,
): { path: string; sha256: string; size: number; registered_at: string | null; parsed_at: string | null } | undefined {
  return getDb(cfg)
    .prepare('SELECT path, sha256, size, registered_at, parsed_at FROM sources WHERE space = ? AND path = ?')
    .get(space, sourcePath) as
    | { path: string; sha256: string; size: number; registered_at: string | null; parsed_at: string | null }
    | undefined;
}
