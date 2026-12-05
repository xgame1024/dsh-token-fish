/**
 * The skill module entry: mount the provider that serves every layer, hand the
 * prompt section its source, and expose the one tool that lists and publishes pool
 * candidates.
 *
 * All three layers are served by `provider.js` rather than registered one by one.
 * The registry only re-lists a provider it has invalidated, which is what lets a
 * skill published mid-session become loadable on the next step; a start-up
 * registration cannot do that, and it also gave the index and the loadable set two
 * separate chances to disagree.
 *
 * @module dsh-token-fish/skill
 */

import { appendFileSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SkillProvider } from './provider.js'
import { SkillService } from './service.js'
import { registerSkillTools } from './tools.js'

/** Cap on the diagnostic file, so a restart loop cannot grow it without bound. */
const LOAD_LOG_MAX_BYTES = 64 * 1024

/**
 * Append one load-time line to the plugin data root. The desktop build does not
 * persist the Cordis logger to disk, so a registration failure would otherwise
 * leave no trace after the process exits.
 * @param {string | undefined} root - the plugin data root from the resolved options.
 * @param {string} line - what happened.
 * @returns {void}
 */
function logLoadEvent(root, line) {
  if (typeof root !== 'string' || root.length === 0) return
  const file = join(root, 'skills-load.log')
  try {
    mkdirSync(root, { recursive: true })
    const size = statSync(file, { throwIfNoEntry: false })?.size ?? 0
    if (size > LOAD_LOG_MAX_BYTES) writeFileSync(file, '', 'utf8')
    appendFileSync(file, new Date().toISOString() + ' ' + line + '\n', 'utf8')
  } catch {
    // A diagnostic writer must never change plugin behaviour.
  }
}

/**
 * Install skills for the mounting preset.
 * @param {import('@deepseek-ai/cordis').Context} ctx - the row's context.
 * @param {{logger?: object, notes?: object, root?: string, skills: {directory: string}}} options - resolved plugin options and the notes channel a write records into.
 * @returns {SkillService} the service the prompt section reads.
 */
export function installSkills(ctx, options) {
  const service = new SkillService(ctx, {
    logger: options.logger,
    notes: options.notes,
    root: options.skills.directory,
  })
  const root = options.root
  logLoadEvent(root, 'skills: install requested, directory=' + options.skills.directory)

  ctx.inject(['tools'], child => child.effect(
    () => registerSkillTools(child, service, child.logger),
    'token-fish.skill.tools()',
  ))

  ctx.inject(['skills'], child => child.effect(() => {
    try {
      // One provider for all three layers: it re-lists on demand, so the catalog
      // the model can load follows the directories instead of the process start.
      const disposers = [child.skills.registerProvider((control) => {
        service.watch(control.invalidate)
        return new SkillProvider(service)
      })]
      logLoadEvent(root, 'skills: provider registered, candidates='
        + (service.collectFor(undefined).skills.map(skill => skill.level + ':' + skill.name).join(',') || 'none'))
      return () => {
        service.watch(() => {})
        for (const dispose of disposers) dispose()
      }
    } catch (error) {
      logLoadEvent(root, 'skills: registration failed: ' + (error instanceof Error ? error.stack ?? error.message : String(error)))
      throw error
    }
  }, 'token-fish.skills()'))

  return service
}

export { PROVIDER_NAME, REGISTRY_RANK } from './provider.js'
