# Managing Persistent Memory

## Scopes & Kinds
- **Scopes**:
  - `project`: Isolated per repository (`<dataRoot>/memory/projects/<repoId>/`).
  - `global`: Shared across all repositories (`<dataRoot>/memory/global/`).
  - `user`: User-specific preferences and workflows (`<dataRoot>/memory/user/`).
- **Kinds**:
  - `profile`: User preferences, communication style, environment conventions.
  - `fact`: Verified project facts, architecture invariants, deployment quirks.
  - `reference`: Technical research conclusions, protocol details, design notes.
- **Sources**: `user-stated` | `verified` | `doc` | `inferred`.

## Best Practices
1. Always call `memory` (`action: "search"`) before `memory` (`action: "save"`) to avoid duplicates.
2. Structure memory bodies with clear `## ` section headings — `memory` (`action: "search"`) scores at the `## ` section level (Title > Section Heading / Tags > Body) with CJK Bigram + ASCII tokenization, and `memory` (`action: "get"`) can fetch a single `## ` section cleanly.
3. Pass `id` to `memory` (`action: "save"`) when updating an existing memory document.
4. Never save private keys, API tokens, or credentials — `memory` (`action: "save"`) enforces the secret redline and will reject them.
