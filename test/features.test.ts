import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WikiError } from '../src/errors.js';
import {
  appendLog,
  deletePage,
  pageHistory,
  patchPage,
  readPage,
  revertPage,
  writePage,
} from '../src/storage/pages.js';
import { buildIndexMd } from '../src/storage/frontmatter.js';
import { rebuildSpaceIndex } from '../src/search/indexer.js';
import { search } from '../src/search/query.js';
import { listSources } from '../src/storage/sources.js';
import { createSpace, listSpaces } from '../src/storage/spaces.js';
import { lintSpace, lintToMarkdown } from '../src/lint.js';
import { backlinksFor } from '../src/backlinks.js';
import { makeWiki, pageContent, spacePath, writeRaw } from './helpers.js';

const cleanupFns: Array<() => void> = [];
afterEach(() => {
  while (cleanupFns.length > 0) cleanupFns.pop()!();
});

function wiki(overrides = {}) {
  const created = makeWiki(overrides);
  cleanupFns.push(created.cleanup);
  return created;
}

const source = (body = 'Synthetic body about widgets and storage.') =>
  pageContent({ sources: ['raw/interview.md'], body });

describe('pages', () => {
  it('reads a page with frontmatter, sha and source records', () => {
    const w = wiki();
    writeRaw(w, 'interview.md', 'source text');
    const result = writePage(w.cfg, 'default', 'page.md', source(), { author: 'tester' });
    const page = readPage(w.cfg, 'default', 'page.md');
    expect(page.meta.title).toBe('Sample page');
    expect(page.sha).toBe(result.sha);
    expect(page.meta.sources).toEqual(['raw/interview.md']);
    const sources = listSources(w.cfg, 'default');
    expect(sources[0]?.parsedAt).not.toBeNull();
  });

  it('lists which pages cite each raw source', () => {
    const w = wiki();
    writeRaw(w, 'interview.md', 'interview text');
    writeRaw(w, 'orphan.txt', 'nothing cites this');
    writePage(w.cfg, 'default', 'a.md', pageContent({ title: 'A', sources: ['raw/interview.md'] }), {});
    writePage(w.cfg, 'default', 'b.md', pageContent({ title: 'B', sources: ['raw/interview.md'] }), {});
    const sources = listSources(w.cfg, 'default');
    expect(sources.find((entry) => entry.path === 'raw/interview.md')?.citedBy).toEqual([
      'wiki/a.md',
      'wiki/b.md',
    ]);
    expect(sources.find((entry) => entry.path === 'raw/orphan.txt')?.citedBy).toEqual([]);
  });

  it('keeps created and refreshes updated on write', () => {
    const w = wiki();
    const first = writePage(w.cfg, 'default', 'meta.md', pageContent({ created: '2025-05-05T00:00:00.000Z' }), {});
    const page = readPage(w.cfg, 'default', 'meta.md');
    expect(page.meta.created).toBe('2025-05-05T00:00:00.000Z');
    const updated = writePage(w.cfg, 'default', 'meta.md', pageContent({ body: 'New body text here.' }), {
      baseSha: first.sha,
    });
    const again = readPage(w.cfg, 'default', 'meta.md');
    expect(again.meta.created).toBe('2025-05-05T00:00:00.000Z');
    expect(again.meta.updated).toBe(updated.updated);
  });

  it('validates frontmatter and names the missing field', () => {
    const w = wiki();
    const content = pageContent().replace(/^owner:.*$/m, '');
    let error: unknown;
    try {
      writePage(w.cfg, 'default', 'bad.md', content, {});
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(WikiError);
    expect((error as WikiError).code).toBe('INVALID_FRONTMATTER');
    expect((error as WikiError).details.field).toBe('owner');
  });

  it('rejects a page without frontmatter', () => {
    const w = wiki();
    let error: unknown;
    try {
      writePage(w.cfg, 'default', 'plain.md', '# Just a heading', {});
    } catch (caught) {
      error = caught;
    }
    expect((error as WikiError).code).toBe('INVALID_FRONTMATTER');
  });
});

describe('patch', () => {
  it('requires an unambiguous match unless replace_all is set', () => {
    const w = wiki();
    const first = writePage(
      w.cfg,
      'default',
      'patch.md',
      pageContent({ body: 'alpha appears here. alpha appears again.' }),
      {},
    );
    let error: unknown;
    try {
      patchPage(w.cfg, 'default', 'patch.md', 'alpha', 'beta', { baseSha: first.sha });
    } catch (caught) {
      error = caught;
    }
    expect((error as WikiError).code).toBe('PATCH_AMBIGUOUS');
    const result = patchPage(w.cfg, 'default', 'patch.md', 'alpha', 'beta', {
      baseSha: first.sha,
      replaceAll: true,
    });
    const page = readPage(w.cfg, 'default', 'patch.md');
    expect(page.body).not.toContain('alpha');
    expect(page.body.match(/beta/g)).toHaveLength(2);
    expect(pageHistory(w.cfg, 'default', 'patch.md').some((entry) => entry.id === result.revisionId)).toBe(true);
  });

  it('reports a missing old_text', () => {
    const w = wiki();
    const first = writePage(w.cfg, 'default', 'patch2.md', pageContent(), {});
    let error: unknown;
    try {
      patchPage(w.cfg, 'default', 'patch2.md', 'not-there', 'x', { baseSha: first.sha });
    } catch (caught) {
      error = caught;
    }
    expect((error as WikiError).code).toBe('NOT_FOUND');
  });
});

describe('delete and revert', () => {
  it('soft-deletes into .trash and keeps history', () => {
    const w = wiki();
    writePage(w.cfg, 'default', 'gone.md', pageContent({ body: 'ephemeral marker' }), {});
    const result = deletePage(w.cfg, 'default', 'gone.md');
    expect(fs.existsSync(spacePath(w, 'wiki', 'gone.md'))).toBe(false);
    expect(fs.existsSync(path.join(w.root, 'spaces', 'default', result.trashedTo))).toBe(true);
    expect(search(w.cfg, 'default', 'ephemeral', 10, false)).toEqual([]);
    const history = pageHistory(w.cfg, 'default', 'gone.md');
    expect(history[0]?.operation).toBe('delete');
  });

  it('reverts to an older revision and adds a new one', () => {
    const w = wiki();
    const first = writePage(w.cfg, 'default', 'rev.md', pageContent({ body: 'first version words' }), {});
    const second = writePage(w.cfg, 'default', 'rev.md', pageContent({ body: 'second version words' }), {
      baseSha: first.sha,
    });
    const history = pageHistory(w.cfg, 'default', 'rev.md');
    const oldest = history[history.length - 1]!;
    const reverted = revertPage(w.cfg, 'default', 'rev.md', oldest.id, { author: 'tester' });
    const page = readPage(w.cfg, 'default', 'rev.md');
    expect(page.body).toContain('first version words');
    expect(reverted.revisionId).not.toBe(second.revisionId);
    expect(pageHistory(w.cfg, 'default', 'rev.md')).toHaveLength(3);
  });
});

describe('links and backlinks', () => {
  it('finds incoming links', () => {
    const w = wiki();
    writePage(w.cfg, 'default', 'target.md', pageContent({ title: 'Target' }), {});
    writePage(
      w.cfg,
      'default',
      'source.md',
      pageContent({ title: 'Source', body: 'See [the target](target.md) and [[target]].' }),
      {},
    );
    expect(backlinksFor(w.cfg, 'default', 'wiki/target.md')).toEqual(['wiki/source.md']);
  });
});

describe('lint', () => {
  it('reports broken links, orphans, duplicates, empty and sourceless pages', () => {
    const w = wiki({ staleDays: 30 });
    writeRaw(w, 'interview.md', 'source');
    writePage(w.cfg, 'default', 'linked.md', source(), {});
    writePage(
      w.cfg,
      'default',
      'broken.md',
      pageContent({ body: 'Go to [missing](missing.md) for details about widgets.' }),
      {},
    );
    writePage(w.cfg, 'default', 'twin-a.md', pageContent({ title: 'Twin' }), {});
    writePage(w.cfg, 'default', 'twin-b.md', pageContent({ title: 'Twin' }), {});
    writePage(w.cfg, 'default', 'empty.md', pageContent({ title: 'Empty', body: 'tiny' }), {});
    writePage(w.cfg, 'default', 'nosource.md', pageContent({ title: 'NoSource', sources: [] }), {});
    fs.writeFileSync(
      spacePath(w, 'wiki', 'stale.md'),
      pageContent({ title: 'Stale', updated: '2020-01-01T00:00:00.000Z' }),
    );
    rebuildSpaceIndex(w.cfg, 'default');

    const report = lintSpace(w.cfg, 'default');
    expect(report.brokenLinks).toContainEqual({ page: 'wiki/broken.md', target: 'wiki/missing.md', line: 1 });
    expect(report.orphans).toContain('wiki/linked.md');
    expect(report.duplicateTitles.map((entry) => entry.title)).toContain('twin');
    expect(report.emptyPages).toContain('wiki/empty.md');
    expect(report.pagesWithoutSource).toContain('wiki/nosource.md');
    expect(report.stalePages.map((entry) => entry.page)).toContain('wiki/stale.md');
    expect(report.contradictionCandidates).toContainEqual({
      title: 'twin',
      pages: ['wiki/twin-a.md', 'wiki/twin-b.md'],
    });
    const markdown = lintToMarkdown(report);
    expect(markdown).toContain('## Broken links');
    expect(markdown).toContain('wiki/broken.md');
    expect(markdown).toContain('wiki/stale.md (updated 2020-01-01)');
    expect(markdown).not.toContain('[object Object]');
  });

  it('is clean for a well-formed page linked from another page', () => {
    const w = wiki();
    writeRaw(w, 's.md', 'source');
    writePage(w.cfg, 'default', 'a.md', pageContent({ title: 'A', sources: ['raw/s.md'], body: 'Body of A with enough words.' }), {});
    writePage(w.cfg, 'default', 'b.md', pageContent({ title: 'B', body: 'Link to [A](a.md) with enough words.' }), {});
    const report = lintSpace(w.cfg, 'default');
    expect(report.brokenLinks).toEqual([]);
    expect(report.orphans).toEqual(['wiki/b.md']);
    expect(report.emptyPages).toEqual([]);
  });
});

describe('spaces, index and log', () => {
  it('creates and lists spaces', () => {
    const w = wiki();
    const created = createSpace(w.cfg, 'team');
    expect(created.name).toBe('team');
    expect(listSpaces(w.cfg).map((space) => space.name)).toEqual(['default', 'team']);
    let error: unknown;
    try {
      createSpace(w.cfg, 'team');
    } catch (caught) {
      error = caught;
    }
    expect((error as WikiError).code).toBe('ALREADY_EXISTS');
  });

  it('serialises a stable generated index', () => {
    const text = buildIndexMd('default', [
      {
        path: 'wiki/b.md',
        meta: {
          title: 'B',
          description: 'Second',
          tags: ['x'],
          space: 'default',
          created: '2026-01-01T00:00:00.000Z',
          updated: '2026-01-01T00:00:00.000Z',
          sources: [],
          status: 'active',
          owner: 't',
        },
      },
    ]);
    expect(text).toContain('[B](wiki/b.md) — Second · tags: x');
  });

  it('appends log entries', () => {
    const w = wiki();
    appendLog(w.cfg, 'default', {
      operation: 'note',
      path: 'wiki/page.md',
      author: 'tester',
      summary: 'checked by hand',
    });
    expect(fs.readFileSync(spacePath(w, 'log.md'), 'utf8')).toContain('checked by hand');
  });
});
