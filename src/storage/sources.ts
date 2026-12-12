import fs from 'node:fs';
import path from 'node:path';
import { WikiError } from '../errors.js';
import type { WikiConfig } from '../config.js';
import type { SourceRecord } from '../types.js';
import { readText, sha256 } from './atomic.js';
import { normalizeRawPath, resolveRawFile, spacePaths, toPosixPath } from './paths.js';
import { getDb } from '../search/db.js';

interface SourceDbRow {
  path: string;
  sha256: string;
  size: number;
  registered_at: string | null;
  parsed_at: string | null;
}

interface PageSourcesRow {
  path: string;
  sources: string;
}

export interface ListedSource extends SourceRecord {
  /** Wiki page paths that list this source in their frontmatter `sources`. */
  citedBy: string[];
}

export function listSources(cfg: WikiConfig, space: string): ListedSource[] {
  const paths = spacePaths(cfg, space);
  if (!fs.existsSync(paths.dir)) {
    throw new WikiError('NOT_FOUND', `space "${space}" does not exist`, { space });
  }
  const db = getDb(cfg);
  const known = new Map<string, SourceDbRow>();
  for (const row of db
    .prepare('SELECT path, sha256, size, registered_at, parsed_at FROM sources WHERE space = ?')
    .all(space) as SourceDbRow[]) {
    known.set(row.path, row);
  }
  // Citations come from the page index, so this stays a single light query
  // instead of re-reading every page's frontmatter.
  const citedBy = new Map<string, string[]>();
  for (const row of db
    .prepare('SELECT path, sources FROM pages WHERE space = ?')
    .all(space) as PageSourcesRow[]) {
    let refs: unknown;
    try {
      refs = JSON.parse(row.sources);
    } catch {
      continue;
    }
    if (!Array.isArray(refs)) continue;
    for (const ref of refs) {
      if (typeof ref !== 'string') continue;
      const pages = citedBy.get(ref) ?? [];
      pages.push(row.path);
      citedBy.set(ref, pages);
    }
  }
  const files: string[] = [];
  const stack = [paths.raw];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.')) continue;
        stack.push(full);
      } else if (entry.isFile()) {
        files.push(full);
      }
    }
  }
  return files
    .map((file) => {
      const rel = `raw/${toPosixPath(path.relative(paths.raw, file))}`;
      const buffer = fs.readFileSync(file);
      const row = known.get(rel);
      return {
        path: rel,
        sha256: sha256(buffer),
        size: buffer.byteLength,
        registeredAt: row?.registered_at ?? null,
        parsedAt: row?.parsed_at ?? null,
        citedBy: [...(citedBy.get(rel) ?? [])].sort(),
      };
    })
    .sort((a, b) => a.path.localeCompare(b.path));
}

export function registerSource(cfg: WikiConfig, space: string, rawPath: string): SourceRecord {
  const paths = spacePaths(cfg, space);
  if (!fs.existsSync(paths.dir)) {
    throw new WikiError('NOT_FOUND', `space "${space}" does not exist`, { space });
  }
  const rel = normalizeRawPath(rawPath);
  const full = resolveRawFile(cfg, space, rel);
  if (!fs.existsSync(full)) {
    throw new WikiError('NOT_FOUND', `source "${rel}" does not exist; add the file to raw/ first`, {
      path: rel,
    });
  }
  const stat = fs.statSync(full);
  if (!stat.isFile()) {
    throw new WikiError('INVALID_ARGUMENT', `source "${rel}" is not a file`, { path: rel });
  }
  const buffer = fs.readFileSync(full);
  const digest = sha256(buffer);
  const db = getDb(cfg);
  const previous = db
    .prepare('SELECT registered_at, parsed_at FROM sources WHERE space = ? AND path = ?')
    .get(space, rel) as { registered_at: string | null; parsed_at: string | null } | undefined;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO sources (space, path, sha256, size, registered_at, parsed_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(space, path) DO UPDATE SET sha256 = excluded.sha256, size = excluded.size`,
  ).run(space, rel, digest, buffer.byteLength, previous?.registered_at ?? now, previous?.parsed_at ?? null);

  db.prepare('DELETE FROM sources_fts WHERE space = ? AND path = ?').run(space, rel);
  const indexable = buffer.byteLength <= 1024 * 1024 && !buffer.includes(0);
  db.prepare('INSERT INTO sources_fts (space, path, content) VALUES (?, ?, ?)').run(
    space,
    rel,
    indexable ? buffer.toString('utf8') : '',
  );
  return {
    path: rel,
    sha256: digest,
    size: buffer.byteLength,
    registeredAt: previous?.registered_at ?? now,
    parsedAt: previous?.parsed_at ?? null,
  };
}

export function sourceText(cfg: WikiConfig, space: string, rawPath: string, maxChars: number): string {
  const full = resolveRawFile(cfg, space, rawPath);
  if (!fs.existsSync(full)) return '';
  const buffer = fs.readFileSync(full);
  if (buffer.includes(0)) return '';
  return readText(full).slice(0, maxChars);
}
