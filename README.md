# maus-wiki

A local-first Markdown wiki served over the [Model Context Protocol](https://modelcontextprotocol.io).
It is a small, dependency-light reimplementation of the LLM Wiki idea: sources live in
`raw/`, an agent writes pages in `wiki/`, every write is versioned, and SQLite FTS5
provides real full-text search.

- **Files are the source of truth.** `raw/` holds originals: any agent may add a
  candidate once, but nothing overwrites or deletes it. `wiki/` is written through
  tools only. `index.md`, `log.md` and `AGENTS.md` are generated files.
- **Optimistic concurrency.** Updating a page requires its current `sha`; a stale
  `base_sha` is rejected with the current hash in the error.
- **Safe writes.** Path containment, symlink rejection, atomic temp-file + rename,
  per-page and per-space size limits.
- **History.** Every write, patch, delete and revert creates a revision stored both in
  SQLite and as a JSON file under `.revisions/`. `wiki_revert` never erases history.
- **Search.** SQLite FTS5 with bm25 ranking and snippets, plus source-path search.
  `wiki_search` searches wiki pages only by default; raw-source text is searched
  only with `include_raw`, and every response says which mode ran in `searched_raw`.
  Rebuildable from files with `wiki_index_rebuild`.
- **Lint.** Broken links, orphans, empty pages, duplicate titles, pages without a
  source, stale pages and contradiction candidates.

## Quick start

Requires **Node.js 24** (Node 22.5+ works; `node:sqlite` is not used, this project uses
`better-sqlite3`, which ships prebuilt binaries).

```bash
npm ci
npm run build
node dist/src/index.js --root ./data
```

The process speaks MCP over stdio and prints its log lines to stderr. On first start it
creates `./data/spaces/default/` with `raw/`, `wiki/`, `index.md`, `log.md` and
`AGENTS.md`.

Run the bundled end-to-end scenario:

```bash
npm run build
npm run scenario
```

Expected tail: `PASS` with 20 tools discovered.

## Agent pack

The server alone gives tools; an agent still has to run the wiki. The [`agent/`](agent/)
folder installs both together: a keeper bot's instructions, a step-by-step install,
a private data repository and daily push-after-lint. Start with
[`agent/install.md`](agent/install.md).

## MCP client configuration

Point your MCP client at the built entry point. Replace the paths with absolute ones.

```json
{
  "mcpServers": {
    "maus-wiki": {
      "command": "node",
      "args": [
        "/opt/maus-wiki/dist/src/index.js",
        "--root",
        "/var/lib/maus-wiki"
      ]
    }
  }
}
```

The same JSON is in [`examples/mcp-config.json`](examples/mcp-config.json).

Options:

| Flag | Meaning | Default |
| --- | --- | --- |
| `--root <dir>` | Wiki root containing `spaces/` and the SQLite cache | `$MAUS_WIKI_ROOT` or `./data` |
| `--default-space <name>` | Space used when a tool call omits `space` | `default` |
| `--max-page-bytes <n>` | Maximum size of one page | `1048576` |
| `--max-space-bytes <n>` | Maximum total size of a space | `67108864` |
| `--stale-days <n>` | Lint threshold for stale pages | `180` |
| `--read-only` | Reject every write with error code `READ_ONLY` (also `MAUS_WIKI_READ_ONLY=1`) | off |
| `--version`, `--help` | Print version or help | |

## Tools (20)

| Tool | Purpose |
| --- | --- |
| `wiki_spaces_list` | List spaces with page counts, source counts and bytes. |
| `wiki_space_create` | Create a space with `raw/`, `wiki/`, `index.md`, `log.md`, `AGENTS.md`. |
| `wiki_search` | FTS5 search over titles, descriptions, tags, bodies and source paths. Pages only by default; raw text only with `include_raw`. Response carries `searched_raw`. |
| `wiki_read` | Page, frontmatter, sha, backlinks and source records. |
| `wiki_write` | Create or replace a page. `base_sha` required on update. |
| `wiki_patch` | Replace `old_text` with `new_text`; `replace_all` for ambiguous matches. |
| `wiki_delete` | Soft delete into `wiki/.trash/` with a revision. |
| `wiki_history` | Revision list for a page, newest first. |
| `wiki_revision_get` | Full content of one revision. |
| `wiki_revert` | Restore a revision as a new revision. |
| `wiki_backlinks` | Pages linking to a page (`[text](path.md)` and `[[path]]`). |
| `wiki_sources_list` | Files in `raw/` with sha256, size, registration and `cited_by` (the pages that cite each source). |
| `wiki_source_register` | Hash and register an existing file in `raw/` (never modifies it). |
| `wiki_source_capture` | Accept a candidate from any agent: write it once into `raw/<project>/` and register it. Duplicates by sha256 return the existing path. |
| `wiki_captures_list` | Keeper queue: `pending` (default), `ingested`, `skipped` or `all`. Read-only. |
| `wiki_capture_resolve` | Close a queue entry as `ingested` or `skipped` with an optional page and note. Does not touch `raw/`. |
| `wiki_index_rebuild` | Rebuild `index.md` and the SQLite cache from files. |
| `wiki_lint` | JSON + Markdown lint report. |
| `wiki_log_append` | Append an entry to `log.md`. |
| `wiki_context` | Budgeted page bodies and raw excerpts for answering a question (search only, no generation). |

`wiki_sources_list` returns each source with a `cited_by` array of wiki page
paths, for example `"cited_by": ["wiki/ferry.md", "wiki/pricing.md"]`.

`wiki_search` returns `{ space, query, searched_raw, hits }`. `searched_raw` is
`false` unless `include_raw: true`, so a keeper can see that `raw/` was not
searched.

## Read-only mode

`--read-only` (or `MAUS_WIKI_READ_ONLY=1`) turns the same server into a reader:
search, reads, context, backlinks, sources, history and lint keep working, and
pages are never changed. Readers may also send knowledge candidates:
`wiki_source_capture` and `wiki_captures_list` are allowed, so anyone can add an
original to `raw/` without getting the pen. This is how a keeper gives the base
to the rest of the team.

Blocked tools answer `isError: true` with code `READ_ONLY` and the tool name in
`details`, and never touch files: eight tools, `wiki_write`, `wiki_patch`,
`wiki_delete`, `wiki_revert`, `wiki_source_register`, `wiki_capture_resolve`,
`wiki_log_append`, `wiki_space_create`.

`wiki_index_rebuild` is the one exception: it rebuilds the SQLite search cache
(so a cold reader can still search) but does not rewrite `index.md` and does not
append to `log.md`; its response says `read_only: true` and
`index_md_written: false`. `wiki_lint` works the same way and does not rewrite
`index.md`.

A read-only server also never creates a space on startup, so pointing it at the
wrong root shows up as a `NOT_FOUND` error instead of a new empty wiki.

```json
{
  "mcpServers": {
    "maus-wiki": {
      "command": "node",
      "args": [
        "/opt/maus-wiki/dist/src/index.js",
        "--root",
        "/var/lib/maus-wiki",
        "--read-only"
      ]
    }
  }
}
```

## raw/ and knowledge candidates

`raw/` holds originals, not pages. Any agent submits a candidate with
`wiki_source_capture`:

```json
{
  "content": "Text of the fact, stored byte for byte.",
  "title": "Ferry pricing changed",
  "project": "inbox",
  "agent": "sales-bot",
  "origin": "chat"
}
```

The server writes `raw/<project>/<YYYY-MM-DD>-<slug>-<sha8>.md`, registers it as a
source with its sha256 and puts it in the queue. `content` must be non-empty and
at most 5 MB; `project` is one latin slug (default `inbox`). The file is written
once and never overwritten or deleted. The same bytes anywhere in the space are a
duplicate: no second file is created and the existing path comes back with
`status: "duplicate"`.

The keeper reads `wiki_captures_list` (status `pending` by default), checks the
source, places it in the structure, writes the page and closes the entry with
`wiki_capture_resolve` (`ingested` plus the page path, or `skipped` plus a note).
Resolving only marks the queue row; it never edits `raw/`.

## Page schema

Every page starts with YAML frontmatter. `space`, `created` and `updated` are filled
automatically; the rest must be present. Validation errors name the exact field.

```markdown
---
title: "Ferry booking flow"
description: "How a booking is created, confirmed and cancelled."
tags: [product, flow]
space: default
created: "2026-01-01T00:00:00.000Z"
updated: "2026-01-02T00:00:00.000Z"
sources: [raw/spec.md, raw/interview.txt]
status: active
owner: "agent"
---

# Ferry booking flow

Body text. Cite sources in `sources` so `wiki_lint` stops flagging the page.
```

`status` is `draft`, `active` or `stale`. See [`docs/page-schema.md`](docs/page-schema.md).

## Layout on disk

```
<root>/
  .maus-wiki/index.sqlite      # rebuildable cache: pages, FTS, sources, revisions
  spaces/
    default/
      raw/                     # originals; grow-only, candidates via wiki_source_capture
      wiki/                    # pages
        .trash/                # soft-deleted pages
      .revisions/              # one JSON file per revision
      index.md                 # generated catalogue
      log.md                   # append-only journal
      AGENTS.md                # generated rules for agents
```

`spaces/<name>` is the isolation boundary. All tool paths are relative to it; absolute
paths, `..` segments, hidden segments and symlinks are rejected.

## Invariants enforced by tests

1. `raw/**` cannot be written, patched or deleted through page tools.
2. Paths cannot escape the space (`..`, absolute paths, symlinks).
3. Writes are atomic: temp file in the same directory, `fsync`, then `rename`.
4. Every write creates a revision (SQLite + JSON) and a `log.md` entry.
5. Updates require a matching `base_sha`; the error returns the current sha.
6. `index.md`, `AGENTS.md` and `log.md` cannot be overwritten via `wiki_write`.
7. Search finds body words and cited source paths; deleting the cache and calling
   `wiki_index_rebuild` restores it from files.
8. Per-page and per-space size limits produce a clear error.
9. Tool errors never expose the host root path.
10. `raw/` only grows: `wiki_source_capture` writes a file once, never overwrites it,
    and the same sha256 in a space returns the existing path instead of a second file.

## Development

`.npmrc` sets `ignore-scripts=true` on purpose: `better-sqlite3` 13 ships
prebuilt binaries for common platforms, and npm would otherwise try `node-gyp rebuild`
and require Python. If your platform has no prebuild, remove that line and install build
tools, then run `npm rebuild better-sqlite3`.

```bash
npm ci --include=dev     # if npm is configured with omit=dev / NODE_ENV=production
npm run typecheck
npm run build
npm test                 # 54 tests: unit invariants + MCP stdio end-to-end
npm run scenario         # human-readable scenario against the built server
```

The unit tests import `src/` directly, so they need no build. The MCP stdio
end-to-end test needs `dist/src/index.js`; `npm test` fails with a clear message
when the build is missing, unless `MAUS_WIKI_SKIP_MCP=1` is set to skip it on
purpose. The suite is now 54 tests.

## Security and limits

- The server is local and unauthenticated. Expose it only to a trusted MCP client.
- `raw/` is append-only through the tools: candidates are added once and never
  overwritten or deleted, but nothing stops a local process from editing files on
  disk; call `wiki_index_rebuild` afterwards.
- Search is lexical (FTS5), not embedding-based. `wiki_context` is retrieval only; the
  calling agent writes the answer.
- Contradiction detection is a title-collision heuristic, not semantic analysis.
- One process per wiki root is assumed. SQLite runs in WAL mode.
- The per-space size limit (`maxSpaceBytes`) counts written pages plus `raw/` sources;
  revision history under `.revisions/` does not count toward it.

## Migration example

1. Copy existing Markdown or text sources into `<root>/spaces/<space>/raw/`.
2. Start the server and call `wiki_source_register` for each file.
3. Have the agent write pages in `wiki/` citing `raw/...` in `sources`.
4. Call `wiki_index_rebuild`, then `wiki_search` and `wiki_lint`.

The repository contains only code and synthetic examples; no personal data.

## License

MIT — see [LICENSE](LICENSE).
