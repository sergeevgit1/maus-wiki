import fs from 'node:fs';
import path from 'node:path';
import { WikiError } from '../errors.js';
import type { WikiConfig } from '../config.js';
import type { SpaceInfo } from '../types.js';
import { atomicWriteFile } from './atomic.js';
import { buildAgentsMd, buildLogHeader } from './frontmatter.js';
import { spacePaths, spacesRoot, validateSpaceName } from './paths.js';
import { listSpaceNames, rebuildSpaceIndex } from '../search/indexer.js';

const AGENTS_TEMPLATE_VERSION = 1;

/** Create the skeleton of a space if it is missing. Idempotent. */
export function ensureSpace(cfg: WikiConfig, space: string): void {
  validateSpaceName(space);
  const paths = spacePaths(cfg, space);
  if (fs.existsSync(paths.dir)) return;
  fs.mkdirSync(paths.wiki, { recursive: true });
  fs.mkdirSync(paths.raw, { recursive: true });
  fs.mkdirSync(paths.trash, { recursive: true });
  fs.mkdirSync(paths.revisions, { recursive: true });
  atomicWriteFile(paths.log, buildLogHeader(space), cfg.maxSpaceBytes);
  atomicWriteFile(paths.agents, buildAgentsMd(space), cfg.maxSpaceBytes);
  rebuildSpaceIndex(cfg, space);
}

export function createSpace(cfg: WikiConfig, name: string): SpaceInfo {
  validateSpaceName(name);
  const paths = spacePaths(cfg, name);
  if (fs.existsSync(paths.dir)) {
    throw new WikiError('ALREADY_EXISTS', `space "${name}" already exists`, { space: name });
  }
  ensureSpace(cfg, name);
  return describeSpace(cfg, name);
}

export function ensureDefaultSpace(cfg: WikiConfig): void {
  ensureSpace(cfg, cfg.defaultSpace);
  // Keep AGENTS.md present for spaces created by older versions.
  const paths = spacePaths(cfg, cfg.defaultSpace);
  if (!fs.existsSync(paths.agents)) {
    atomicWriteFile(paths.agents, buildAgentsMd(cfg.defaultSpace), cfg.maxSpaceBytes);
  }
}

export function describeSpace(cfg: WikiConfig, name: string): SpaceInfo {
  const paths = spacePaths(cfg, name);
  if (!fs.existsSync(paths.dir)) {
    throw new WikiError('NOT_FOUND', `space "${name}" does not exist`, { space: name });
  }
  const wikiFiles = walk(paths.wiki);
  const rawFiles = walk(paths.raw);
  let bytes = 0;
  let updatedMs = 0;
  for (const file of [...wikiFiles, ...rawFiles]) {
    const stat = fs.statSync(file);
    bytes += stat.size;
    updatedMs = Math.max(updatedMs, stat.mtimeMs);
  }
  return {
    name,
    pages: wikiFiles.filter((file) => file.endsWith('.md')).length,
    rawFiles: rawFiles.length,
    bytes,
    updated: updatedMs > 0 ? new Date(updatedMs).toISOString() : null,
  };
}

export function listSpaces(cfg: WikiConfig): SpaceInfo[] {
  return listSpaceNames(cfg).map((name) => describeSpace(cfg, name));
}

function walk(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.')) continue;
        stack.push(full);
      } else if (entry.isFile()) {
        out.push(full);
      }
    }
  }
  return out;
}

export const SPACE_AGENTS_TEMPLATE_VERSION = AGENTS_TEMPLATE_VERSION;

export function spacesDirectory(cfg: WikiConfig): string {
  return spacesRoot(cfg);
}
