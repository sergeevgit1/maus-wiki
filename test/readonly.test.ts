import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { parseArgs } from '../src/index.js';
import { closeDb } from '../src/search/db.js';
import { rebuildSpaceIndex } from '../src/search/indexer.js';
import { writePage } from '../src/storage/pages.js';
import { ensureDefaultSpace } from '../src/storage/spaces.js';
import { pageContent } from './helpers.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = path.join(REPO_ROOT, 'dist', 'src', 'index.js');
const hasBuild = fs.existsSync(ENTRY);

interface ReadOnlyClient {
  client: Client;
  root: string;
  transport: StdioClientTransport;
}

let ctx: ReadOnlyClient;
let indexBefore = '';
let logBefore = '';
let pageBefore = '';

async function call(name: string, args: Record<string, unknown> = {}): Promise<any> {
  const result = (await ctx.client.callTool({ name, arguments: args })) as any;
  const block = result.content?.find((item: any) => item.type === 'text');
  return { isError: result.isError === true, data: block ? JSON.parse(block.text) : null };
}

function spaceFile(...parts: string[]): string {
  return path.join(ctx.root, 'spaces', 'default', ...parts);
}

describe('read-only flag parsing', () => {
  it('turns on with --read-only and off with --read-only=false', () => {
    expect(parseArgs(['--read-only']).readOnly).toBe(true);
    expect(parseArgs(['--read-only=false']).readOnly).toBe(false);
    expect(parseArgs(['--root', '/tmp/wiki']).readOnly).toBeUndefined();
  });

  it('rejects an unknown boolean spelling', () => {
    expect(() => parseArgs(['--read-only=maybe'])).toThrow(/MAUS_WIKI_READ_ONLY|--read-only/);
  });

  describe('MAUS_WIKI_READ_ONLY', () => {
    const previous = process.env.MAUS_WIKI_READ_ONLY;
    afterEach(() => {
      if (previous === undefined) delete process.env.MAUS_WIKI_READ_ONLY;
      else process.env.MAUS_WIKI_READ_ONLY = previous;
    });

    it('is read by loadConfig', () => {
      process.env.MAUS_WIKI_READ_ONLY = '1';
      expect(loadConfig({ root: '/tmp/wiki' }).readOnly).toBe(true);
      process.env.MAUS_WIKI_READ_ONLY = 'off';
      expect(loadConfig({ root: '/tmp/wiki' }).readOnly).toBe(false);
    });

    it('lets an explicit option win over the environment', () => {
      process.env.MAUS_WIKI_READ_ONLY = '1';
      expect(loadConfig({ root: '/tmp/wiki', readOnly: false }).readOnly).toBe(false);
    });

    it('rejects an unknown value instead of guessing', () => {
      process.env.MAUS_WIKI_READ_ONLY = 'perhaps';
      expect(() => loadConfig({ root: '/tmp/wiki' })).toThrow(/MAUS_WIKI_READ_ONLY/);
    });
  });
});

describe.skipIf(!hasBuild)('read-only MCP server', () => {
  beforeAll(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'maus-wiki-readonly-'));
    const cfg = loadConfig({ root });
    ensureDefaultSpace(cfg);
    const rawFile = path.join(root, 'spaces', 'default', 'raw', 'interview.md');
    fs.mkdirSync(path.dirname(rawFile), { recursive: true });
    fs.writeFileSync(rawFile, 'The harbour interview mentions ferries.');
    writePage(
      cfg,
      'default',
      'page.md',
      pageContent({
        title: 'Harbour notes',
        sources: ['raw/interview.md'],
        body: 'Ferries run from the harbour every morning.',
      }),
      { author: 'setup' },
    );
    rebuildSpaceIndex(cfg, 'default');
    closeDb(root);

    indexBefore = fs.readFileSync(path.join(root, 'spaces', 'default', 'index.md'), 'utf8');
    logBefore = fs.readFileSync(path.join(root, 'spaces', 'default', 'log.md'), 'utf8');
    pageBefore = fs.readFileSync(path.join(root, 'spaces', 'default', 'wiki', 'page.md'), 'utf8');

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [ENTRY, '--root', root, '--read-only'],
      stderr: 'ignore',
    });
    const client = new Client({ name: 'maus-wiki-readonly-test', version: '0.0.0' });
    await client.connect(transport);
    ctx = { client, root, transport };
  });

  afterAll(async () => {
    if (!ctx) return;
    await ctx.client.close();
    fs.rmSync(ctx.root, { recursive: true, force: true });
  });

  it('still advertises the full tool list', async () => {
    const tools = await ctx.client.listTools();
    const names = tools.tools.map((tool) => tool.name);
    expect(names).toHaveLength(20);
    expect(names).toContain('wiki_write');
    expect(names).toContain('wiki_read');
    expect(names).toContain('wiki_source_capture');
    expect(names).toContain('wiki_captures_list');
    expect(names).toContain('wiki_capture_resolve');
  });

  it('rejects every mutating tool with code READ_ONLY', async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      [
        'wiki_write',
        {
          path: 'blocked.md',
          content: pageContent({ title: 'Blocked', sources: ['raw/interview.md'] }),
        },
      ],
      ['wiki_patch', { path: 'page.md', old_text: 'Ferries', new_text: 'Boats', base_sha: 'x' }],
      ['wiki_delete', { path: 'page.md' }],
      ['wiki_revert', { path: 'page.md', revision: 'rev-1' }],
      ['wiki_source_register', { path: 'raw/interview.md' }],
      ['wiki_capture_resolve', { path: 'raw/inbox/x.md', status: 'ingested' }],
      ['wiki_log_append', { entry: 'should not be written' }],
      ['wiki_space_create', { name: 'forbidden' }],
    ];

    for (const [name, args] of cases) {
      const result = await call(name, args);
      expect(result.isError, `${name} should be refused`).toBe(true);
      expect(result.data.error.code, `${name} should answer READ_ONLY`).toBe('READ_ONLY');
      expect(result.data.error.details.tool).toBe(name);
    }
  });

  it('accepts a knowledge candidate and shows it in the queue', async () => {
    const captured = await call('wiki_source_capture', {
      content: 'Reader fact about ferries and tides.',
      title: 'Reader fact',
      project: 'inbox',
      agent: 'reader-bot',
      origin: 'chat',
    });
    expect(captured.isError).toBe(false);
    expect(captured.data.capture.status).toBe('captured');
    expect(captured.data.capture.path).toMatch(/^raw\/inbox\/\d{4}-\d{2}-\d{2}-reader-fact-[0-9a-f]{8}\.md$/);
    expect(fs.existsSync(spaceFile(...captured.data.capture.path.split('/')))).toBe(true);

    const queue = await call('wiki_captures_list', {});
    expect(queue.isError).toBe(false);
    expect(queue.data.status).toBe('pending');
    expect(queue.data.captures.map((entry: any) => entry.path)).toContain(captured.data.capture.path);

    const sources = await call('wiki_sources_list', {});
    expect(sources.data.sources.map((entry: any) => entry.path)).toContain(captured.data.capture.path);

    const duplicate = await call('wiki_source_capture', { content: 'Reader fact about ferries and tides.' });
    expect(duplicate.data.capture.status).toBe('duplicate');
    expect(duplicate.data.capture.path).toBe(captured.data.capture.path);
  });

  it('leaves pages, index.md and log.md byte-for-byte unchanged', () => {
    expect(fs.readFileSync(spaceFile('wiki', 'page.md'), 'utf8')).toBe(pageBefore);
    expect(fs.readFileSync(spaceFile('index.md'), 'utf8')).toBe(indexBefore);
    expect(fs.readFileSync(spaceFile('log.md'), 'utf8')).toBe(logBefore);
    expect(fs.existsSync(spaceFile('wiki', 'blocked.md'))).toBe(false);
    expect(fs.existsSync(path.join(ctx.root, 'spaces', 'forbidden'))).toBe(false);
  });

  it('still reads, searches and builds context', async () => {
    const read = await call('wiki_read', { path: 'page.md' });
    expect(read.isError).toBe(false);
    expect(read.data.body).toContain('Ferries run from the harbour');

    const search = await call('wiki_search', { query: 'harbour' });
    expect(search.isError).toBe(false);
    expect(search.data.searched_raw).toBe(false);
    expect(search.data.hits.map((hit: any) => hit.path)).toContain('wiki/page.md');

    const context = await call('wiki_context', { query: 'harbour ferries', limit: 2 });
    expect(context.isError).toBe(false);
    expect(context.data.pages.length).toBeGreaterThan(0);

    const sources = await call('wiki_sources_list', {});
    expect(sources.data.sources.map((entry: any) => entry.path)).toContain('raw/interview.md');

    const spaces = await call('wiki_spaces_list', {});
    expect(spaces.data.spaces[0].name).toBe('default');
  });

  it('rebuilds only the search cache and leaves index.md and log.md alone', async () => {
    const rebuilt = await call('wiki_index_rebuild', {});
    expect(rebuilt.isError).toBe(false);
    expect(rebuilt.data.read_only).toBe(true);
    expect(rebuilt.data.index_md_written).toBe(false);
    expect(rebuilt.data.spaces[0].pages).toBe(1);
    expect(fs.readFileSync(spaceFile('index.md'), 'utf8')).toBe(indexBefore);
    expect(fs.readFileSync(spaceFile('log.md'), 'utf8')).toBe(logBefore);

    const search = await call('wiki_search', { query: 'ferries' });
    expect(search.data.hits.map((hit: any) => hit.path)).toContain('wiki/page.md');
  });

  it('lints without rewriting index.md', async () => {
    const lint = await call('wiki_lint', {});
    expect(lint.isError).toBe(false);
    expect(lint.data.report).toBeTruthy();
    expect(fs.readFileSync(spaceFile('index.md'), 'utf8')).toBe(indexBefore);
  });
});
