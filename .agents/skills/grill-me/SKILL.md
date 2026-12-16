---
name: grill-me
description: >-
  Use this skill to conduct a focused, high-leverage architectural or requirements interview
  via ask_user before designing or coding, resolving ambiguous branches and trade-offs rapidly.
---

# High-Leverage Architectural Interview (`grill-me`)

## Goal
Resolve the 3–6 highest-leverage design decisions that genuinely change architecture, data flow, or user experience — without wasting turns on trivial details.

## Procedure
1. **Read First**: Inspect existing specs, code, and active rules before asking a single question. Never ask anything already answered in the repository.
2. **Identify True Fork Points**: List only decisions where different choices lead to materially different module boundaries, persistence models, compatibility guarantees, or UX.
3. **Frame Tight Rounds with `ask_user`**:
   - Ask 3–5 concise multiple-choice questions per round (max 2 rounds unless scope expands).
   - Always put your recommended option first, prefixed with `(Recommended)`, and state the concrete trade-off in 1 line.
   - State obvious engineering baselines briefly upfront ("unless objected, I will assume X") instead of turning them into questions.
4. **Converge & Hand Off**:
   - Once decisions converge, summarize the locked decisions briefly or transition directly into the `plan` skill (`<brainDir>/plan.md` with `requestFeedback: true`).
