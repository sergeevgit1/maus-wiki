import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { WikiError } from '../errors.js';
import type { WikiConfig } from '../config.js';
import type { Page, PageMeta, RevisionRecord } from '../types.js';
import { atomicWriteFile, readText, sha256 } from './atomic.js';
import { buildLogHeader, formatLogEntry, parsePage, serializePage } from './frontmatter.js';
import { ensureSpace } from './spaces.js';
import {
  resolveInside,
  resolvePageFile,
  spacePaths,
  toPosixPath,
  normalizePagePath,
} from './paths.js';
import { rebuildSpaceIndex } from '../search/indexer.js';
import { getDb } from '../search/db.js';

export interface WriteOptions {
  baseSha?: string | null;
  summary?: string;
  author?: string;
  operation?: string;
}

export interface WriteResult {
  path: string;
  sha: string;
  size: number;
  created: boolean;
  updated: string;
  revisionId: string;
}

export function readPage(cfg: WikiConfig, space: string, pagePath: string): Page {
  const rel = normalizePagePath(pagePath);
  const full = resolvePageFile(cfg, space, rel);
  if (!fs.existsSync(full)) {
    throw new WikiError('NOT_FOUND', `page "${rel}" does not exist`, { path: rel });
  }
  const content = readText(full);
  const parsed = parsePage(content, { space, preserveUpdated: true });
  return {
    path: rel,
    meta: parsed.meta,
    body: parsed.body,
    sha: sha256(content),
    size: Buffer.byteLength(content),
  };
}

export function writePage(
  cfg: WikiConfig,
  space: string,
  pagePath: string,
  content: string,
  options: WriteOptions = {},
): WriteResult {
  ensureSpace(cfg, space);
  const rel = normalizePagePath(pagePath);
  const full = resolvePageFile(cfg, space, rel);
  const exists = fs.existsSync(full);
  const currentContent = exists ? readText(full) : null;
  const currentSha = currentContent === null ? null : sha256(currentContent);

  checkBaseSha(rel, exists, currentSha, options.baseSha);

  let created: string | undefined;
  if (currentContent !== null) {
    try {
      created = parsePage(currentContent, { space }).meta.created;
    } catch {
      created = undefined;
    }
  }

  const parsed = parsePage(content, { space, created });
  if (created) parsed.meta.created = created;
  const serialized = serializePage(parsed.meta, parsed.body, parsed.extra);
  const size = Buffer.byteLength(serialized);
  if (size > cfg.maxPageBytes) {
    throw new WikiError('TOO_LARGE', `page is ${size} bytes, limit is ${cfg.maxPageBytes}`, {
      path: rel,
      size,
      limit: cfg.maxPageBytes,
    });
  }

  const used = spaceUsedBytes(cfg, space, full);
  if (used + size > cfg.maxSpaceBytes) {
    throw new WikiError('TOO_LARGE', `space would exceed ${cfg.maxSpaceBytes} bytes`, {
      used,
      size,
      limit: cfg.maxSpaceBytes,
    });
  }

  atomicWriteFile(full, serialized, cfg.maxPageBytes);
  const revisionId = recordRevision(cfg, space, rel, serialized, {
    operation: options.operation ?? (exists ? 'update' : 'write'),
    summary: options.summary ?? (exists ? 'update page' : 'create page'),
    author: options.author ?? 'mcp',
  });
  appendLog(cfg, space, {
    operation: options.operation ?? (exists ? 'update' : 'write'),
    path: rel,
    sha: sha256(serialized),
    author: options.author ?? 'mcp',
    summary: options.summary ?? (exists ? 'update page' : 'create page'),
  });
  rebuildSpaceIndex(cfg, space);

  return {
    path: rel,
    sha: sha256(serialized),
    size,
    created: !exists,
    updated: parsed.meta.updated,
    revisionId,
  };
}

export function patchPage(
  cfg: WikiConfig,
  space: string,
  pagePath: string,
  oldText: string,
  newText: string,
  options: WriteOptions & { replaceAll?: boolean } = {},
): WriteResult {
  if (typeof oldText !== 'string' || oldText === '') {
    throw new WikiError('INVALID_ARGUMENT', 'old_text must be a non-empty string');
  }
  if (!options.baseSha) {
    throw new WikiError('CONFLICT', 'base_sha is required when patching a page', {
      path: pagePath,
    });
  }
  const rel = normalizePagePath(pagePath);
  const full = resolvePageFile(cfg, space, rel);
  if (!fs.existsSync(full)) {
    throw new WikiError('NOT_FOUND', `page "${rel}" does not exist`, { path: rel });
  }
  const content = readText(full);
  const currentSha = sha256(content);
  if (options.baseSha !== currentSha) {
    throw new WikiError('CONFLICT', 'base_sha does not match the current page', {
      path: rel,
      currentSha,
      providedSha: options.baseSha,
    });
  }
  const occurrences = content.split(oldText).length - 1;
  if (occurrences === 0) {
    throw new WikiError('NOT_FOUND', 'old_text was not found in the page', { path: rel });
  }
  if (occurrences > 1 && !options.replaceAll) {
    throw new WikiError('PATCH_AMBIGUOUS', 'old_text occurs more than once; pass replace_all', {
      path: rel,
      occurrences,
    });
  }
  const next = options.replaceAll
    ? content.split(oldText).join(newText)
    : content.replace(oldText, newText);
  return writePage(cfg, space, rel, next, {
    baseSha: currentSha,
    summary: options.summary ?? 'patch page',
    author: options.author,
    operation: 'patch',
  });
}

export interface DeleteResult {
  path: string;
  trashedTo: string;
  sha: string;
}

export function deletePage(
  cfg: WikiConfig,
  space: string,
  pagePath: string,
  options: WriteOptions = {},
): DeleteResult {
  const rel = normalizePagePath(pagePath);
  const full = resolvePageFile(cfg, space, rel);
  if (!fs.existsSync(full)) {
    throw new WikiError('NOT_FOUND', `page "${rel}" does not exist`, { path: rel });
  }
  const content = readText(full);
  const currentSha = sha256(content);
  if (options.baseSha && options.baseSha !== currentSha) {
    throw new WikiError('CONFLICT', 'base_sha does not match the current page', {
      path: rel,
      currentSha,
      providedSha: options.baseSha,
    });
  }

  recordRevision(cfg, space, rel, content, {
    operation: 'delete',
    summary: options.summary ?? 'delete page',
    author: options.author ?? 'mcp',
  });

  const paths = spacePaths(cfg, space);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const name = `${stamp}__${rel.replace(/^wiki\//, '').replace(/\//g, '__')}`;
  const trashed = resolveInside(paths.trash, name);
  fs.mkdirSync(paths.trash, { recursive: true });
  fs.renameSync(full, trashed);
  const trashedTo = `wiki/.trash/${name}`;

  appendLog(cfg, space, {
    operation: 'delete',
    path: rel,
    sha: currentSha,
    author: options.author ?? 'mcp',
    summary: options.summary ?? 'delete page',
  });
  rebuildSpaceIndex(cfg, space);
  return { path: rel, trashedTo, sha: currentSha };
}

export function pageHistory(
  cfg: WikiConfig,
  space: string,
  pagePath: string,
  limit = 20,
): RevisionRecord[] {
  const rel = normalizePagePath(pagePath);
  return getDb(cfg)
    .prepare(
      `SELECT id, space, path, sha, summary, author, operation, created, size, content
       FROM revisions WHERE space = ? AND path = ?
       ORDER BY created DESC, id DESC LIMIT ?`,
    )
    .all(space, rel, limit) as RevisionRecord[];
}

export function getRevision(cfg: WikiConfig, space: string, revisionId: string): RevisionRecord {
  const row = getDb(cfg)
    .prepare(
      `SELECT id, space, path, sha, summary, author, operation, created, size, content
       FROM revisions WHERE space = ? AND id = ?`,
    )
    .get(space, revisionId) as RevisionRecord | undefined;
  if (!row) {
    throw new WikiError('NOT_FOUND', `revision "${revisionId}" does not exist`, {
      revision: revisionId,
    });
  }
  return row;
}

export function revertPage(
  cfg: WikiConfig,
  space: string,
  pagePath: string,
  revisionId: string,
  options: WriteOptions = {},
): WriteResult {
  const revision = getRevision(cfg, space, revisionId);
  const rel = normalizePagePath(pagePath);
  if (revision.path !== rel) {
    throw new WikiError('INVALID_ARGUMENT', 'revision belongs to a different page', {
      revision: revisionId,
      revisionPath: revision.path,
      path: rel,
    });
  }
  const current = resolvePageFile(cfg, space, rel);
  let baseSha: string | null = null;
  if (fs.existsSync(current)) baseSha = sha256(readText(current));
  return writePage(cfg, space, rel, revision.content, {
    baseSha,
    author: options.author ?? 'mcp',
    operation: 'revert',
    summary: options.summary ?? `revert to ${revisionId}`,
  });
}

export function appendLog(
  cfg: WikiConfig,
  space: string,
  entry: {
    operation: string;
    path: string;
    sha?: string | null;
    author: string;
    summary: string;
    created?: string;
  },
): void {
  ensureSpace(cfg, space);
  const paths = spacePaths(cfg, space);
  let text = fs.existsSync(paths.log) ? readText(paths.log) : buildLogHeader(space);
  if (!text.endsWith('\n')) text += '\n';
  const line = formatLogEntry(entry);
  atomicWriteFile(paths.log, text + line, cfg.maxSpaceBytes);
}

export function recordRevision(
  cfg: WikiConfig,
  space: string,
  pagePath: string,
  content: string,
  info: { operation: string; summary: string; author: string },
): string {
  const paths = spacePaths(cfg, space);
  const created = new Date().toISOString();
  const id = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const dir = resolveInside(paths.revisions, pagePath);
  const record: RevisionRecord = {
    id,
    space,
    path: pagePath,
    sha: sha256(content),
    summary: info.summary,
    author: info.author,
    operation: info.operation,
    created,
    size: Buffer.byteLength(content),
    content,
  };
  atomicWriteFile(
    path.join(dir, `${id}.json`),
    JSON.stringify(record, null, 2),
    Math.max(cfg.maxPageBytes * 2, 2 * 1024 * 1024),
  );
  return id;
}

function checkBaseSha(
  rel: string,
  exists: boolean,
  currentSha: string | null,
  baseSha: string | null | undefined,
): void {
  if (exists) {
    if (!baseSha) {
      throw new WikiError('CONFLICT', 'base_sha is required when updating an existing page', {
        path: rel,
        currentSha,
      });
    }
    if (baseSha !== currentSha) {
      throw new WikiError('CONFLICT', 'base_sha does not match the current page', {
        path: rel,
        currentSha,
        providedSha: baseSha,
      });
    }
    return;
  }
  if (baseSha) {
    throw new WikiError('CONFLICT', 'page does not exist; omit base_sha to create it', {
      path: rel,
      currentSha: null,
      providedSha: baseSha,
    });
  }
}

function spaceUsedBytes(cfg: WikiConfig, space: string, excludeFile: string): number {
  const paths = spacePaths(cfg, space);
  let total = 0;
  const stack = [paths.wiki, paths.raw];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.')) continue;
        stack.push(full);
      } else if (entry.isFile() && full !== excludeFile) {
        total += fs.statSync(full).size;
      }
    }
  }
  return total;
}

export function normalizePagePathForTool(pagePath: string): string {
  return normalizePagePath(pagePath);
}

export function sortMeta(meta: PageMeta): PageMeta {
  return { ...meta, tags: [...meta.tags], sources: [...meta.sources] };
}

export function spaceRelativeWikiPath(full: string, cfg: WikiConfig, space: string): string {
  return `wiki/${toPosixPath(path.relative(spacePaths(cfg, space).wiki, full))}`;
}
