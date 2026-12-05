import { homedir } from 'node:os'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'

export const FALLBACK_PERSONA = 'fish'

export const Config = z.object({
  defaultPersona: z
    .string()
    .default(FALLBACK_PERSONA)
    .description('Persona id a session uses until it chooses another.'),
})

export function dataRoot(env = process.env) {
  const configured = env.DSH_HOME?.trim()
  const home = configured === undefined || configured.length === 0 ? join(homedir(), '.dsh') : configured
  return join(home, 'token-fish')
}

/**
 * Read the finished options, rejecting a configuration the module cannot honour.
 * @param {object} [config] - the validated plugin configuration.
 * @returns {{defaultPersona: string, root: string}} the options.
 * @throws when a configured value is unusable.
 */
export function resolveOptions(config) {
  const defaultPersona = config?.defaultPersona ?? FALLBACK_PERSONA
  if (typeof defaultPersona !== 'string' || defaultPersona.length === 0) {
    throw new Error('token-fish: defaultPersona must be a non-empty string')
  }
  return { defaultPersona, root: dataRoot() }
}
