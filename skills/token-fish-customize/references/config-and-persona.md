# Config (`config.json`), Templates & Personas

## `<dataRoot>/config.json` (Hot-Reloaded on Every Assembly)
Standard JSON only (`JSON.parse`). Invalid JSON automatically falls back to the last valid config and logs a warning diagnostic.

```json
{
  "responseLanguage": "zh",
  "persona": "fish",
  "budget": 120000,
  "rulesBudget": 20000,
  "toolOutputMaxChars": 6000,
  "readOutputMaxChars": 18000,
  "ptcOutputMaxChars": 12000,
  "autoLearn": true,
  "autoLearnMinToolCalls": 35,
  "autoLearnMaxPerSession": 1,
  "disableRules": [],
  "alwaysOnRules": [],
  "bundles": {},
  "gitGate": true,
  "extraSecretPatterns": []
}
```

- `responseLanguage`: `"zh"` or `"en"`
- `persona`: Default persona ID (`"fish"`, `"none"`, or any custom stem in `<dataRoot>/personas/<id>.md`)
- `budget`: Warning threshold in bytes for the full static system prompt
- `rulesBudget`: Aggregate token budget for non-builtin `always_on` rules (default `20000` tokens)
- `toolOutputMaxChars`: Real-time `PostToolUse` cap in chars for noisy transient tool outputs (`pwsh`/`bash`/`grep`/`glob`/`web_fetch`, default `6000`; `0` disables). Oversized outputs spill in full to `<scratchDir>/tool-outputs/`.
- `readOutputMaxChars`: Real-time `PostToolUse` cap in chars for file reads (`read`/`read_file`/`view_file`, default `18000`; `0` disables). Oversized reads snap to line boundaries and point back to the existing file with exact omitted line ranges for sliced `offset`/`limit` follow-ups.
- `ptcOutputMaxChars`: Real-time `PostToolUse` cap in chars for `run_code` outputs (default `12000`; `0` disables). Oversized `run_code` outputs spill in full to `<scratchDir>/tool-outputs/`.
- `autoLearn`: Enable/disable high-signal single-step Auto-Learn at turn stop (default `true`; root session only, writes only to `memory/` with `source: "inferred"`).
- `autoLearnMinToolCalls`: Minimum tool calls in a turn before Auto-Learn triggers (default `35`).
- `autoLearnMaxPerSession`: Maximum times Auto-Learn can append a trailing turn per session (default `1`; `0` disables).
- `disableRules` / `alwaysOnRules`: Override rule activation by rule name, ID, or file stem
- `bundles`: `{ "<bundleId>": true | false }` overrides `plugin.json` `disabled`
- `gitGate`: Enable/disable the stateless destructive Git redline guard

## Personas & Prompt Template Overrides
- **Switch default persona**: Edit `"persona"` in `<dataRoot>/config.json` (e.g. `"fish"`, `"none"`, or a custom stem); takes effect on the next prompt assembly (avoid switching mid-session to preserve prompt cache).
- **Custom persona**: Write `<dataRoot>/personas/<id>.md`.
- **Template override**: Write `<dataRoot>/prompts/default.md` supporting `{{language}}`, `{{persona}}`, `{{rules.bodies}}`, and `{{rules.index}}`. Never insert dynamic per-session values into the static template.
