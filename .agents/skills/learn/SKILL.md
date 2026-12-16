---
name: learn
description: >-
  Use this skill when the user corrects the agent, resolves a tricky setup/bug, or asks to
  capture lessons learned from the session into durable Rules, Skills, or Memory.
---

# Session Learning & Persistence Workflow (`learn`)

## 1. Mine the Transcript (Two-Tier)
1. Call `transcript_read` with `mode: "scan"` (try `filter: "user"` and `filter: "error"`, or keyword `query`) on the current session (or a specified `sessionId`) to find corrections, dead ends, and breakthroughs.
2. Call `transcript_read` with `mode: "full"` on only the targeted `seq` numbers to read exact details without flooding context.

## 2. Classify Each Lesson
Choose the **single** right home — never duplicate the same lesson across multiple layers:
- **Rule** (`.agents/rules/<name>.md`, `<dataRoot>/rules/projects/<repoId>/<name>.md`, or `<dataRoot>/rules/user/<name>.md`): Short, enforceable constraint or guideline (`always_on`, `model_decision`, or `glob`).
- **Skill** (`.agents/skills/<skill-name>/SKILL.md`, `<dataRoot>/skills/projects/<repoId>/<skill-name>/SKILL.md`, or `<dataRoot>/skills/user/<skill-name>/SKILL.md`): Multi-step repeatable procedure, runbook, or workflow. Never place skills in unlisted folders like `<dataRoot>/skills/pool/` unless registered in `<dataRoot>/skills.json`.
- **Memory** (`memory` with `action: "save"`): Durable factual knowledge (`profile` for user preferences, `fact` for project/env facts, `reference` for technical research).
  - Run `memory` (`action: "search"`) first to check for existing entries that should be updated instead of duplicated.

## 3. Draft Review Artifact
Write `<brainDir>/learn-review.md` with frontmatter:

```yaml
---
summary: Proposed lessons extracted from session transcript for user approval before persisting.
userFacing: true
requestFeedback: true
---
```

For each proposed item, list: target layer (`Rule` / `Skill` / `Memory`), exact target path or scope, rationale from transcript `seq`, and exact concise content to write.

## 4. Persist After Approval
1. Stop and wait for the user to approve or trim `<brainDir>/learn-review.md`.
2. After confirmation:
   - Save memories with `memory` (`action: "save"`, respecting the secret redline).
   - Write/edit rules or skills with native `write`/`edit` (triggers automatic Git snapshot and skill hot-reload).
3. Verify via `memory` (`action: "search"`) or by reading the written rule/skill file that the persisted customization is active.
