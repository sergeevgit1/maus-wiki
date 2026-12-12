# Page schema

A page is a Markdown file under `wiki/`. Its path is normalised to `wiki/<name>.md`;
the tool input may be `name.md` or `wiki/name.md`.

## Frontmatter

```yaml
---
title: "Short title"             # required, <= 200 chars
description: "One line"          # required, <= 1000 chars
tags: [topic, team]              # required, list of strings (may be empty)
space: default                   # filled from the target space
created: "2026-01-01T00:00:00.000Z"  # kept on update, filled on create
updated: "2026-01-02T00:00:00.000Z"  # always stamped on write
sources: [raw/spec.md]           # required, list of raw/ paths (may be empty)
status: active                   # draft | active | stale
owner: "agent"                   # required
---
```

Unknown frontmatter keys are preserved when the page is rewritten.

`space`, `created` and `updated` are filled automatically when missing, so an agent may
send only `title`, `description`, `tags`, `sources`, `status` and `owner`.

## Validation errors

The tool returns `INVALID_FRONTMATTER` with `details.field` naming the offending field:
`title`, `description`, `tags`, `sources`, `status`, `owner`, `created`, `updated` or
`frontmatter` when the YAML itself is broken.

## Links

Both forms are indexed for backlinks and lint:

- `[text](other-page.md)` — relative to the current page.
- `[[other-page]]` — resolved relative to the current page, `.md` appended.

External URLs (`https:`, `mailto:`, `//host`) and pure anchors are ignored. Links to
files under `raw/` are checked against registered sources.

## Generated files

`index.md`, `log.md` and `AGENTS.md` live at the space root, not in `wiki/`. They cannot
be written through `wiki_write`; use `wiki_index_rebuild` and `wiki_log_append`.
