import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, type ConfigInput, type WikiConfig } from '../src/config.js';
import { ensureDefaultSpace } from '../src/storage/spaces.js';
import { closeDb } from '../src/search/db.js';

export interface TestWiki {
  root: string;
  cfg: WikiConfig;
  cleanup: () => void;
}

export function makeWiki(overrides: ConfigInput = {}): TestWiki {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'maus-wiki-test-'));
  const cfg = loadConfig({ root, ...overrides });
  ensureDefaultSpace(cfg);
  return {
    root,
    cfg,
    cleanup: () => {
      closeDb(root);
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

export interface PageInput {
  title?: string;
  description?: string;
  tags?: string[];
  sources?: string[];
  status?: string;
  owner?: string;
  created?: string;
  updated?: string;
  space?: string;
  body?: string;
}

export function pageContent(input: PageInput = {}): string {
  const {
    title = 'Sample page',
    description = 'A synthetic page used by the test suite.',
    tags = [],
    sources = [],
    status = 'active',
    owner = 'tester',
    created = '2026-01-01T00:00:00.000Z',
    updated,
    space = 'default',
    body = 'This synthetic body talks about widgets, gadgets and reliable storage.',
  } = input;
  return [
    '---',
    `title: ${JSON.stringify(title)}`,
    `description: ${JSON.stringify(description)}`,
    `tags: ${JSON.stringify(tags)}`,
    `space: ${space}`,
    `created: ${JSON.stringify(created)}`,
    ...(updated ? [`updated: ${JSON.stringify(updated)}`] : []),
    `sources: ${JSON.stringify(sources)}`,
    `status: ${status}`,
    `owner: ${JSON.stringify(owner)}`,
    '---',
    '',
    body,
    '',
  ].join('\n');
}

export function writeRaw(wiki: TestWiki, rel: string, content: string | Buffer): string {
  const full = path.join(wiki.root, 'spaces', 'default', 'raw', rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

export function spacePath(wiki: TestWiki, ...parts: string[]): string {
  return path.join(wiki.root, 'spaces', 'default', ...parts);
}

/** All files under dir, recursively (for temp-file leak checks). */
export function walk(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) out.push(full);
    }
  }
  return out;
}
