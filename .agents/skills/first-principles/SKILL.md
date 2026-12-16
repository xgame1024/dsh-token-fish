---
name: first-principles
description: >-
  Use before proposing a solution for design, architecture, solution selection,
  root-cause analysis, trade-offs, refactoring, feasibility, or an ambiguous request:
  decompose the problem into evidence-backed facts and explicit assumptions, derive the
  answer from them, and state falsifiers. Skip for lookups, mechanical edits, and
  explicit instructions.
---

# First-Principles Reasoning

Reason from ground truths, not from convention or analogy. The deliverable is a short **前提与推导** block that a reviewer can audit.

## When to use
- Designing a feature/mechanism, choosing between approaches, architecture or refactor plans, root-cause analysis, feasibility calls.
- A request ambiguous enough that the obvious "standard answer" may not fit.
- Skip: fact lookups, mechanical edits, explicit step-by-step instructions. Do not pad trivial work with the block.

## Procedure
1. **Restate the problem** — goal and success criterion in one or two sentences, independent of any proposed solution.
2. **List ground truths** — facts that cannot be denied, each with evidence (`file:line`, command output, URL, memory id). Verify what is cheap to verify instead of assuming it.
3. **Surface assumptions** — anything not yet proven. Mark `[已验证]` with evidence, or `[未验证]` with how it could be falsified. Never pass an unverified assumption off as a fact.
4. **Derive** — build the answer upward from facts and assumptions; explain why the closest alternative violates a fact or constraint.
5. **State falsifiers** — what observation would prove the conclusion wrong. If nothing could, it is not first-principles reasoning.

## Where to write it
- Design/plan doc under `<brainDir>` (e.g. `plan.md`): include the block in the doc and add `firstPrinciples: true` to its YAML frontmatter.
- Triggering task with no design doc: write `<brainDir>/first-principles.md` containing the block.
- Headings inside a fenced code block do not count; the `##`/`###` headings must be real Markdown.

## Block template

## 前提与推导

### 事实
- <不可否认的事实>（证据：<file:line 或命令输出>）

### 假设
- [已验证] <假设>（证据：<...>）
- [未验证] <假设>（证伪：<什么结果说明它不成立>）

### 推导
<从事实与假设推出结论；对照最接近的替代方案，说明它违反了哪条事实或约束。>

### 可证伪条件
- <出现什么结果说明结论是错的>

## Self-check before finishing
- `### 事实`: at least one bullet, each containing `证据：` or `evidence:`.
- `### 假设`: at least one bullet; each marked `[已验证]` (needs `证据：`) or `[未验证]` (needs `证伪：`).
- `### 推导`: non-empty, at least 20 characters.
- `### 可证伪条件`: non-empty.
- This is a soft rule enforced by you, not by hooks: verify your block against the checks above before finishing, and do not present a block that skips evidence, assumptions, derivation, or falsifiers as first-principles reasoning.
