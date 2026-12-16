---
name: token-fish-bundle
description: >-
  Use this skill to create, package, register, enable, or disable reusable domain Bundles
  (plugin packages containing plugin.json, rules/, skills/, and root hooks.json) in Token Fish.
---

# Domain Bundle Management & Authoring (`token-fish-bundle`)

A **Bundle** is a namespaced, toggleable domain package that ships related Rules, Skills, and Hooks as a single unit.

## 1. Decide Scope & Placement
- **Project / Team shared (VCS)**: Place in `.agents/plugins/<name>/` or register an external directory via `.agents/plugins.json`.
- **Personal / Machine-wide**: Place in `<dataRoot>/bundles/<name>/` or register via `<dataRoot>/plugins.json`.
- Inspect `<dataRoot>/config.json`, `<dataRoot>/bundles/`, and `.agents/plugins/` first to avoid bundle `name` collisions (first discovered wins).

## 2. Author the Bundle
Create only the directories the bundle actually needs (see [bundle-schema.md](./references/bundle-schema.md) for exact manifest and `plugins.json` syntax):

```text
<bundle-root>/<name>/
├── plugin.json        # Required: standard JSON manifest (name, description, disabled?)
├── rules/             # Optional: AGENTS.md (always_on) or frontmatter-driven *.md
├── skills/<skill>/    # Optional: SKILL.md (auto-namespaced <bundle>:<skill> on collision)
└── hooks.json         # Optional: MUST be placed at bundle root (receives PLUGIN_ROOT / PLUGIN_DATA)
```

## 3. Enable, Disable & Verify
- **Enablement precedence**: `<dataRoot>/config.json` `bundles["<id>"]` > `plugin.json` `disabled` > enabled (`true`).
- Toggle a bundle by setting `"bundles": { "<bundleId>": true | false }` in `<dataRoot>/config.json` (hot-reloaded immediately; skills invalidate automatically).
- Verify by checking `<dataRoot>/config.json` and the bundle's `plugin.json` / `rules/` / `skills/` files.
