# Authoring Lifecycle Hooks (`hooks.json`)

## File Locations (Merged in Order)
1. `<dataRoot>/hooks.json`
2. Workspace `.agents/hooks.json` (and `.agent/hooks.json`)
3. Enabled Bundle root `<bundle>/hooks.json` (receives `PLUGIN_ROOT` and `PLUGIN_DATA` env vars)

## `hooks.json` Schema (Standard JSON)
```json
{
  "my-guard": {
    "enabled": true,
    "SessionStart": [
      { "type": "command", "command": "./scripts/start.sh", "timeout": 15 }
    ],
    "PreToolUse": [
      {
        "matcher": "write|edit",
        "hooks": [{ "type": "command", "command": "./scripts/check.mjs", "timeout": 30 }]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "bash|pwsh",
        "hooks": [{ "type": "command", "command": "./scripts/post.mjs" }]
      }
    ],
    "Stop": [
      { "type": "command", "command": "./scripts/stop.mjs" }
    ]
  }
}
```

## Stdin / Stdout Contract (camelCase JSON)
- **Stdin common fields**: `conversationId`, `workspacePaths`, `transcriptPath`, `artifactDirectoryPath`, `modelName`, `lastUserInput`, `hookEventName`, `cwd`.
- **`SessionStart` stdout**: `{ "injectSteps": [{ "systemMessage": { "systemMessage": "..." } }] }`
- **`PreToolUse` stdout**: `{ "decision": "allow" | "deny" | "ask" | "force_ask", "reason": "..." }` (Note: tool arguments are deep-frozen before `PreToolUse`; `overwrite` is ignored with a warning.)
- **`PostToolUse` stdout**: `{ "overwriteResult": "..." }` (applied immutably during `PostToolUse`; last hook setting it wins, while built-in Artifact review gates are preserved.)
- **`Stop` stdout**: `{ "decision": "continue", "reason": "..." }` (guarded to at most 1 continuation per turn; check `continuationActive` on stdin)
- **Error semantics**: Non-zero exit, timeout (default 30s), or invalid JSON fails open and logs a warning.
