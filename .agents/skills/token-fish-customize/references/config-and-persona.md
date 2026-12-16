# Config (`config.json`), Templates & Personas

## `<dataRoot>/config.json` (Hot-Reloaded on Every Assembly)
Standard JSON only (`JSON.parse`). Invalid JSON automatically falls back to the last valid config and logs a warning diagnostic.

```json
{
  "responseLanguage": "zh",
  "persona": "fish",
  "budget": 120000,
  "rulesBudget": 20000,
  "toolOutputMaxChars": 1500,
  "readOutputMaxChars": 4000,
  "ptcOutputMaxChars": 2000,
  "exploreOutputMaxChars": 4000,
  "pointerThresholdChars": 8000,
  "exploreEnabled": true,
  "explorePreset": "token-fish-search",
  "exploreTimeoutMs": 180000,
  "autoLearn": true,
  "autoLearnMinToolCalls": 35,
  "autoLearnMaxPerSession": 1,
  "disableRules": [],
  "alwaysOnRules": [],
  "bundles": {},
  "gitGate": true,
  "extraSecretPatterns": [],
  "promptPassthroughSections": ["tools:ptc-only", "tools:sdk"]
}
```

- `responseLanguage`: `"zh"` or `"en"`
- `persona`: Default persona ID (`"fish"`, `"none"`, or any custom stem in `<dataRoot>/personas/<id>.md`)
- `budget`: Warning threshold in bytes for the full static system prompt
- `rulesBudget`: Aggregate token budget for non-builtin `always_on` rules (default `20000` tokens)
- `toolOutputMaxChars`: Real-time `PostToolUse` preview cap in chars for noisy transient tool outputs (`pwsh`/`bash`/`grep`/`glob`/`web_fetch`, default `1500`; `0` disables). Oversized outputs spill in full to `<scratchDir>/tool-outputs/` and return a bounded head+tail preview with total line/char counts and the spill path.
- `readOutputMaxChars`: Real-time `PostToolUse` cap in chars for file reads (`read`/`read_file`/`view_file`, default `4000`; `0` disables). Oversized reads snap to line boundaries and point back to the existing file with exact omitted line ranges for sliced `offset`/`limit` follow-ups.
- `ptcOutputMaxChars`: Real-time `PostToolUse` preview cap in chars for `run_code` outputs (default `2000`; `0` disables). Oversized `run_code` outputs spill in full to `<scratchDir>/tool-outputs/`.
- `exploreOutputMaxChars`: Preview cap in chars for the `explore` sub-agent tool answer (default `4000`; `0` disables).
- `pointerThresholdChars`: Pointer-only tier threshold (default `8000`). Non-read tool outputs larger than this are not previewed: only a compact descriptor (line/char counts + spill path + `grep`/`read` hint) enters context; full text stays in `<scratchDir>/tool-outputs/`. Ignored when not greater than the tool's own preview cap. `0` disables the pointer tier.
- `exploreEnabled`: Whether the `explore` tool executes (default `true`; the tool is only registered when the host exposes `ctx.subagents`).
- `explorePreset`: Sub-agent preset id used by `explore` (default `"token-fish-search"`, defined in `cordis.patch.yml`).
- `exploreTimeoutMs`: Timeout for one `explore` call in ms (default `180000`; minimum `1000`).
- `autoLearn`: Enable/disable high-signal single-step Auto-Learn at turn stop (default `true`; root session only, writes only to `memory/` with `source: "inferred"`).
- `autoLearnMinToolCalls`: Minimum tool calls in a turn before Auto-Learn triggers (default `35`).
- `autoLearnMaxPerSession`: Maximum times Auto-Learn can append a trailing turn per session (default `1`; `0` disables).
- `disableRules` / `alwaysOnRules`: Override rule activation by rule name, ID, or file stem
- `bundles`: `{ "<bundleId>": true | false }` overrides `plugin.json` `disabled`
- `gitGate`: Enable/disable the stateless destructive Git redline guard
- `promptPassthroughSections`: Host-owned system-prompt section names kept intact when Token Fish blanks all non-owned sections (default `["tools:ptc-only", "tools:sdk"]` — the PTC notice and generated `run_code` SDK declarations). Set `[]` to blank everything except `deployment:persona-prefix`; add names if a host version renames its tool-guidance sections.

## Personas & Prompt Template Overrides
- **Switch default persona**: Edit `"persona"` in `<dataRoot>/config.json` (e.g. `"fish"`, `"none"`, or a custom stem); takes effect on the next prompt assembly (avoid switching mid-session to preserve prompt cache).
- **Custom persona**: Write `<dataRoot>/personas/<id>.md`.
- **Template override**: Write `<dataRoot>/prompts/default.md` supporting `{{language}}`, `{{persona}}`, `{{rules.bodies}}`, and `{{rules.index}}`. Never insert dynamic per-session values into the static template.
