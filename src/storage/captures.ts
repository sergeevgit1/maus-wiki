import fs from 'node:fs';
import { WikiError } from '../errors.js';
import type { WikiConfig } from '../config.js';
import { atomicWriteFile, sha256 } from './atomic.js';
import { normalizeRawPath, resolveInside, resolveRawFile, spacePaths } from './paths.js';
import { registerSource } from './sources.js';
import { getDb } from '../search/db.js';

/** A candidate may be large, but raw is not a file dump. */
export const MAX_CAPTURE_BYTES = 5 * 1024 * 1024;

const PROJECT_SLUG = /^[a-z0-9][a-z0-9_-]{0,40}$/i;
const DEFAULT_PROJECT = 'inbox';
const SLUG_MAX = 40;

const TRANSLIT: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z',
  и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r',
  с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sch',
  ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

export type CaptureStatus = 'pending' | 'ingested' | 'skipped';

export interface CaptureInput {
  content: string;
  title?: string;
  project?: string;
  agent?: string;
  origin?: string;
}

export interface CaptureResult {
  status: 'captured' | 'duplicate';
  path: string;
  sha256: string;
  size: number;
  title: string;
  project: string;
  agent: string;
  origin: string;
  captured_at: string;
}

export interface CaptureRecord {
  path: string;
  sha256: string;
  title: string;
  agent: string;
  origin: string;
  captured_at: string;
  status: CaptureStatus;
  page_path: string | null;
  resolved_at: string | null;
  resolved_by: string | null;
  note: string | null;
}

interface CaptureDbRow extends CaptureRecord {}

const STATUSES: ReadonlySet<string> = new Set(['pending', 'ingested', 'skipped']);

/** Latin slug from a free-form title, stable for file names. */
export function captureSlug(title: string): string {
  const base = [...title.toLowerCase()]
    .map((char) => TRANSLIT[char] ?? char)
    .join('');
  const slug = base
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX)
    .replace(/-+$/g, '');
  return slug || 'note';
}

function cleanLabel(value: string | undefined, fallback: string): string {
  const trimmed = (value ?? '').trim();
  return trimmed === '' ? fallback : trimmed.slice(0, 200);
}

function dateStamp(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function recordFrom(row: CaptureDbRow): CaptureRecord {
  return { ...row };
}

function insertCapture(cfg: WikiConfig, space: string, record: CaptureRecord): void {
  const db = getDb(cfg);
  db.prepare(
    `INSERT INTO captures
       (space, path, sha256, title, agent, origin, captured_at, status, page_path, resolved_at, resolved_by, note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(space, path) DO NOTHING`,
  ).run(
    space,
    record.path,
    record.sha256,
    record.title,
    record.agent,
    record.origin,
    record.captured_at,
    record.status,
    record.page_path,
    record.resolved_at,
    record.resolved_by,
    record.note,
  );
}

function findCaptureBySha(cfg: WikiConfig, space: string, digest: string): CaptureRecord | undefined {
  const row = getDb(cfg)
    .prepare(
      `SELECT path, sha256, title, agent, origin, captured_at, status, page_path, resolved_at, resolved_by, note
         FROM captures WHERE space = ? AND sha256 = ? ORDER BY path LIMIT 1`,
    )
    .get(space, digest) as CaptureDbRow | undefined;
  return row ? recordFrom(row) : undefined;
}

function findSourceBySha(cfg: WikiConfig, space: string, digest: string): string | undefined {
  const row = getDb(cfg)
    .prepare('SELECT path FROM sources WHERE space = ? AND sha256 = ? ORDER BY path LIMIT 1')
    .get(space, digest) as { path: string } | undefined;
  return row?.path;
}

/**
 * Accept a knowledge candidate: write it once into raw/<project>/ and register
 * it as a source. raw only grows — an existing file is never overwritten or
 * deleted, and the same content is never stored twice.
 */
export function captureSource(cfg: WikiConfig, space: string, input: CaptureInput): CaptureResult {
  const paths = spacePaths(cfg, space);
  if (!fs.existsSync(paths.dir)) {
    throw new WikiError('NOT_FOUND', `space "${space}" does not exist`, { space });
  }
  const content = typeof input.content === 'string' ? input.content : '';
  if (content.trim() === '') {
    throw new WikiError('INVALID_ARGUMENT', 'content must be a non-empty string');
  }
  const buffer = Buffer.from(content, 'utf8');
  if (buffer.byteLength > MAX_CAPTURE_BYTES) {
    throw new WikiError('TOO_LARGE', `content is ${buffer.byteLength} bytes, limit is ${MAX_CAPTURE_BYTES}`, {
      size: buffer.byteLength,
      limit: MAX_CAPTURE_BYTES,
    });
  }

  const project = cleanLabel(input.project, DEFAULT_PROJECT);
  if (!PROJECT_SLUG.test(project)) {
    throw new WikiError(
      'INVALID_ARGUMENT',
      'project must be 1-41 characters: latin letters, digits, dash or underscore',
      { project },
    );
  }

  const title = cleanLabel(input.title, 'note');
  const agent = cleanLabel(input.agent, 'mcp');
  const origin = cleanLabel(input.origin, 'mcp');
  const digest = sha256(buffer);
  const now = new Date();
  const capturedAt = now.toISOString();

  // Same bytes anywhere in the space are the same source: report the existing
  // path and add a queue entry for it if the keeper has not seen it yet.
  const existing = findCaptureBySha(cfg, space, digest) ?? findSourceBySha(cfg, space, digest);
  const existingPath = typeof existing === 'string' ? existing : existing?.path;
  if (existingPath) {
    const existsOnDisk = fs.existsSync(resolveRawFile(cfg, space, existingPath));
    if (existsOnDisk) {
      insertCapture(cfg, space, {
        path: normalizeRawPath(existingPath),
        sha256: digest,
        title,
        agent,
        origin,
        captured_at: capturedAt,
        status: 'pending',
        page_path: null,
        resolved_at: null,
        resolved_by: null,
        note: null,
      });
      const queue = findCaptureBySha(cfg, space, digest);
      return {
        status: 'duplicate',
        path: normalizeRawPath(existingPath),
        sha256: digest,
        size: buffer.byteLength,
        title: queue?.title ?? title,
        project: existingPath.split('/')[1] ?? project,
        agent,
        origin,
        captured_at: queue?.captured_at ?? capturedAt,
      };
    }
  }

  const slug = captureSlug(input.title ?? '');
  const rel = `raw/${project}/${dateStamp(now)}-${slug}-${digest.slice(0, 8)}.md`;
  const full = resolveInside(paths.raw, rel.slice('raw/'.length));
  if (fs.existsSync(full)) {
    const current = fs.readFileSync(full);
    if (sha256(current) === digest) {
      const queue = findCaptureBySha(cfg, space, digest);
      return {
        status: 'duplicate',
        path: rel,
        sha256: digest,
        size: buffer.byteLength,
        title: queue?.title ?? title,
        project,
        agent,
        origin,
        captured_at: queue?.captured_at ?? capturedAt,
      };
    }
    throw new WikiError('CONFLICT', `raw "${rel}" already exists with different content`, { path: rel });
  }

  atomicWriteFile(full, buffer, MAX_CAPTURE_BYTES);
  registerSource(cfg, space, rel);
  insertCapture(cfg, space, {
    path: rel,
    sha256: digest,
    title,
    agent,
    origin,
    captured_at: capturedAt,
    status: 'pending',
    page_path: null,
    resolved_at: null,
    resolved_by: null,
    note: null,
  });

  return {
    status: 'captured',
    path: rel,
    sha256: digest,
    size: buffer.byteLength,
    title,
    project,
    agent,
    origin,
    captured_at: capturedAt,
  };
}

export function listCaptures(
  cfg: WikiConfig,
  space: string,
  status: 'pending' | 'ingested' | 'skipped' | 'all',
): CaptureRecord[] {
  const paths = spacePaths(cfg, space);
  if (!fs.existsSync(paths.dir)) {
    throw new WikiError('NOT_FOUND', `space "${space}" does not exist`, { space });
  }
  const db = getDb(cfg);
  const columns =
    'path, sha256, title, agent, origin, captured_at, status, page_path, resolved_at, resolved_by, note';
  const rows =
    status === 'all'
      ? (db.prepare(`SELECT ${columns} FROM captures WHERE space = ? ORDER BY captured_at DESC, path`).all(space) as CaptureDbRow[])
      : (db.prepare(`SELECT ${columns} FROM captures WHERE space = ? AND status = ? ORDER BY captured_at ASC, path`).all(space, status) as CaptureDbRow[]);
  return rows.map(recordFrom);
}

export function resolveCapture(
  cfg: WikiConfig,
  space: string,
  path: string,
  status: 'ingested' | 'skipped',
  options: { page?: string; note?: string; by?: string } = {},
): CaptureRecord {
  if (!STATUSES.has(status)) {
    throw new WikiError('INVALID_ARGUMENT', 'status must be "ingested" or "skipped"', { status });
  }
  const rel = normalizeRawPath(path);
  const db = getDb(cfg);
  const existing = db
    .prepare('SELECT path FROM captures WHERE space = ? AND path = ?')
    .get(space, rel) as { path: string } | undefined;
  if (!existing) {
    throw new WikiError('NOT_FOUND', `no capture entry for "${rel}"`, { path: rel });
  }
  const page = options.page?.trim() ?? '';
  if (page !== '' && !page.endsWith('.md')) {
    throw new WikiError('INVALID_ARGUMENT', 'page must be a wiki page path ending with .md', { page });
  }
  db.prepare(
    `UPDATE captures
        SET status = ?, page_path = ?, resolved_at = ?, resolved_by = ?, note = ?
      WHERE space = ? AND path = ?`,
  ).run(
    status,
    page === '' ? null : page,
    new Date().toISOString(),
    cleanLabel(options.by, 'mcp'),
    options.note?.trim() === '' || options.note === undefined ? null : options.note.trim(),
    space,
    rel,
  );
  const row = db
    .prepare(
      `SELECT path, sha256, title, agent, origin, captured_at, status, page_path, resolved_at, resolved_by, note
         FROM captures WHERE space = ? AND path = ?`,
    )
    .get(space, rel) as CaptureDbRow;
  return recordFrom(row);
}
