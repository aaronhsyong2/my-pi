---
description: Create, update, search, and manage project documentation in docs/ with consistent structure
---
# Project Docs

Manage project documentation in `docs/`.

## Subcommands

Parse the arguments to determine intent:

- `create <category> <topic>` — New doc (categories: research, architecture, decision, guide, api)
- `update <path>` — Update existing doc, refresh `updated` field
- `search <query>` — Search docs by content, tags, or titles
- `index` — Rebuild `docs/INDEX.md`
- `status` — Show staleness report

## Documentation Structure

```
docs/
├── INDEX.md            # Auto-maintained directory
├── research/           # Library comparisons, domain research
├── architecture/       # System design, data flow, components
├── decisions/          # ADRs — why X over Y
├── guides/             # Setup, deployment, workflow how-tos
└── api/                # Endpoint docs, schema references
```

## Frontmatter

Every doc file requires:

```yaml
---
title: "Document Title"
category: research | architecture | decision | guide | api
tags:
  - kebab-case-tag
created: YYYY-MM-DD
updated: YYYY-MM-DD
status: draft | active | archived
related:
  - "[Title](../category/file.md)"
---
```

## Workflows

### create

1. Ensure `docs/<category>/` exists.
2. Generate filename: kebab-case topic. ADRs use `NNN-slug.md` (zero-padded).
3. Apply frontmatter template.
4. Write file.
5. Rebuild `docs/INDEX.md`.
6. Confirm what was created.

### update

1. Read existing doc.
2. Apply changes.
3. Update `updated` field to today's date.
4. Rebuild index if title or category changed.

### search

1. Grep `docs/` for query across content, tags, and titles.
2. Present results with path, title, and excerpt.

### index

1. Scan all `.md` files in `docs/` subdirectories.
2. Parse frontmatter (title, category, status).
3. Rebuild `docs/INDEX.md` grouped by category, sorted alphabetically.
4. Exclude archived docs from main listing.

### status

1. Scan all docs for `updated` field.
2. Flag docs not updated in 90+ days as stale.
3. Flag docs with `status: draft` older than 30 days.
4. Present staleness report sorted by age.

## Rules

1. One topic per document
2. Tags always kebab-case
3. Dates always ISO 8601 absolute
4. Cross-reference with standard markdown links (not wikilinks)
5. ADR filenames: `NNN-slug.md` with zero-padded numbers

$@
