import path from 'node:path';

export interface WikiConfig {
  /** Absolute path of the wiki root (contains `spaces/` and the SQLite cache). */
  root: string;
  defaultSpace: string;
  maxPageBytes: number;
  maxSpaceBytes: number;
  staleDays: number;
  /** Reject every tool that would change files or revisions. */
  readOnly: boolean;
}

export interface ConfigInput {
  root?: string;
  defaultSpace?: string;
  maxPageBytes?: number;
  maxSpaceBytes?: number;
  staleDays?: number;
  readOnly?: boolean;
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
    readOnly:
      input.readOnly ??
      (process.env.MAUS_WIKI_READ_ONLY === undefined
        ? false
        : parseBoolean(process.env.MAUS_WIKI_READ_ONLY, 'MAUS_WIKI_READ_ONLY')),
  };
}

/** Accepts the usual spellings of a boolean flag; anything else is an error. */
export function parseBoolean(value: string, name: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  throw new Error(`${name} must be one of 1/true/yes/on or 0/false/no/off`);
}

function positiveInt(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}
