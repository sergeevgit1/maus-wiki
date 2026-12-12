import fs from 'node:fs';
import path from 'node:path';
import { WikiError } from '../errors.js';
import type { WikiConfig } from '../config.js';
import type { PageMeta, RevisionRecord } from '../types.js';
import { buildIndexMd, parsePage } from '../storage/frontmatter.js';
import { atomicWriteFile, readText, sha256 } from '../storage/atomic.js';
import { spacePaths, spacesRoot, toPosixPath } from '../storage/paths.js';
import { getDb } from './db.js';

export interface RebuildResult {
  space: string;
  pages: number;
  rawFiles: number;
  revisions: number;
  skipped: Array<{ path: string; reason: string }>;
}

interface SourceRow {
  path: string;
  sha256: string;
  size: number;
  registered_at: string | null;
  parsed_at: string | null;
}

/** List files under dir, skipping hidden directories unless told otherwise. */
function walkFiles(dir: string, options: { includeHidden?: boolean } = {}): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (!options.includeHidden && entry.name.startsWith('.')) continue;
        stack.push(full);
      } else if (entry.isFile()) {
        out.push(full);
      }
    }
  }
  return out.sort();
}

export function rebuildSpaceIndex(
  cfg: WikiConfig,
  space: string,
  options: { writeIndex?: boolean } = {},
): RebuildResult {
  const paths = spacePaths(cfg, space);
  if (!fs.existsSync(paths.dir)) {
    throw new WikiError('NOT_FOUND', `space "${space}" does not exist`, { space });
  }
  const db = getDb(cfg);
  const skipped: Array<{ path: string; reason: string }> = [];

  const previousSources = new Map<string, SourceRow>();
  for (const row of db
    .prepare('SELECT path, sha256, size, registered_at, parsed_at FROM sources WHERE space = ?')
    .all(space) as SourceRow[]) {
    previousSources.set(row.path, row);
  }

  const pageFiles = walkFiles(paths.wiki);
  const pages: Array<{ path: string; meta: PageMeta; body: string; sha: string; size: number }> = [];
  const references = new Set<string>();

  for (const file of pageFiles) {
    if (!file.endsWith('.md')) continue;
    const rel = `wiki/${toPosixPath(path.relative(paths.wiki, file))}`;
    try {
      const content = readText(file);
      const parsed = parsePage(content, { space, preserveUpdated: true });
      pages.push({
        path: rel,
        meta: parsed.meta,
        body: parsed.body,
        sha: sha256(content),
        size: Buffer.byteLength(content),
      });
      for (const source of parsed.meta.sources) references.add(source);
    } catch (error) {
      skipped.push({ path: rel, reason: error instanceof Error ? error.message : String(error) });
    }
  }

  const rawFiles = walkFiles(paths.raw);
  const sources: SourceRow[] = [];
  const sourceContents = new Map<string, string>();

  for (const file of rawFiles) {
    const rel = `raw/${toPosixPath(path.relative(paths.raw, file))}`;
    const stat = fs.statSync(file);
    const buffer = fs.readFileSync(file);
    const previous = previousSources.get(rel);
    sources.push({
      path: rel,
      sha256: sha256(buffer),
      size: stat.size,
      registered_at: previous?.registered_at ?? new Date().toISOString(),
      parsed_at: references.has(rel) ? (previous?.parsed_at ?? new Date().toISOString()) : null,
    });
    if (buffer.byteLength <= 1024 * 1024 && !buffer.includes(0)) {
      sourceContents.set(rel, buffer.toString('utf8'));
    }
  }

  const revisionFiles = walkFiles(paths.revisions, { includeHidden: true });
  const revisions: RevisionRecord[] = [];
  for (const file of revisionFiles) {
    if (!file.endsWith('.json')) continue;
    try {
      const record = JSON.parse(readText(file)) as RevisionRecord;
      if (
        typeof record.id === 'string' &&
        typeof record.path === 'string' &&
        typeof record.sha === 'string' &&
        typeof record.content === 'string'
      ) {
        revisions.push({ ...record, space });
      }
    } catch {
      // A corrupt revision file must not break the whole index.
    }
  }

  const insertPage = db.prepare(
    `INSERT INTO pages (space, path, title, description, tags, sources, sha, size, updated, body)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertFts = db.prepare(
    `INSERT INTO pages_fts (space, path, title, description, tags, body, sources)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertSource = db.prepare(
    `INSERT INTO sources (space, path, sha256, size, registered_at, parsed_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const insertSourceFts = db.prepare(
    `INSERT INTO sources_fts (space, path, content) VALUES (?, ?, ?)`,
  );
  const insertRevision = db.prepare(
    `INSERT INTO revisions (id, space, path, sha, summary, author, operation, created, size, content)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const transaction = db.transaction(() => {
    db.prepare('DELETE FROM pages WHERE space = ?').run(space);
    db.prepare('DELETE FROM pages_fts WHERE space = ?').run(space);
    db.prepare('DELETE FROM sources WHERE space = ?').run(space);
    db.prepare('DELETE FROM sources_fts WHERE space = ?').run(space);
    db.prepare('DELETE FROM revisions WHERE space = ?').run(space);

    for (const page of pages) {
      insertPage.run(
        space,
        page.path,
        page.meta.title,
        page.meta.description,
        JSON.stringify(page.meta.tags),
        JSON.stringify(page.meta.sources),
        page.sha,
        page.size,
        page.meta.updated,
        page.body,
      );
      insertFts.run(
        space,
        page.path,
        page.meta.title,
        page.meta.description,
        page.meta.tags.join(' '),
        page.body,
        page.meta.sources.join(' '),
      );
    }
    for (const source of sources) {
      insertSource.run(
        space,
        source.path,
        source.sha256,
        source.size,
        source.registered_at,
        source.parsed_at,
      );
      insertSourceFts.run(space, source.path, sourceContents.get(source.path) ?? '');
    }
    for (const revision of revisions) {
      insertRevision.run(
        revision.id,
        space,
        revision.path,
        revision.sha,
        revision.summary ?? '',
        revision.author ?? 'unknown',
        revision.operation ?? 'write',
        revision.created ?? new Date().toISOString(),
        revision.size ?? Buffer.byteLength(revision.content),
        revision.content,
      );
    }
  });
  transaction();

  if (options.writeIndex !== false) {
    atomicWriteFile(paths.index, buildIndexMd(space, pages), cfg.maxSpaceBytes);
  }

  return {
    space,
    pages: pages.length,
    rawFiles: sources.length,
    revisions: revisions.length,
    skipped,
  };
}

export function listSpaceNames(cfg: WikiConfig): string[] {
  const root = spacesRoot(cfg);
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort();
}

export function rebuildAll(
  cfg: WikiConfig,
  options: { writeIndex?: boolean } = {},
): RebuildResult[] {
  return listSpaceNames(cfg).map((space) => rebuildSpaceIndex(cfg, space, options));
}
