# Bundle Manifest & `plugins.json` Reference

## `plugin.json` (Standard JSON)
```json
{
  "name": "k8s-ops",
  "displayName": "Kubernetes Operations",
  "description": "Safe kubectl workflows, cluster diagnostics, and manifest validation rules.",
  "version": "1.0.0",
  "disabled": false
}
```

- `name`: Unique lowercase kebab-case bundle key (defaults to directory name if omitted).
- `description`: Concise summary of the domain capability.
- `disabled`: Optional boolean (`true` ships the bundle turned off until enabled in `config.json`).
- Keep bundles focused on **one coherent domain** so users can toggle them cleanly without unintended side effects.

## Root `hooks.json` Requirement
Runtime discovery loads `hooks.json` **strictly from the bundle root** (`<bundleDir>/hooks.json`). Bundle hooks automatically receive:
- `PLUGIN_ROOT`: Absolute path to `<bundleDir>`
- `PLUGIN_DATA`: Persistent data directory `<dataRoot>/plugin-data/<bundleName>`

## Registering External Bundles (`plugins.json`)
Place in `.agents/plugins.json` (workspace) or `<dataRoot>/plugins.json` (global):

```json
{
  "inherits": [
    { "path": "/shared/team-plugins.json", "exclude": ["deprecated-pack"] }
  ],
  "entries": [
    { "path": "./internal-bundles", "include_only": ["k8s-ops"] }
  ]
}
```
