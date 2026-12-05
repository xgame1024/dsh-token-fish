import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { Config, resolveOptions } from './config.js'
import { PersonaService } from './persona/service.js'
import { registerPersonaTool } from './persona/tools.js'
import { installSection, installSessionScope } from './section.js'

export const name = 'dsh-token-fish'

export const inject = ['systemPrompt']

export { Config }

/**
 * Read this package's own directory and version, so the prompt section can name
 * where the preset came from. A missing manifest costs the description line, not
 * the mount.
 * @returns {{packageDir: string, version: string}} the identity fields.
 */
function packageIdentity() {
  const manifest = new URL('../package.json', import.meta.url)
  const packageDir = dirname(fileURLToPath(manifest))
  try {
    return { packageDir, version: String(JSON.parse(readFileSync(manifest, 'utf8')).version) }
  } catch {
    return { packageDir, version: 'unknown' }
  }
}

export function apply(ctx, config) {
  const options = resolveOptions(config)
  const identity = packageIdentity()
  const persona = new PersonaService(ctx, {
    logger: ctx.logger,
    defaultPersona: options.defaultPersona,
    root: options.root,
  })
  installSessionScope(ctx, persona)
  installSection(ctx, persona, { root: options.root, ...identity })
  ctx.inject(['tools'], child => child.effect(
    () => registerPersonaTool(child, persona),
    'token-fish.tools()',
  ))
}
