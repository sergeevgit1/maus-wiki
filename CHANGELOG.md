# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- `wiki_source_capture`: any agent can submit a knowledge candidate. The tool
  writes it once into `raw/<project>/<YYYY-MM-DD>-<slug>-<sha8>.md`, registers the
  sha256 and adds the queue row. Duplicates by sha256 in the space return the
  existing path and create no second file; an existing raw file is never
  overwritten or deleted. Content is capped at 5 MB.
- `wiki_captures_list` (keeper queue: pending, ingested, skipped, all) and
  `wiki_capture_resolve` (close a row as ingested or skipped with an optional page
  and note; raw is never touched). The queue lives in a new `captures` table,
  created automatically with `CREATE TABLE IF NOT EXISTS`.
- Read-only mode now allows `wiki_source_capture` and `wiki_captures_list`: readers
  can send candidates while pages and raw stay out of their reach. `wiki_capture_resolve`
  is blocked with code `READ_ONLY`, like the other eight mutating tools.
- Generated `AGENTS.md` documents the capture flow instead of calling `raw/` closed
  to agents.
- `--read-only` flag and `MAUS_WIKI_READ_ONLY=1`: mutating tools answer with the
  `READ_ONLY` error code and change nothing; reads, search, context and lint keep
  working. `wiki_index_rebuild` still refreshes the SQLite cache but leaves
  `index.md` and `log.md` untouched, and a read-only server never creates a space
  on startup.
- `agent/` pack: keeper bot instructions (`SOUL.md`), step-by-step install, reference
  `AGENTS.md` template, MCP config example and `autopush.mjs` for daily push after lint.
- README section pointing to the agent pack.

## [0.1.0] — 2026-12-12

### Added

- MCP stdio server with 17 tools for a local Markdown wiki.
- Spaces under `spaces/<name>` with `raw/` read-only, `wiki/` writable, generated
  `index.md`, `log.md` and `AGENTS.md`.
- YAML frontmatter schema with field-level validation.
- Atomic writes, path containment, symlink rejection, page and space size limits.
- Optimistic concurrency via `base_sha`, with the current sha in conflict errors.
- Revisions stored in SQLite and as JSON files; history, revision read and revert.
- Soft delete into `wiki/.trash/`.
- SQLite FTS5 search with bm25, snippets, prefix queries, source-path matching and
  optional raw-source search; rebuildable cache.
- Lint for broken links, orphans, empty pages, duplicate titles, pages without a
  source, stale pages and contradiction candidates.
- Backlinks for Markdown links and `[[wikilinks]]`.
- `wiki_context` retrieval with a character budget.
- Tests for nine invariants, an MCP stdio end-to-end test and a runnable scenario.
- GitHub Actions CI on Node 22 and 24, Dockerfile, MCP config example.

### Known limitations

- stdio transport only; no HTTP transport yet.
- Lexical search only; no embeddings.
- Single-process SQLite; no cross-process locking.
- No authentication; intended for a trusted local MCP client.
