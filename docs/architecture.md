# Architecture

## Process

`src/index.ts` parses CLI flags, ensures the default space, opens SQLite and connects
`McpServer` to a stdio transport. Everything after that is synchronous file and SQLite
work driven by tool calls.

```
MCP client ──stdio──▶ McpServer ──▶ tools.ts
                                      ├── storage/paths.ts     path safety, space layout
                                      ├── storage/frontmatter.ts YAML schema, index/AGENTS templates
                                      ├── storage/pages.ts     write/patch/delete/revert, revisions
                                      ├── storage/sources.ts   raw/ registration and listing
                                      ├── search/indexer.ts    file → SQLite/FTS rebuild
                                      ├── search/query.ts      FTS5 search
                                      ├── lint.ts              link/orphan/duplicate audit
                                      └── backlinks.ts         incoming links
```

## Storage

Files are primary:

- `spaces/<space>/wiki/**` — pages.
- `spaces/<space>/raw/**` — sources, never written by page tools.
- `spaces/<space>/.revisions/<page path>/<id>.json` — full revision content.
- `spaces/<space>/index.md`, `log.md`, `AGENTS.md` — generated files.

SQLite (`<root>/.maus-wiki/index.sqlite`) is a derived cache: `pages`, `pages_fts`,
`sources`, `sources_fts`, `revisions`. `wiki_index_rebuild` truncates and rebuilds the
cache from files, including revisions from `.revisions/`.

Every page write also rebuilds the space rows and `index.md`, so the catalogue can never
drift from the pages.

## Write pipeline

1. Normalise and validate the path (`normalizePagePath`).
2. Reject `raw/**`, reserved files, hidden segments, absolute paths and symlinks.
3. Require `base_sha` when the file exists and compare it.
4. Parse and validate frontmatter; preserve `created`; stamp `updated`.
5. Check page and space size limits.
6. Write atomically (temp + fsync + rename).
7. Store a revision JSON, append to `log.md`.
8. Rebuild the SQLite rows and `index.md`.

A failure before step 6 leaves the old file untouched and no revision behind.

## Search

FTS5 over title, description, tags, body and source paths. The query builder quotes each
token and adds a prefix wildcard, joined with `AND`. bm25 weights favour the title, then
source paths and descriptions. If FTS fails, the query falls back to `LIKE` over the
`pages` table. Raw text is indexed on registration when the file is at most 1 MiB and
does not contain NUL bytes.

## Concurrency

Single process, synchronous better-sqlite3 calls, WAL journal. Optimistic concurrency at
the page level is enforced by `base_sha`; there is no locking across processes.
