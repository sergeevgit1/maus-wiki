import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WikiError } from '../src/errors.js';
import {
  pageHistory,
  patchPage,
  readPage,
  writePage,
} from '../src/storage/pages.js';
import { rebuildSpaceIndex } from '../src/search/indexer.js';
import { search } from '../src/search/query.js';
import { closeDb } from '../src/search/db.js';
import { deletePage } from '../src/storage/pages.js';
import { makeWiki, pageContent, spacePath, walk, writeRaw } from './helpers.js';

const cleanupFns: Array<() => void> = [];
afterEach(() => {
  while (cleanupFns.length > 0) cleanupFns.pop()!();
});

function wiki(overrides = {}) {
  const created = makeWiki(overrides);
  cleanupFns.push(created.cleanup);
  return created;
}

function errorOf(fn: () => unknown): WikiError {
  try {
    fn();
  } catch (error) {
    if (error instanceof WikiError) return error;
    throw error;
  }
  throw new Error('expected a WikiError');
}

describe('invariant 1: raw/ is immutable', () => {
  it('rejects write, patch and delete under raw/', () => {
    const w = wiki();
    writeRaw(w, 'source.md', 'original source');
    for (const fn of [
      () => writePage(w.cfg, 'default', 'raw/source.md', pageContent(), {}),
      () => patchPage(w.cfg, 'default', 'raw/source.md', 'original', 'changed', { baseSha: 'x' }),
      () => deletePage(w.cfg, 'default', 'raw/source.md'),
    ]) {
      const error = errorOf(fn);
      expect(error.code).toBe('IMMUTABLE');
    }
    expect(fs.readFileSync(spacePath(w, 'raw', 'source.md'), 'utf8')).toBe('original source');
  });
});

describe('invariant 2: paths cannot escape the space', () => {
  it('rejects traversal, absolute paths and hidden segments', () => {
    const w = wiki();
    for (const bad of ['../evil.md', '/etc/passwd', 'wiki/../../evil.md', 'wiki/.hidden/evil.md']) {
      const error = errorOf(() => writePage(w.cfg, 'default', bad, pageContent(), {}));
      expect(['INVALID_PATH', 'RESERVED']).toContain(error.code);
    }
    expect(fs.existsSync(path.join(w.root, 'evil.md'))).toBe(false);
  });

  it('rejects a symlink that points outside the space', () => {
    const w = wiki();
    const outside = fs.mkdtempSync(path.join(w.root, 'outside-'));
    fs.symlinkSync(outside, spacePath(w, 'wiki', 'link'));
    const error = errorOf(() => writePage(w.cfg, 'default', 'wiki/link/evil.md', pageContent(), {}));
    expect(error.code).toBe('INVALID_PATH');
    expect(fs.existsSync(path.join(outside, 'evil.md'))).toBe(false);
  });
});

describe('invariant 3: writes are atomic', () => {
  it('keeps the old page intact when an update is rejected', () => {
    const w = wiki({ maxPageBytes: 700 });
    const first = writePage(w.cfg, 'default', 'stable.md', pageContent({ body: 'short stable body' }), {});
    const before = fs.readFileSync(spacePath(w, 'wiki', 'stable.md'), 'utf8');
    const error = errorOf(() =>
      writePage(w.cfg, 'default', 'stable.md', pageContent({ body: 'x'.repeat(2000) }), {
        baseSha: first.sha,
      }),
    );
    expect(error.code).toBe('TOO_LARGE');
    expect(fs.readFileSync(spacePath(w, 'wiki', 'stable.md'), 'utf8')).toBe(before);
    const temps = walk(spacePath(w, 'wiki')).filter((file) => file.endsWith('.tmp'));
    expect(temps).toEqual([]);
  });
});

describe('invariant 4: every write creates a revision and a log entry', () => {
  it('records both operations', () => {
    const w = wiki();
    const first = writePage(w.cfg, 'default', 'a.md', pageContent({ title: 'A' }), {});
    writePage(w.cfg, 'default', 'a.md', pageContent({ title: 'A', body: 'Second version body.' }), {
      baseSha: first.sha,
    });
    const history = pageHistory(w.cfg, 'default', 'a.md');
    expect(history).toHaveLength(2);
    expect(history[0]?.sha).not.toBe(history[1]?.sha);
    const log = fs.readFileSync(spacePath(w, 'log.md'), 'utf8');
    expect(log).toContain('create page');
    expect(log).toContain('update page');
  });
});

describe('invariant 5: optimistic concurrency', () => {
  it('requires base_sha and rejects a stale one', () => {
    const w = wiki();
    const first = writePage(w.cfg, 'default', 'c.md', pageContent(), {});
    const missing = errorOf(() => writePage(w.cfg, 'default', 'c.md', pageContent(), {}));
    expect(missing.code).toBe('CONFLICT');
    expect(missing.details.currentSha).toBe(first.sha);
    const stale = errorOf(() =>
      writePage(w.cfg, 'default', 'c.md', pageContent(), { baseSha: 'deadbeef' }),
    );
    expect(stale.code).toBe('CONFLICT');
    expect(stale.details.currentSha).toBe(first.sha);
    const updated = writePage(
      w.cfg,
      'default',
      'c.md',
      pageContent({ body: 'Updated body for concurrency test.' }),
      { baseSha: first.sha },
    );
    expect(updated.sha).not.toBe(first.sha);
  });

  it('rejects base_sha when creating a new page', () => {
    const w = wiki();
    const error = errorOf(() => writePage(w.cfg, 'default', 'new.md', pageContent(), { baseSha: 'abc' }));
    expect(error.code).toBe('CONFLICT');
    expect(error.details.currentSha).toBeNull();
  });
});

describe('invariant 6: generated files are protected', () => {
  it('rejects index.md, AGENTS.md and log.md as pages', () => {
    const w = wiki();
    for (const name of ['index.md', 'AGENTS.md', 'log.md', 'wiki/index.md']) {
      const error = errorOf(() => writePage(w.cfg, 'default', name, pageContent(), {}));
      expect(error.code).toBe('RESERVED');
    }
  });
});

describe('invariant 7: search and reindex', () => {
  it('finds words from the body and paths of cited sources', () => {
    const w = wiki();
    writeRaw(w, 'interview.md', 'a transcript about ferries');
    writePage(
      w.cfg,
      'default',
      'transport.md',
      pageContent({
        title: 'Transport notes',
        sources: ['raw/interview.md'],
        body: 'Ferry schedules for the harbour crossing.',
      }),
      {},
    );
    const byBody = search(w.cfg, 'default', 'harbour', 10, false);
    expect(byBody.map((hit) => hit.path)).toContain('wiki/transport.md');
    const multiWord = search(w.cfg, 'default', 'harbour crossing', 10, false);
    expect(multiWord.map((hit) => hit.path)).toContain('wiki/transport.md');
    const bySource = search(w.cfg, 'default', 'interview', 10, false);
    expect(bySource.map((hit) => hit.path)).toContain('wiki/transport.md');
    const rawHit = search(w.cfg, 'default', 'ferries', 10, true);
    expect(rawHit.some((hit) => hit.kind === 'raw' && hit.path === 'raw/interview.md')).toBe(true);
  });

  it('rebuilds the index from files after the cache is deleted', () => {
    const w = wiki();
    writePage(w.cfg, 'default', 'recover.md', pageContent({ body: 'The phoenix rises from ashes.' }), {});
    closeDb(w.root);
    fs.rmSync(path.join(w.root, '.maus-wiki'), { recursive: true, force: true });
    const result = rebuildSpaceIndex(w.cfg, 'default');
    expect(result.pages).toBe(1);
    const hits = search(w.cfg, 'default', 'phoenix', 10, false);
    expect(hits[0]?.path).toBe('wiki/recover.md');
    expect(fs.readFileSync(spacePath(w, 'index.md'), 'utf8')).toContain('[Sample page](wiki/recover.md)');
  });
});

describe('invariant 8: page size limit', () => {
  it('rejects an oversized page with a clear error', () => {
    const w = wiki({ maxPageBytes: 500 });
    const error = errorOf(() =>
      writePage(w.cfg, 'default', 'big.md', pageContent({ body: 'y'.repeat(2000) }), {}),
    );
    expect(error.code).toBe('TOO_LARGE');
    expect(error.message).toContain('500');
    expect(fs.existsSync(spacePath(w, 'wiki', 'big.md'))).toBe(false);
  });

  it('counts raw sources toward the space limit', () => {
    const w = wiki({ maxSpaceBytes: 4000, maxPageBytes: 4000 });
    writeRaw(w, 'bulk-source.md', 'x'.repeat(3800));
    const error = errorOf(() =>
      writePage(w.cfg, 'default', 'page.md', pageContent({ body: 'small body' }), {}),
    );
    expect(error.code).toBe('TOO_LARGE');
    expect(error.message).toContain('4000');
    expect(fs.existsSync(spacePath(w, 'wiki', 'page.md'))).toBe(false);
  });
});

describe('invariant 9: responses never expose host paths', () => {
  it('keeps the root out of errors', () => {
    const w = wiki({ maxPageBytes: 400 });
    const errors = [
      errorOf(() => writePage(w.cfg, 'default', 'huge.md', pageContent({ body: 'z'.repeat(2000) }), {})),
      errorOf(() => readPage(w.cfg, 'default', 'missing.md')),
    ];
    for (const error of errors) {
      expect(JSON.stringify(error)).not.toContain(w.root);
    }
  });
});
