#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { DEFAULTS, loadConfig, parseBoolean, type ConfigInput } from './config.js';
import { createWikiServer } from './tools.js';
import { ensureDefaultSpace } from './storage/spaces.js';
import { getDb } from './search/db.js';
import { NAME, VERSION } from './version.js';

interface CliOptions extends ConfigInput {
  help?: boolean;
  version?: boolean;
}

export function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    const [flag, inline] = arg.includes('=') ? (arg.split('=', 2) as [string, string]) : [arg, undefined];
    const value = (): string => {
      if (inline !== undefined) return inline;
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new Error(`${flag} requires a value`);
      }
      index += 1;
      return next;
    };
    switch (flag) {
      case '--root':
      case '-r':
        options.root = value();
        break;
      case '--default-space':
        options.defaultSpace = value();
        break;
      case '--max-page-bytes':
        options.maxPageBytes = Number(value());
        break;
      case '--max-space-bytes':
        options.maxSpaceBytes = Number(value());
        break;
      case '--stale-days':
        options.staleDays = Number(value());
        break;
      case '--read-only':
        options.readOnly = inline === undefined ? true : parseBoolean(inline, flag);
        break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      case '--version':
      case '-v':
        options.version = true;
        break;
      default:
        throw new Error(`unknown option: ${arg}`);
    }
  }
  return options;
}

const HELP = `maus-wiki ${VERSION} — local-first Markdown wiki over MCP

Usage:
  maus-wiki --root ./data [options]

Options:
  -r, --root <dir>            Wiki root (default: $MAUS_WIKI_ROOT or ./data)
      --default-space <name>  Space used when a tool call omits one (default: ${DEFAULTS.defaultSpace})
      --max-page-bytes <n>    Per-page limit (default: ${DEFAULTS.maxPageBytes})
      --max-space-bytes <n>   Per-space limit (default: ${DEFAULTS.maxSpaceBytes})
      --stale-days <n>        Lint stale-page threshold in days (default: ${DEFAULTS.staleDays})
      --read-only             Reject every write with code READ_ONLY
                              (or set MAUS_WIKI_READ_ONLY=1)
  -h, --help                  Show this help
  -v, --version               Print the version

The server speaks MCP over stdio. Logs go to stderr; stdout is reserved for MCP.
`;

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(HELP);
    return;
  }
  if (options.version) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  const cfg = loadConfig(options);
  // A read-only server must not create a space on startup: a wrong root has to
  // show up as a NOT_FOUND tool error, not as a fresh empty wiki on disk.
  if (!cfg.readOnly) {
    ensureDefaultSpace(cfg);
  }
  getDb(cfg);
  const server = createWikiServer(cfg);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(
    `[${NAME}] ${VERSION} ready, root: ${cfg.root}${cfg.readOnly ? ', mode: read-only' : ''}\n`,
  );
}

const isEntryPoint = () => {
  const entry = process.argv[1];
  return entry !== undefined && import.meta.url === pathToFileURL(entry).href;
};

if (isEntryPoint()) {
  main().catch((error: unknown) => {
    process.stderr.write(`[${NAME}] fatal: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
