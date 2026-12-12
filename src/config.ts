import path from 'node:path';

export interface WikiConfig {
  /** Absolute path of the wiki root (contains `spaces/` and the SQLite cache). */
  root: string;
  defaultSpace: string;
  maxPageBytes: number;
  maxSpaceBytes: number;
  staleDays: number;
}

export interface ConfigInput {
  root?: string;
  defaultSpace?: string;
  maxPageBytes?: number;
  maxSpaceBytes?: number;
  staleDays?: number;
}

export const DEFAULTS = {
  defaultSpace: 'default',
  maxPageBytes: 1024 * 1024,
  maxSpaceBytes: 64 * 1024 * 1024,
  staleDays: 180,
} as const;

export function loadConfig(input: ConfigInput = {}): WikiConfig {
  const root = path.resolve(input.root ?? process.env.MAUS_WIKI_ROOT ?? './data');
  const maxPageBytes = positiveInt(input.maxPageBytes, DEFAULTS.maxPageBytes, 'maxPageBytes');
  const maxSpaceBytes = positiveInt(input.maxSpaceBytes, DEFAULTS.maxSpaceBytes, 'maxSpaceBytes');
  const staleDays = positiveInt(input.staleDays, DEFAULTS.staleDays, 'staleDays');
  return {
    root,
    defaultSpace: input.defaultSpace ?? process.env.MAUS_WIKI_DEFAULT_SPACE ?? DEFAULTS.defaultSpace,
    maxPageBytes,
    maxSpaceBytes,
    staleDays,
  };
}

function positiveInt(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}
