# Authoring Rules

## Priority Order (Highest → Lowest)
1. **Workspace**: `cwd → .git` root (nearest directory wins) — standalone `AGENTS.md` / `GEMINI.md` and `.agents/rules/**/*.md` (fallback `.agent/rules/**/*.md`).
2. **Project**: `<dataRoot>/rules/projects/<repoId>/**/*.md`
3. **User**: `<dataRoot>/rules/user/**/*.md`
4. **Bundle**: Enabled bundles' `rules/`
5. **Plugin (built-in)**: Read-only `rules/AGENTS.md` (exempt from the 20,000-token non-builtin budget)

## Frontmatter & Triggers
Standalone `AGENTS.md` / `GEMINI.md` needs no frontmatter and defaults to `always_on`. Other `.md` files support:

```yaml
---
name: api-error-handling
trigger: model_decision   # always_on | model_decision | glob | manual
description: Rules for HTTP error responses and status codes.
globs: ["src/api/**/*.ts"] # Used when trigger is glob
---
```

- `always_on`: Inlined into the static system prompt within the aggregate token budget (default 20,000 tokens). Over-budget rules are demoted whole to the index with absolute paths.
- `model_decision`: Listed in the On-Demand Rules Index with absolute path and `description`; read via native `read` when relevant.
- `glob`: Excluded from the static prompt; activated once per session via steering when matching files are read or edited.
- `manual`: Omitted from prompt unless promoted via `config.json` `alwaysOnRules`.

## Includes & Limits
- Local includes via `@[label](./relative/file.md)` are expanded recursively (cycle-guarded, max depth 5).
- Per-file cap: **24,000 bytes** (truncated cleanly on line boundaries).
- Override activation in `<dataRoot>/config.json` via `disableRules` or `alwaysOnRules`.
