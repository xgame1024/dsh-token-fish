import { createMemoryTool } from './memory-tools.js'
import { createTranscriptReadTool } from './transcript-read.js'

export function createAllToolDefinitions(deps) {
  return [
    createTranscriptReadTool(deps),
    createMemoryTool(deps),
  ]
}

export function registerAllTools(toolsRegistry, deps, defineTool = def => def) {
  const defs = createAllToolDefinitions(deps)
  const disposers = []
  const registeredNames = []
  const failedNames = []

  for (const def of defs) {
    try {
      const compiled = defineTool(def)
      const dispose = toolsRegistry.register(compiled)
      if (typeof dispose === 'function') disposers.push(dispose)
      registeredNames.push(def.name)
    } catch (err) {
      failedNames.push(def.name)
      deps?.logger?.warn?.(
        `[token-fish] Failed to register tool "${def.name}": ${err?.message || String(err)}`,
      )
    }
  }

  if (failedNames.length > 0) {
    deps?.logger?.warn?.(
      `[token-fish] Tool registration incomplete: registered [${registeredNames.join(', ')}], failed [${failedNames.join(', ')}].`,
    )
  }

  return () => {
    for (const dispose of disposers) {
      try { dispose() } catch { /* ignore */ }
    }
  }
}
