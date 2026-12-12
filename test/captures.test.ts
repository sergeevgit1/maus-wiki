import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WikiError } from '../src/errors.js';
import { closeDb } from '../src/search/db.js';
import {
  MAX_CAPTURE_BYTES,
  captureSlug,
  captureSource,
  listCaptures,
  resolveCapture,
} from '../src/storage/captures.js';
import { listSources } from '../src/storage/sources.js';
import { makeWiki, type TestWiki } from './helpers.js';

let wiki: TestWiki;

beforeEach(() => {
  wiki = makeWiki();
});

afterEach(() => {
  wiki.cleanup();
});

function rawFile(...parts: string[]): string {
  return path.join(wiki.root, 'spaces', 'default', 'raw', ...parts);
}

describe('captureSource', () => {
  it('writes the content byte for byte and registers a source', () => {
    const content = '# Чек\n\nСумма 1 200 ₽, оплата прошла.\n';
    const result = captureSource(wiki.cfg, 'default', {
      content,
      title: 'Новый чек',
      project: 'sales',
      agent: 'sales-bot',
      origin: 'chat',
    });

    expect(result.status).toBe('captured');
    expect(result.path).toMatch(/^raw\/sales\/\d{4}-\d{2}-\d{2}-novyy-chek-[0-9a-f]{8}\.md$/);
    const stored = fs.readFileSync(rawFile('sales', path.basename(result.path)), 'utf8');
    expect(stored).toBe(content);
    expect(result.sha256).toBe(crypto.createHash('sha256').update(content).digest('hex'));

    const sources = listSources(wiki.cfg, 'default');
    expect(sources.map((source) => source.path)).toContain(result.path);
    expect(sources.find((source) => source.path === result.path)?.sha256).toBe(result.sha256);
  });

  it('defaults to the inbox project and a note slug', () => {
    const result = captureSource(wiki.cfg, 'default', { content: 'plain fact' });
    expect(result.path).toMatch(/^raw\/inbox\/\d{4}-\d{2}-\d{2}-note-[0-9a-f]{8}\.md$/);
    expect(result.project).toBe('inbox');
    expect(result.title).toBe('note');
  });

  it('never stores the same content twice', () => {
    const first = captureSource(wiki.cfg, 'default', { content: 'same bytes', title: 'One' });
    const second = captureSource(wiki.cfg, 'default', { content: 'same bytes', title: 'Two' });

    expect(second.status).toBe('duplicate');
    expect(second.path).toBe(first.path);
    const files = fs.readdirSync(rawFile('inbox'));
    expect(files).toHaveLength(1);
    expect(fs.readFileSync(rawFile('inbox', files[0]!), 'utf8')).toBe('same bytes');
  });

  it('never overwrites an existing file', () => {
    const first = captureSource(wiki.cfg, 'default', { content: 'version one', title: 'Doc' });
    const before = fs.readFileSync(rawFile(first.path.slice('raw/'.length)), 'utf8');
    captureSource(wiki.cfg, 'default', { content: 'version one', title: 'Doc' });
    const after = fs.readFileSync(rawFile(first.path.slice('raw/'.length)), 'utf8');
    expect(after).toBe(before);
  });

  it('rejects empty content', () => {
    expect(() => captureSource(wiki.cfg, 'default', { content: '   \n ' })).toThrow(WikiError);
    try {
      captureSource(wiki.cfg, 'default', { content: '' });
    } catch (error) {
      expect((error as WikiError).code).toBe('INVALID_ARGUMENT');
    }
    expect(fs.existsSync(rawFile('inbox'))).toBe(false);
  });

  it('rejects content over the limit', () => {
    const content = 'x'.repeat(MAX_CAPTURE_BYTES + 1);
    try {
      captureSource(wiki.cfg, 'default', { content });
      throw new Error('should have thrown');
    } catch (error) {
      expect((error as WikiError).code).toBe('TOO_LARGE');
    }
  });

  it('rejects a project that escapes raw/', () => {
    for (const project of ['../escape', 'a/b', '.hidden', 'with space']) {
      try {
        captureSource(wiki.cfg, 'default', { content: 'fact', project });
        throw new Error(`project ${JSON.stringify(project)} should be rejected`);
      } catch (error) {
        expect((error as WikiError).code).toBe('INVALID_ARGUMENT');
      }
    }
  });

  it('builds latin slugs from Cyrillic titles', () => {
    expect(captureSlug('Проверка связи')).toBe('proverka-svyazi');
    expect(captureSlug('   ')).toBe('note');
    expect(captureSlug('a'.repeat(80))).toHaveLength(40);
  });
});

describe('capture queue', () => {
  it('moves an entry from pending to ingested', () => {
    const captured = captureSource(wiki.cfg, 'default', { content: 'queue fact', title: 'Queue' });
    const pending = listCaptures(wiki.cfg, 'default', 'pending');
    expect(pending).toHaveLength(1);
    expect(pending[0]!.path).toBe(captured.path);
    expect(pending[0]!.status).toBe('pending');

    const resolved = resolveCapture(wiki.cfg, 'default', captured.path, 'ingested', {
      page: 'wiki/queue.md',
      note: 'placed',
      by: 'keeper',
    });
    expect(resolved.status).toBe('ingested');
    expect(resolved.page_path).toBe('wiki/queue.md');
    expect(resolved.resolved_by).toBe('keeper');
    expect(resolved.resolved_at).toBeTruthy();

    expect(listCaptures(wiki.cfg, 'default', 'pending')).toHaveLength(0);
    expect(listCaptures(wiki.cfg, 'default', 'ingested')).toHaveLength(1);
    expect(listCaptures(wiki.cfg, 'default', 'all')).toHaveLength(1);
  });

  it('closes an entry as skipped with a note and leaves raw untouched', () => {
    const captured = captureSource(wiki.cfg, 'default', { content: 'skip fact', title: 'Skip' });
    const file = rawFile(captured.path.slice('raw/'.length));
    const before = fs.readFileSync(file, 'utf8');
    const resolved = resolveCapture(wiki.cfg, 'default', captured.path, 'skipped', {
      note: 'duplicate of another page',
    });
    expect(resolved.status).toBe('skipped');
    expect(resolved.note).toBe('duplicate of another page');
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  it('rejects resolving an unknown path', () => {
    try {
      resolveCapture(wiki.cfg, 'default', 'raw/inbox/missing.md', 'ingested');
      throw new Error('should have thrown');
    } catch (error) {
      expect((error as WikiError).code).toBe('NOT_FOUND');
    }
  });
});
