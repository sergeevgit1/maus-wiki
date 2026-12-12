import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = path.join(REPO_ROOT, 'dist', 'src', 'index.js');
const hasBuild = fs.existsSync(ENTRY);
if (!hasBuild && process.env.MAUS_WIKI_SKIP_MCP !== '1') {
  throw new Error(
    'MCP end-to-end test needs dist/src/index.js. Run `npm run build` first, or set MAUS_WIKI_SKIP_MCP=1 to skip it deliberately.',
  );
}

interface ToolClient {
  client: Client;
  root: string;
  transport: StdioClientTransport;
}

let ctx: ToolClient;

function body(title: string, sources: string[], text: string): string {
  return [
    '---',
    `title: ${JSON.stringify(title)}`,
    `description: ${JSON.stringify(`Synthetic page about ${title}`)}`,
    'tags: [synthetic]',
    'space: default',
    'created: "2026-02-02T00:00:00.000Z"',
    `sources: ${JSON.stringify(sources)}`,
    'status: active',
    'owner: "e2e"',
    '---',
    '',
    text,
    '',
  ].join('\n');
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<any> {
  const result = (await ctx.client.callTool({ name, arguments: args })) as any;
  const block = result.content?.find((item: any) => item.type === 'text');
  return { isError: result.isError === true, data: block ? JSON.parse(block.text) : null };
}

describe.skipIf(!hasBuild)('MCP server over stdio', () => {
  beforeAll(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'maus-wiki-e2e-'));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [ENTRY, '--root', root],
      stderr: 'ignore',
    });
    const client = new Client({ name: 'maus-wiki-test', version: '0.0.0' });
    await client.connect(transport);
    ctx = { client, root, transport };
  });

  afterAll(async () => {
    if (!ctx) return;
    await ctx.client.close();
    fs.rmSync(ctx.root, { recursive: true, force: true });
  });

  it('answers initialize with at least 14 tools', async () => {
    const tools = await ctx.client.listTools();
    expect(tools.tools.length).toBeGreaterThanOrEqual(14);
    const names = tools.tools.map((tool) => tool.name);
    for (const required of [
      'wiki_spaces_list',
      'wiki_space_create',
      'wiki_search',
      'wiki_read',
      'wiki_write',
      'wiki_patch',
      'wiki_delete',
      'wiki_history',
      'wiki_revision_get',
      'wiki_revert',
      'wiki_backlinks',
      'wiki_sources_list',
      'wiki_source_register',
      'wiki_index_rebuild',
      'wiki_lint',
      'wiki_log_append',
      'wiki_context',
    ]) {
      expect(names).toContain(required);
    }
  });

  it('runs the source -> page -> index -> search -> lint scenario', async () => {
    const rawDir = path.join(ctx.root, 'spaces', 'default', 'raw');
    fs.mkdirSync(rawDir, { recursive: true });
    fs.writeFileSync(path.join(rawDir, 'interview.md'), 'The ferry interview mentions the harbour.');
    fs.writeFileSync(path.join(rawDir, 'spec.txt'), 'Specification for the ferry booking flow.');
    fs.writeFileSync(path.join(rawDir, 'meeting.md'), 'Meeting notes about harbour logistics.');

    for (const file of ['interview.md', 'spec.txt', 'meeting.md']) {
      const registered = await call('wiki_source_register', { path: `raw/${file}` });
      expect(registered.isError).toBe(false);
      expect(registered.data.source.sha256).toMatch(/^[a-f0-9]{64}$/);
    }

    const pages = [
      ['ferry.md', 'Ferry flow', ['raw/spec.txt'], 'Booking a ferry at the harbour.'],
      ['interview.md', 'Interview notes', ['raw/interview.md'], 'The ferry interview transcript.'],
      ['meeting.md', 'Meeting notes', ['raw/meeting.md'], 'Harbour logistics decisions.'],
    ] as const;
    for (const [name, title, sources, text] of pages) {
      const written = await call('wiki_write', {
        path: name,
        content: body(title, [...sources], text),
        summary: 'scenario page',
      });
      expect(written.isError).toBe(false);
      expect(written.data.sha).toMatch(/^[a-f0-9]{64}$/);
    }

    const rebuilt = await call('wiki_index_rebuild', {});
    expect(rebuilt.isError).toBe(false);

    const found = await call('wiki_search', { query: 'harbour' });
    expect(found.data.hits.map((hit: any) => hit.path)).toContain('wiki/ferry.md');
    expect(found.data.searched_raw).toBe(false);
    const raw = await call('wiki_search', { query: 'specification', include_raw: true });
    expect(raw.data.hits.some((hit: any) => hit.kind === 'raw')).toBe(true);
    expect(raw.data.searched_raw).toBe(true);

    const sourcesList = await call('wiki_sources_list', {});
    const specSource = sourcesList.data.sources.find((entry: any) => entry.path === 'raw/spec.txt');
    expect(specSource.cited_by).toEqual(['wiki/ferry.md']);
    const unusedSource = sourcesList.data.sources.find((entry: any) => entry.path === 'raw/meeting.md');
    expect(unusedSource.cited_by).toContain('wiki/meeting.md');

    const read = await call('wiki_read', { path: 'ferry.md' });
    expect(read.data.sha).toMatch(/^[a-f0-9]{64}$/);
    const stale = await call('wiki_write', {
      path: 'ferry.md',
      content: body('Ferry flow', ['raw/spec.txt'], 'Changed.'),
      base_sha: 'deadbeef',
    });
    expect(stale.isError).toBe(true);
    expect(stale.data.error.code).toBe('CONFLICT');

    const rawWrite = await call('wiki_write', {
      path: 'raw/evil.md',
      content: body('Evil', [], 'nope'),
    });
    expect(rawWrite.isError).toBe(true);
    expect(rawWrite.data.error.code).toBe('IMMUTABLE');

    const history = await call('wiki_history', { path: 'ferry.md' });
    expect(history.data.revisions.length).toBeGreaterThanOrEqual(1);

    const broken = await call('wiki_write', {
      path: 'broken.md',
      content: body('Broken', ['raw/meeting.md'], 'See [missing](missing.md).'),
    });
    expect(broken.isError).toBe(false);
    const lint = await call('wiki_lint', {});
    expect(lint.data.report.brokenLinks.map((link: any) => link.page)).toContain('wiki/broken.md');
    expect(lint.data.markdown).toContain('Broken links');
  });

  it('serves wiki_context with pages and source excerpts', async () => {
    const context = await call('wiki_context', { query: 'harbour ferry', limit: 3 });
    expect(context.isError).toBe(false);
    expect(context.data.pages.length).toBeGreaterThan(0);
    expect(context.data.pages[0].sha).toMatch(/^[a-f0-9]{64}$/);
  });
});
