import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { WikiConfig } from './config.js';
import { WikiError } from './errors.js';
import { lintSpace, lintToMarkdown } from './lint.js';
import { search } from './search/query.js';
import { rebuildAll, rebuildSpaceIndex } from './search/indexer.js';
import { createSpace, listSpaces } from './storage/spaces.js';
import {
  appendLog,
  deletePage,
  getRevision,
  pageHistory,
  patchPage,
  readPage,
  revertPage,
  writePage,
} from './storage/pages.js';
import { listSources, registerSource, sourceText } from './storage/sources.js';
import { captureSource, listCaptures, resolveCapture } from './storage/captures.js';
import { spaceExists, validateSpaceName } from './storage/paths.js';
import { getSourceRow } from './search/query.js';
import { NAME, VERSION } from './version.js';
import { backlinksFor } from './backlinks.js';

const spaceParam = z
  .string()
  .optional()
  .describe('Space name. Defaults to the server default space.');
const authorParam = z.string().optional().describe('Author recorded in the log and revision.');

export function createWikiServer(cfg: WikiConfig): McpServer {
  const server = new McpServer({ name: NAME, version: VERSION });

  server.registerTool(
    'wiki_spaces_list',
    {
      title: 'List wiki spaces',
      description: 'List spaces with page counts, raw source counts and total bytes.',
      inputSchema: {},
    },
    async () => run(async () => ({ spaces: listSpaces(cfg), defaultSpace: cfg.defaultSpace })),
  );

  server.registerTool(
    'wiki_space_create',
    {
      title: 'Create a wiki space',
      description:
        'Create a space with raw/, wiki/, index.md, log.md and AGENTS.md. Errors if it already exists. Disabled in read-only mode.',
      inputSchema: { name: z.string().describe('Space name: letters, digits, dash, underscore.') },
    },
    async ({ name }) =>
      run(async () => {
        requireWritable(cfg, 'wiki_space_create');
        return { space: createSpace(cfg, name) };
      }),
  );

  server.registerTool(
    'wiki_search',
    {
      title: 'Search the wiki',
      description:
        'Full-text search (SQLite FTS5) over page titles, descriptions, tags, bodies and source paths. Searches wiki pages only by default; raw/ source text is included only when include_raw is true. Returns path, title, snippet, score and updated; searched_raw tells whether raw sources were searched.',
      inputSchema: {
        query: z.string().describe('Words to search for.'),
        space: spaceParam,
        limit: z.number().int().min(1).max(100).optional().describe('Max hits, default 10.'),
        include_raw: z.boolean().optional().describe('Also search text of raw/ sources.'),
      },
    },
    async ({ query, space, limit, include_raw }) =>
      run(async () => {
        const resolved = requireSpace(cfg, space);
        return {
          space: resolved,
          query,
          searched_raw: include_raw ?? false,
          hits: search(cfg, resolved, query, limit ?? 10, include_raw ?? false),
        };
      }),
  );

  server.registerTool(
    'wiki_read',
    {
      title: 'Read a page',
      description:
        'Return a page with frontmatter, body, sha, backlinks and source records. Use sha as base_sha when updating.',
      inputSchema: { path: z.string(), space: spaceParam },
    },
    async ({ path, space }) =>
      run(async () => {
        const resolved = requireSpace(cfg, space);
        const page = readPage(cfg, resolved, path);
        return {
          space: resolved,
          path: page.path,
          sha: page.sha,
          size: page.size,
          meta: page.meta,
          body: page.body,
          backlinks: backlinksFor(cfg, resolved, page.path),
          sources: page.meta.sources.map(
            (source) => getSourceRow(cfg, resolved, source) ?? { path: source, registered: false },
          ),
        };
      }),
  );

  server.registerTool(
    'wiki_write',
    {
      title: 'Write a page',
      description:
        'Create or replace a page. Updating an existing page requires base_sha (the sha returned by wiki_read). Rejects writes to raw/, index.md and AGENTS.md, path escapes and oversized pages. Disabled in read-only mode.',
      inputSchema: {
        path: z.string().describe('Page path: "topic.md" or "wiki/topic.md".'),
        content: z.string().describe('Full Markdown with YAML frontmatter.'),
        base_sha: z.string().nullable().optional().describe('Current sha when updating.'),
        summary: z.string().optional(),
        author: authorParam,
        space: spaceParam,
      },
    },
    async ({ path, content, base_sha, summary, author, space }) =>
      run(async () => {
        requireWritable(cfg, 'wiki_write');
        const resolved = requireSpace(cfg, space);
        return {
          space: resolved,
          ...writePage(cfg, resolved, path, content, {
            baseSha: base_sha,
            summary,
            author,
          }),
        };
      }),
  );

  server.registerTool(
    'wiki_patch',
    {
      title: 'Patch a page',
      description:
        'Replace old_text with new_text in a page. Requires base_sha; use replace_all when the text occurs more than once. Disabled in read-only mode.',
      inputSchema: {
        path: z.string(),
        old_text: z.string(),
        new_text: z.string(),
        base_sha: z.string(),
        replace_all: z.boolean().optional(),
        summary: z.string().optional(),
        author: authorParam,
        space: spaceParam,
      },
    },
    async ({ path, old_text, new_text, base_sha, replace_all, summary, author, space }) =>
      run(async () => {
        requireWritable(cfg, 'wiki_patch');
        const resolved = requireSpace(cfg, space);
        return {
          space: resolved,
          ...patchPage(cfg, resolved, path, old_text, new_text, {
            baseSha: base_sha,
            replaceAll: replace_all,
            summary,
            author,
          }),
        };
      }),
  );

  server.registerTool(
    'wiki_delete',
    {
      title: 'Delete a page',
      description:
        'Soft-delete a page into wiki/.trash/ with a revision. The file is never removed from history. Disabled in read-only mode.',
      inputSchema: {
        path: z.string(),
        base_sha: z.string().optional(),
        summary: z.string().optional(),
        author: authorParam,
        space: spaceParam,
      },
    },
    async ({ path, base_sha, summary, author, space }) =>
      run(async () => {
        requireWritable(cfg, 'wiki_delete');
        const resolved = requireSpace(cfg, space);
        return { space: resolved, ...deletePage(cfg, resolved, path, { baseSha: base_sha, summary, author }) };
      }),
  );

  server.registerTool(
    'wiki_history',
    {
      title: 'Page history',
      description: 'List revisions of a page, newest first: id, sha, operation, author, summary, created, size.',
      inputSchema: {
        path: z.string(),
        limit: z.number().int().min(1).max(200).optional(),
        space: spaceParam,
      },
    },
    async ({ path, limit, space }) =>
      run(async () => {
        const resolved = requireSpace(cfg, space);
        const rows = pageHistory(cfg, resolved, path, limit ?? 20).map((revision) => ({
          id: revision.id,
          path: revision.path,
          sha: revision.sha,
          operation: revision.operation,
          author: revision.author,
          summary: revision.summary,
          created: revision.created,
          size: revision.size,
        }));
        return { space: resolved, path, revisions: rows };
      }),
  );

  server.registerTool(
    'wiki_revision_get',
    {
      title: 'Read a revision',
      description: 'Return the full stored content of one revision by id.',
      inputSchema: { revision: z.string(), space: spaceParam },
    },
    async ({ revision, space }) =>
      run(async () => {
        const resolved = requireSpace(cfg, space);
        return { space: resolved, revision: getRevision(cfg, resolved, revision) };
      }),
  );

  server.registerTool(
    'wiki_revert',
    {
      title: 'Revert a page',
      description:
        'Restore a page to a previous revision. Creates a new revision; history is never deleted. Disabled in read-only mode.',
      inputSchema: {
        path: z.string(),
        revision: z.string(),
        summary: z.string().optional(),
        author: authorParam,
        space: spaceParam,
      },
    },
    async ({ path, revision, summary, author, space }) =>
      run(async () => {
        requireWritable(cfg, 'wiki_revert');
        const resolved = requireSpace(cfg, space);
        return {
          space: resolved,
          ...revertPage(cfg, resolved, path, revision, { summary, author }),
        };
      }),
  );

  server.registerTool(
    'wiki_backlinks',
    {
      title: 'Backlinks',
      description: 'List pages that link to a page, using Markdown links and [[wikilinks]].',
      inputSchema: { path: z.string(), space: spaceParam },
    },
    async ({ path, space }) =>
      run(async () => {
        const resolved = requireSpace(cfg, space);
        return { space: resolved, path, backlinks: backlinksFor(cfg, resolved, path) };
      }),
  );

  server.registerTool(
    'wiki_sources_list',
    {
      title: 'List raw sources',
      description:
        'List files in raw/ with sha256, size, registration time, parsed time and citation status. cited_by lists the wiki pages (frontmatter sources) that cite each source.',
      inputSchema: { space: spaceParam },
    },
    async ({ space }) =>
      run(async () => {
        const resolved = requireSpace(cfg, space);
        return {
          space: resolved,
          sources: listSources(cfg, resolved).map(({ citedBy, ...source }) => ({
            ...source,
            cited_by: citedBy,
          })),
        };
      }),
  );

  server.registerTool(
    'wiki_source_register',
    {
      title: 'Register a raw source',
      description:
        'Hash and register a file already placed in raw/. The tool never creates or modifies the source file. Disabled in read-only mode.',
      inputSchema: { path: z.string(), space: spaceParam },
    },
    async ({ path, space }) =>
      run(async () => {
        requireWritable(cfg, 'wiki_source_register');
        const resolved = requireSpace(cfg, space);
        return { space: resolved, source: registerSource(cfg, resolved, path) };
      }),
  );

  server.registerTool(
    'wiki_source_capture',
    {
      title: 'Capture a knowledge candidate',
      description:
        'Accept a candidate from any agent: write it once into raw/<project>/<date>-<slug>-<sha8>.md and register it as a source. Content is stored byte for byte. The same content anywhere in the space is a duplicate: no second file, the existing path is returned. Existing raw files are never overwritten or deleted. Allowed in read-only mode; the keeper resolves the queue.',
      inputSchema: {
        content: z.string().describe('Candidate text, stored as-is. Required and non-empty.'),
        title: z.string().optional().describe('Short title; also drives the file slug. Default "note".'),
        project: z
          .string()
          .optional()
          .describe('Project folder under raw/. Latin letters, digits, dash, underscore. Default "inbox".'),
        agent: z.string().optional().describe('Who sent the candidate.'),
        origin: z.string().optional().describe('Where it came from: chat, email, file, link.'),
        space: spaceParam,
      },
    },
    async ({ content, title, project, agent, origin, space }) =>
      run(async () => {
        const resolved = requireSpace(cfg, space);
        return {
          space: resolved,
          capture: captureSource(cfg, resolved, { content, title, project, agent, origin }),
        };
      }),
  );

  server.registerTool(
    'wiki_captures_list',
    {
      title: 'List knowledge candidates',
      description:
        'The keeper queue. Filter by status: pending (default), ingested, skipped or all. Read-only, allowed in read-only mode.',
      inputSchema: {
        status: z.enum(['pending', 'ingested', 'skipped', 'all']).optional(),
        space: spaceParam,
      },
    },
    async ({ status, space }) =>
      run(async () => {
        const resolved = requireSpace(cfg, space);
        const captures = listCaptures(cfg, resolved, status ?? 'pending');
        return { space: resolved, status: status ?? 'pending', count: captures.length, captures };
      }),
  );

  server.registerTool(
    'wiki_capture_resolve',
    {
      title: 'Resolve a knowledge candidate',
      description:
        'Close one queue entry as ingested or skipped, optionally naming the page and a note. Marks the capture only; raw is never touched. Disabled in read-only mode.',
      inputSchema: {
        path: z.string().describe('Raw path returned by wiki_source_capture.'),
        status: z.enum(['ingested', 'skipped']).describe('Resolve as ingested or skipped.'),
        page: z.string().optional().describe('Wiki page that now carries the knowledge.'),
        note: z.string().optional().describe('Why skipped, or a short remark.'),
        agent: z.string().optional().describe('Who resolved the entry.'),
        space: spaceParam,
      },
    },
    async ({ path, status, page, note, agent, space }) =>
      run(async () => {
        requireWritable(cfg, 'wiki_capture_resolve');
        const resolved = requireSpace(cfg, space);
        return {
          space: resolved,
          capture: resolveCapture(cfg, resolved, path, status, { page, note, by: agent }),
        };
      }),
  );

  server.registerTool(
    'wiki_index_rebuild',
    {
      title: 'Rebuild the index',
      description:
        'Rebuild index.md and the SQLite cache from files. Use after manual edits or if the cache is lost. In read-only mode only the search cache is rebuilt; index.md and log.md are left untouched.',
      inputSchema: { space: spaceParam },
    },
    async ({ space }) =>
      run(async () => {
        if (cfg.readOnly) {
          if (space) {
            const resolved = requireSpace(cfg, space);
            const result = rebuildSpaceIndex(cfg, resolved, { writeIndex: false });
            return { read_only: true, index_md_written: false, spaces: [result] };
          }
          return {
            read_only: true,
            index_md_written: false,
            spaces: rebuildAll(cfg, { writeIndex: false }),
          };
        }
        if (space) {
          const resolved = requireSpace(cfg, space);
          const result = rebuildSpaceIndex(cfg, resolved);
          appendLog(cfg, resolved, {
            operation: 'reindex',
            path: 'index.md',
            author: 'mcp',
            summary: `index rebuilt: ${result.pages} pages, ${result.rawFiles} sources`,
          });
          return { spaces: [result] };
        }
        return { spaces: rebuildAll(cfg) };
      }),
  );

  server.registerTool(
    'wiki_lint',
    {
      title: 'Lint the wiki',
      description:
        'Report broken links, orphans, empty pages, duplicate titles, pages without a source and stale pages. Returns JSON and Markdown.',
      inputSchema: {
        space: spaceParam,
        include_markdown: z.boolean().optional().describe('Include a Markdown rendering. Default true.'),
      },
    },
    async ({ space, include_markdown }) =>
      run(async () => {
        const resolved = requireSpace(cfg, space);
        rebuildSpaceIndex(cfg, resolved, { writeIndex: !cfg.readOnly });
        const report = lintSpace(cfg, resolved);
        return {
          space: resolved,
          report,
          markdown: include_markdown === false ? undefined : lintToMarkdown(report),
        };
      }),
  );

  server.registerTool(
    'wiki_log_append',
    {
      title: 'Append to the log',
      description: 'Append one entry to log.md. Disabled in read-only mode.',
      inputSchema: {
        entry: z.string().describe('What happened.'),
        operation: z.string().optional().describe('Operation name, default "note".'),
        path: z.string().optional().describe('Related page or source path.'),
        author: authorParam,
        space: spaceParam,
      },
    },
    async ({ entry, operation, path, author, space }) =>
      run(async () => {
        requireWritable(cfg, 'wiki_log_append');
        const resolved = requireSpace(cfg, space);
        appendLog(cfg, resolved, {
          operation: operation ?? 'note',
          path: path ?? '-',
          author: author ?? 'mcp',
          summary: entry,
        });
        return { space: resolved, ok: true };
      }),
  );

  server.registerTool(
    'wiki_context',
    {
      title: 'Build answer context',
      description:
        'Return the most relevant pages (full text, budgeted) and raw source excerpts for a question. Search only; no generation.',
      inputSchema: {
        query: z.string(),
        space: spaceParam,
        limit: z.number().int().min(1).max(20).optional().describe('Max pages, default 5.'),
        include_sources: z.boolean().optional().describe('Include raw source excerpts, default true.'),
        max_chars: z.number().int().min(500).max(200000).optional(),
      },
    },
    async ({ query, space, limit, include_sources, max_chars }) =>
      run(async () => {
        const resolved = requireSpace(cfg, space);
        const budget = max_chars ?? 24000;
        const hits = search(cfg, resolved, query, (limit ?? 5) * 3, include_sources ?? true);
        let used = 0;
        const pages: Array<{
          path: string;
          title: string;
          sha: string;
          updated: string;
          body: string;
          truncated: boolean;
        }> = [];
        for (const hit of hits) {
          if (hit.kind !== 'page') continue;
          if (pages.length >= (limit ?? 5)) break;
          const page = readPage(cfg, resolved, hit.path);
          const room = budget - used;
          if (room <= 0) break;
          const body = page.body.slice(0, room);
          pages.push({
            path: page.path,
            title: page.meta.title,
            sha: page.sha,
            updated: page.meta.updated,
            body,
            truncated: body.length < page.body.length,
          });
          used += body.length;
        }
        const sources = (include_sources ?? true)
          ? hits
              .filter((hit) => hit.kind === 'raw')
              .slice(0, 5)
              .map((hit) => ({
                path: hit.path,
                excerpt: sourceText(cfg, resolved, hit.path, Math.max(200, Math.min(2000, budget - used))),
              }))
          : [];
        return { space: resolved, query, pages, sources };
      }),
  );

  return server;
}

type ToolOutput = Record<string, unknown>;

async function run(fn: () => Promise<ToolOutput> | ToolOutput): Promise<CallToolResult> {
  try {
    const data = await fn();
    return {
      content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    };
  } catch (error) {
    return errorResult(error);
  }
}

function errorResult(error: unknown): CallToolResult {
  let wikiError: WikiError;
  if (error instanceof WikiError) {
    wikiError = error;
  } else {
    const message = error instanceof Error ? error.message : String(error);
    wikiError = new WikiError('INVALID_ARGUMENT', sanitize(message));
  }
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ ok: false, ...wikiError.toJSON() }, null, 2) }],
  };
}

function sanitize(message: string): string {
  return message
    .replace(/(?:\/[\w.@+-]+){2,}/g, '<path>')
    .replace(/[A-Za-z]:\\[^\s'"]+/g, '<path>');
}

function requireSpace(cfg: WikiConfig, space: string | undefined): string {
  const resolved = space ?? cfg.defaultSpace;
  validateSpaceName(resolved);
  if (!spaceExists(cfg, resolved)) {
    throw new WikiError('NOT_FOUND', `space "${resolved}" does not exist`, { space: resolved });
  }
  return resolved;
}

function requireWritable(cfg: WikiConfig, tool: string): void {
  if (!cfg.readOnly) return;
  throw new WikiError('READ_ONLY', `"${tool}" is disabled: this server runs in read-only mode`, {
    tool,
    hint: 'Change the wiki with a server that has read-only mode off.',
  });
}

