# Authoring Skills

## Directory Layout
Place each skill in its own kebab-case folder:

```text
<skills-root>/<skill-name>/
├── SKILL.md          # Required: YAML frontmatter (name, description) + concise steps
├── references/       # Optional: detailed docs loaded on demand
├── scripts/          # Optional: helper scripts
├── examples/         # Optional: reference snippets
└── resources/        # Optional: templates or assets
```

## Required `SKILL.md` Frontmatter
```yaml
---
name: my-workflow
description: >-
  Describe in third-person what this skill does and exactly when the agent should activate it.
---
```

## Discovery Locations & Priority (all `rank < 600`)
1. Workspace `.agents/skills/*` (and `.agent/skills/*`) walking up `cwd → .git` root
2. Workspace `.agents/skills.json` (`entries` + `inherits` + `include_only` / `exclude`)
3. Project `<dataRoot>/skills/projects/<repoId>/*`
4. User `<dataRoot>/skills/user/*`
5. Global `<dataRoot>/skills.json`
6. Enabled Bundles (`<bundle>/skills/*`, auto-namespaced `<bundleName>:<skillName>` on collision)
7. Built-in plugin skills

## Declarative `skills.json` Schema
```json
{
  "inherits": [
    { "path": "/shared/skills.json", "include_only": ["lint"], "exclude": ["legacy"] }
  ],
  "entries": [
    { "path": "./team-skills", "exclude": ["draft"] }
  ]
}
```
Edits under `<dataRoot>/skills/` or `skills.json` trigger automatic hot-reload.
