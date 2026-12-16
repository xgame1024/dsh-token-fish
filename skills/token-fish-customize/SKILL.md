---
name: token-fish-customize
description: >-
  Use this skill when creating, modifying, or troubleshooting Token Fish customizations:
  Rules, Skills, Memory, Lifecycle Hooks (hooks.json), Config (config.json), or Personas.
  Guides selecting the right layer and applying the expected formats.
---

# Customizing Token Fish (`token-fish-customize`)

## 1. Choose the Right Customization Type

| Goal | Target Type | Location | Read Reference |
|---|---|---|---|
| Short enforceable guideline or coding constraint | **Rule** | `AGENTS.md`, `.agents/rules/*.md`, `<dataRoot>/rules/{projects/<repoId>,user}/` | [rules.md](./references/rules.md) |
| Multi-step workflow, runbook, or procedure | **Skill** | `.agents/skills/<name>/SKILL.md`, `<dataRoot>/skills/{projects/<repoId>,user}/` | [skills.md](./references/skills.md) |
| Durable user preference, project fact, or research note | **Memory** | Managed via `memory` (`action: "search" \| "get" \| "save"`) | [memory.md](./references/memory.md) |
| Automated shell script on lifecycle events | **Hook** | `.agents/hooks.json` or `<dataRoot>/hooks.json` | [hooks.md](./references/hooks.md) |
| Language, persona, rule budgets, or overrides | **Config / Persona** | `<dataRoot>/config.json`, `<dataRoot>/personas/<id>.md`, `<dataRoot>/prompts/default.md` | [config-and-persona.md](./references/config-and-persona.md) |
| Distributable multi-component package | **Bundle** | Activate the `token-fish-bundle` skill instead | — |

## 2. Authoring & Verification Workflow
1. Read only the relevant reference file above before editing.
2. Read `<dataRoot>/config.json` first to verify current paths, rule budgets, and active persona/bundles.
3. Author files using native `write`/`edit` (or `memory` with `action: "save"` for memories). Never store private keys or secrets under `<dataRoot>`.
4. Verify:
   - Rules / Config / Persona: check valid JSON in `<dataRoot>/config.json` and clean frontmatter in rule files (hot-reloaded on next assembly).
   - Skills: edits under `<dataRoot>/skills/` hot-reload automatically.
   - Memory: confirm retrieval via `memory` (`action: "search"`).
