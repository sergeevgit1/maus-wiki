#!/usr/bin/env node
/**
 * End-to-end scenario for maus-wiki: 3 sources -> 3 pages -> index -> search ->
 * stale sha rejected -> raw write rejected -> history -> lint.
 *
 * Run after `npm run build`: `node dist/scripts/scenario.js`
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ENTRY = path.join(REPO_ROOT, 'dist', 'src', 'index.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'maus-wiki-scenario-'));
let client: Client | undefined;
let failures = 0;

function check(condition: boolean, label: string, detail?: unknown): void {
  if (condition) {
    console.log(`  ok   ${label}`);
  } else {
    failures += 1;
    console.error(`  FAIL ${label}${detail === undefined ? '' : `: ${JSON.stringify(detail)}`}`);
  }
}

function page(title: string, sources: string[], body: string): string {
  return [
    '---',
    `title: ${JSON.stringify(title)}`,
    `description: ${JSON.stringify(`Scenario page: ${title}`)}`,
    'tags: [scenario]',
    'space: default',
    'created: "2026-01-01T00:00:00.000Z"',
    `sources: ${JSON.stringify(sources)}`,
    'status: active',
    'owner: "scenario"',
    '---',
    '',
    body,
    '',
  ].join('\n');
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<any> {
  const result = (await client!.callTool({ name, arguments: args })) as any;
  const block = result.content?.find((item: any) => item.type === 'text');
  return { isError: result.isError === true, data: block ? JSON.parse(block.text) : null };
}

async function main(): Promise<void> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [ENTRY, '--root', root],
    stderr: 'ignore',
  });
  client = new Client({ name: 'maus-wiki-scenario', version: '0.0.0' });
  await client.connect(transport);
  console.log(`maus-wiki scenario, root: ${root}`);

  const tools = await client.listTools();
  check(tools.tools.length >= 14, `initialize + tools/list (${tools.tools.length} tools)`);

  const rawDir = path.join(root, 'spaces', 'default', 'raw');
  fs.mkdirSync(rawDir, { recursive: true });
  fs.writeFileSync(path.join(rawDir, 'interview.md'), 'The ferry interview mentions the harbour.');
  fs.writeFileSync(path.join(rawDir, 'spec.txt'), 'Specification for the ferry booking flow.');
  fs.writeFileSync(path.join(rawDir, 'meeting.md'), 'Meeting notes about harbour logistics.');

  console.log('\n1. Register three raw sources');
  for (const file of ['interview.md', 'spec.txt', 'meeting.md']) {
    const result = await call('wiki_source_register', { path: `raw/${file}` });
    check(!result.isError && /^[a-f0-9]{64}$/.test(result.data.source.sha256), `registered raw/${file}`);
  }

  console.log('\n2. Write three pages citing their sources');
  const pages: Array<[string, string, string[], string]> = [
    ['ferry.md', 'Ferry flow', ['raw/spec.txt'], 'Booking a ferry at the harbour.'],
    ['interview.md', 'Interview notes', ['raw/interview.md'], 'The ferry interview transcript.'],
    ['meeting.md', 'Meeting notes', ['raw/meeting.md'], 'Harbour logistics decisions.'],
  ];
  for (const [name, title, sources, text] of pages) {
    const result = await call('wiki_write', {
      path: name,
      content: page(title, sources, text),
      summary: 'scenario',
    });
    check(!result.isError && /^[a-f0-9]{64}$/.test(result.data.sha), `wrote wiki/${name}`);
  }

  console.log('\n3. Rebuild the index from files');
  const rebuilt = await call('wiki_index_rebuild', {});
  check(!rebuilt.isError && rebuilt.data.spaces[0].pages === 3, 'index rebuilt', rebuilt.data);
  check(fs.existsSync(path.join(root, 'spaces', 'default', 'index.md')), 'index.md generated');

  console.log('\n4. Search');
  const search = await call('wiki_search', { query: 'harbour' });
  check(
    search.data.hits.some((hit: any) => hit.path === 'wiki/ferry.md'),
    'FTS finds a body word',
    search.data.hits,
  );
  const rawSearch = await call('wiki_search', { query: 'specification', include_raw: true });
  check(rawSearch.data.hits.some((hit: any) => hit.kind === 'raw'), 'raw source searchable with include_raw');

  console.log('\n5. Reject a stale base_sha');
  const stale = await call('wiki_write', {
    path: 'ferry.md',
    content: page('Ferry flow', ['raw/spec.txt'], 'Changed text.'),
    base_sha: 'deadbeef',
  });
  check(stale.isError && stale.data.error.code === 'CONFLICT', 'stale sha rejected with CONFLICT', stale.data);

  console.log('\n6. Reject a write under raw/');
  const rawWrite = await call('wiki_write', {
    path: 'raw/evil.md',
    content: page('Evil', [], 'nope'),
  });
  check(rawWrite.isError && rawWrite.data.error.code === 'IMMUTABLE', 'raw/ write rejected', rawWrite.data);

  console.log('\n7. History');
  const history = await call('wiki_history', { path: 'ferry.md' });
  check(history.data.revisions.length >= 1, `history has ${history.data.revisions.length} revision(s)`);
  const revision = history.data.revisions[0];
  const revisionBody = await call('wiki_revision_get', { revision: revision.id });
  check(revisionBody.data.revision.content.includes('Booking a ferry'), 'revision content readable');

  console.log('\n8. Lint finds a broken link');
  await call('wiki_write', {
    path: 'broken.md',
    content: page('Broken', ['raw/meeting.md'], 'See [missing](missing.md).'),
  });
  const lint = await call('wiki_lint', {});
  check(
    lint.data.report.brokenLinks.some((link: any) => link.page === 'wiki/broken.md'),
    'broken link reported',
    lint.data.report.brokenLinks,
  );

  console.log(`\n${failures === 0 ? 'PASS' : `FAIL: ${failures} check(s)`}`);
  await client.close();
  client = undefined;
  fs.rmSync(root, { recursive: true, force: true });
  if (failures > 0) process.exit(1);
}

main().catch(async (error: unknown) => {
  console.error('scenario failed:', error);
  if (client) await client.close();
  fs.rmSync(root, { recursive: true, force: true });
  process.exit(1);
});
