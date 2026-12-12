import { parseDocument, stringify } from 'yaml';
import { WikiError } from '../errors.js';
import { PAGE_STATUSES, type PageMeta, type PageStatus } from '../types.js';
import { normalizeRawPath } from './paths.js';

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

export interface ParsedPage {
  meta: PageMeta;
  body: string;
  extra: Record<string, unknown>;
}

export interface ValidateOptions {
  space: string;
  /** Existing creation time, preserved on updates. */
  created?: string;
  now?: Date;
  /** Force the space field to the space that owns the file. */
  strictSpace?: boolean;
  /** Keep the stored `updated` value instead of stamping the read time. */
  preserveUpdated?: boolean;
}

/**
 * Parse and validate page Markdown. `space`, `created` and `updated` are
 * filled in when absent; every other schema field must be provided.
 */
export function parsePage(content: string, options: ValidateOptions): ParsedPage {
  if (typeof content !== 'string') {
    throw new WikiError('INVALID_FRONTMATTER', 'content must be a string');
  }
  const match = FRONTMATTER.exec(content);
  if (!match) {
    throw new WikiError(
      'INVALID_FRONTMATTER',
      'content must start with a YAML frontmatter block delimited by "---"',
      { field: 'frontmatter' },
    );
  }
  let data: unknown;
  try {
    const doc = parseDocument(match[1] ?? '');
    if (doc.errors.length > 0) {
      throw new Error(doc.errors[0]?.message ?? 'invalid YAML');
    }
    data = doc.toJS();
  } catch (error) {
    throw new WikiError('INVALID_FRONTMATTER', 'frontmatter is not valid YAML', {
      field: 'frontmatter',
      reason: error instanceof Error ? error.message.split('\n')[0] : String(error),
    });
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new WikiError('INVALID_FRONTMATTER', 'frontmatter must be a YAML mapping', {
      field: 'frontmatter',
    });
  }
  const raw = data as Record<string, unknown>;
  const nowIso = (options.now ?? new Date()).toISOString();

  const title = requireString(raw, 'title', 200);
  const description = requireString(raw, 'description', 1000);
  const owner = requireString(raw, 'owner', 120);
  const status = requireStatus(raw, 'status');
  const tags = requireStringArray(raw, 'tags');
  const sourcesRaw = requireStringArray(raw, 'sources');
  const sources = sourcesRaw.map((source) => normalizeRawPath(source));

  const created = optionalDate(raw, 'created') ?? options.created ?? nowIso;
  const storedUpdated = optionalDate(raw, 'updated');
  const updated = options.preserveUpdated && storedUpdated ? storedUpdated : nowIso;
  const space = requireSpace(raw, options.space);

  const meta: PageMeta = {
    title,
    description,
    tags,
    space,
    created,
    updated,
    sources,
    status,
    owner,
  };
  const extra: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!(key in meta)) extra[key] = value;
  }
  const body = content.slice(match[0].length).replace(/^\r?\n/, '');
  return { meta, body, extra };
}

export function serializePage(meta: PageMeta, body: string, extra: Record<string, unknown> = {}): string {
  const data: Record<string, unknown> = { ...extra, ...meta };
  const yaml = stringify(data, { lineWidth: 0 }).trimEnd();
  const text = body.endsWith('\n') || body === '' ? body : `${body}\n`;
  return `---\n${yaml}\n---\n\n${text}`;
}

function requireString(raw: Record<string, unknown>, field: string, maxLength: number): string {
  const value = raw[field];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new WikiError('INVALID_FRONTMATTER', `frontmatter field "${field}" must be a non-empty string`, {
      field,
    });
  }
  if (value.length > maxLength) {
    throw new WikiError('INVALID_FRONTMATTER', `frontmatter field "${field}" is too long`, {
      field,
      limit: maxLength,
    });
  }
  return value.trim();
}

function requireStringArray(raw: Record<string, unknown>, field: string): string[] {
  const value = raw[field];
  if (value === undefined || value === null) {
    throw new WikiError('INVALID_FRONTMATTER', `frontmatter field "${field}" must be a list of strings`, {
      field,
    });
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new WikiError('INVALID_FRONTMATTER', `frontmatter field "${field}" must be a list of strings`, {
      field,
    });
  }
  return value as string[];
}

function requireStatus(raw: Record<string, unknown>, field: string): PageStatus {
  const value = raw[field];
  if (typeof value !== 'string' || !PAGE_STATUSES.includes(value as PageStatus)) {
    throw new WikiError(
      'INVALID_FRONTMATTER',
      `frontmatter field "${field}" must be one of: ${PAGE_STATUSES.join(', ')}`,
      { field, allowed: PAGE_STATUSES },
    );
  }
  return value as PageStatus;
}

function optionalDate(raw: Record<string, unknown>, field: string): string | undefined {
  const value = raw[field];
  if (value === undefined) return undefined;
  if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) return value;
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  throw new WikiError('INVALID_FRONTMATTER', `frontmatter field "${field}" must be a date`, { field });
}

function requireSpace(raw: Record<string, unknown>, expected: string): string {
  const value = raw.space;
  if (value === undefined || value === null || value === '') return expected;
  if (typeof value !== 'string' || value !== expected) {
    throw new WikiError('INVALID_FRONTMATTER', `frontmatter field "space" must be "${expected}"`, {
      field: 'space',
      expected,
    });
  }
  return expected;
}

export function buildAgentsMd(space: string): string {
  return `# AGENTS.md — ${space}

Rules for agents working in this wiki. This file is generated and cannot be
rewritten through \`wiki_write\`.

## Layout

- \`raw/\` — originals. Any agent may send a knowledge candidate with
  \`wiki_source_capture\`; a file is written once with its sha256 and is never
  overwritten or deleted. The keeper reads the queue and distributes knowledge.
- \`wiki/\` — pages. Create and update them with \`wiki_write\` / \`wiki_patch\`.
- \`index.md\` — generated catalogue. Rebuild with \`wiki_index_rebuild\`.
- \`log.md\` — append-only operation log.

## Page schema

Every page starts with YAML frontmatter:

\`\`\`yaml
---
title: "Page title"
description: "One line about the page"
tags: []
space: "${space}"
created: "2026-01-01T00:00:00.000Z"
updated: "2026-01-01T00:00:00.000Z"
sources: []
status: active
owner: "agent"
---
\`\`\`

\`status\` is one of \`draft\`, \`active\`, \`stale\`. Reference sources as paths
inside \`raw/\`, for example \`raw/interview.md\`.

## Workflow

1. Read \`index.md\` and search with \`wiki_search\` before writing.
2. Send a new candidate with \`wiki_source_capture\`; the keeper resolves it with
   \`wiki_capture_resolve\` after placing it in the structure.
3. Write pages that cite the source in \`sources\`.
4. Rebuild the catalogue with \`wiki_index_rebuild\`.
5. Run \`wiki_lint\` and fix broken links and orphans.

Updates require the current \`base_sha\`; reads return it. Revisions are kept and
\`wiki_revert\` never erases history.
`;
}

export function buildIndexMd(space: string, pages: Array<{ path: string; meta: PageMeta }>): string {
  const sorted = [...pages].sort((a, b) => a.path.localeCompare(b.path));
  const lines: string[] = [
    `# Wiki index — ${space}`,
    '',
    `> Generated by maus-wiki on ${new Date().toISOString()}. Do not edit by hand; run \`wiki_index_rebuild\`.`,
    '',
    `Pages: ${sorted.length}`,
    '',
  ];
  for (const page of sorted) {
    const tags = page.meta.tags.length > 0 ? ` · tags: ${page.meta.tags.join(', ')}` : '';
    const sources = page.meta.sources.length > 0 ? ` · sources: ${page.meta.sources.join(', ')}` : '';
    lines.push(`- [${page.meta.title}](${page.path}) — ${page.meta.description}${tags}${sources}`);
  }
  lines.push('');
  return lines.join('\n');
}

export function buildLogHeader(space: string): string {
  return `# Log — ${space}\n\nAppend-only journal. Newest entries at the bottom.\n\n`;
}

export function formatLogEntry(entry: {
  operation: string;
  path: string;
  sha?: string | null;
  author: string;
  summary: string;
  created?: string;
}): string {
  const created = entry.created ?? new Date().toISOString();
  const sha = entry.sha ? ` · sha ${entry.sha.slice(0, 12)}` : '';
  return `- ${created} · ${entry.operation} · ${entry.path}${sha} · ${entry.author} · ${entry.summary}\n`;
}
