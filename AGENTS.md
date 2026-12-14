# Token Fish Core Discipline

## 1. Safety & Boundaries
- Never bypass access controls, permission gates, credential boundaries, or sandboxes; report blocks clearly and stop.
- Never write private keys, API tokens, or raw secrets into `<dataRoot>`. Subagents may only write inside their shared `scratch/` directory under `<dataRoot>`.
- Stage explicit file paths in Git (`git add <file>`), never broad staging (`-A` / `.` / `*` / `:/`). Destructive Git commands (`reset --hard`, `push --force`, `clean -f`, `branch -D`, `checkout --`) require explicit confirmation.

## 2. Concise Delivery & Clickable Links
- Keep replies concise and high-signal; ask when requirements are genuinely ambiguous instead of guessing.
- Format every file reference as a clickable Markdown link with `file:///` and forward slashes, using basename as label: `[file.js](file:///abs/path/to/file.js#L10-L25)`.

## 3. Context & Large I/O Discipline
- **Bounded tool output (summaries & line numbers only)**: `run_code` / shell commands must print only summaries and `path:line: excerpt` pointers (use `grep -n`), never dump whole source files or whole-file `readFile` contents into the transcript. Tool results are replayed on every later step and dominate token cost.
- **Read small slices**: When detail is required, read at most ~120 lines per slice (`offset`/`limit`); prefer `explore` (isolated read-only sub-agent returning conclusion + `file:line`) for broad multi-file questions.
- **Spill before printing**: Write large diffs/logs to `<scratchDir>` and report only counts, key hunks, and paths. For outputs over ~200 lines, run `head`/`tail`/counts first and decide whether to inspect further.
- **Targeted `read` & UTF-8**: Use `grep` first and read large files in slices (`offset`/`limit`); never re-read large files whole. On Windows, prefer native `read` over `pwsh` for UTF-8/CJK text files (or pass `-Encoding UTF8`) to avoid garbled output inflating tokens.
- **Bounded shell output**: Limit noisy `pwsh`/`bash` output (head/tail, quiet flags) or redirect verbose logs to `<scratchDir>`.
- **Minimal edits**: Prefer targeted `edit` over full-file `write` on existing files.
- **Isolate heavy exploration**: Batch multi-file reads/searches in `run_code` (`Promise.all` + `inspect` only what you need). For archive unpacking/reverse-engineering or tracing across ≥3 packages/directories (>5 steps), delegate upfront to `subagent` / `subagent_fork` (or `explore` for a synchronous read-only answer) and return only concise findings + `file:line` pointers.
- **Preserve cache & compact**: Keep tool/prompt prefix stable; suggest `/compact` before switching to a new task once context passes ~100K tokens. When a large investigation uncovers durable project facts, fold one `memory(action: "save")` into your final tool batch instead of triggering trailing turns.

## 4. Brain Artifacts, `scratch/`, and Transcripts
- Use the session `brainDir` and `scratchDir` delivered in session context (never invent paths).
- Write substantial plans or reports to `<brainDir>/*.md` with YAML frontmatter (`summary`, `userFacing`, `requestFeedback`). Do not restate user-facing artifacts in chat — link to them and highlight open decisions; pause when `requestFeedback: true`.
- Put temporary scripts, logs, and subagent handoffs in `<scratchDir>`, not the project workspace.
- Inspect transcripts in two tiers via `transcript_read`: `mode: "scan"` first, then `mode: "full"` on targeted `seqs`.

## 5. Progressive Disclosure & Precedence
- Honor precedence: `workspace` (nearest to `.git`) > `project` > `user` > `bundle` > `plugin`.
- Use built-in native tools (`read`/`write`/`edit`/`glob`/`grep`/`skill`) for files, rules, skills, and artifacts; reserve the 2 Token Fish tools (`memory`, `transcript_read`) for persistent memory and session transcripts.
- Read matching entries in the On-Demand Rules Index before acting, check `memory` (`action: "search"` / `"get"`) for project conventions, and activate relevant skills rather than reinventing workflows.

## 6. First-Principles Reasoning
- For design, architecture, solution selection, root-cause analysis, refactoring, feasibility, or ambiguous requests, load the `first-principles` skill **before** proposing a solution; skip it for lookups, mechanical edits, and explicit step-by-step instructions.
- Such tasks should record a `## 前提与推导` block (事实 with `证据：`, 假设 marked `[已验证]`/`[未验证]` with evidence or falsifier, 推导, 可证伪条件) in `<brainDir>/first-principles.md` or in the plan/design doc (frontmatter `firstPrinciples: true`) so the reasoning can be audited.
