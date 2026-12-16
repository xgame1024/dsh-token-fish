---
name: plan
description: >-
  Use this skill before implementing non-trivial features, refactors, or multi-file changes
  to research the codebase, draft an approval-gated plan artifact in <brainDir>/plan.md,
  and execute in verified phases after user confirmation.
---

# Plan-First Execution Workflow

## 1. Research Before Designing
1. Inspect the relevant files, entry points, tests, and active rules (`read`, `glob`, `grep`, `memory` with `action: "search"`).
2. Identify hard constraints, invariants, external contracts, and edge cases.
3. If high-leverage design trade-offs remain ambiguous, run the `grill-me` skill first before locking the plan.

## 2. Draft the Plan Artifact
Write `<brainDir>/plan.md` using native `write` with YAML frontmatter:

```yaml
---
summary: Concise overview of the goal, design, and verification steps.
userFacing: true
requestFeedback: true
---
```

Include only high-signal sections:
- **Goal & Non-Goals**: What is in scope and explicitly out of scope.
- **Architecture & Key Changes**: Affected files (as clickable `file:///` links) and interface boundaries.
- **Phased Implementation Steps**: Ordered, small, independently testable milestones.
- **Verification Plan**: Exact commands/tests and acceptance criteria.
- **前提与推导 (required)**: append a `## 前提与推导` block per the `first-principles` skill (事实/假设/推导/可证伪条件). `plan.md` under `<brainDir>` should include it for non-trivial design work.

## 3. Review Gate
- After writing `<brainDir>/plan.md`, **stop and wait for user confirmation**.
- Link to `[plan.md](file:///...)` in chat and highlight only the key trade-offs or open questions — do not paste or re-summarize the entire plan.

## 4. Execute & Verify
Once approved:
1. Implement phase by phase, running tests after each phase.
2. Keep temporary scripts or logs inside `<scratchDir>`.
3. Finish with full regression tests and a concise summary of verified outcomes.
