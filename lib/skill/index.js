/**
 * The skill module entry: mount the provider that serves every layer and expose
 * the one tool that lists and publishes pool candidates.
 *
 * All three layers are served by `provider.js` rather than registered one by one.
 * The registry only re-lists a provider it has invalidated, which is what lets a
 * skill published mid-session become loadable on the next step; a start-up
 * skill published mid-session become loadable on the next step; a start-up
 * registration lacks that ability, and it also gave the catalog and the loadable
 * set two separate chances to disagree.
 * @module dsh-token-fish/skill
 */

import { SkillProvider } from './provider.js'
import { SkillService } from './service.js'
import { registerSkillTools } from './tools.js'

/**
 * Install skills for the mounting preset.
 * @param {import('@deepseek-ai/cordis').Context} ctx - the row's context.
 * @param {{logger?: object, notes?: object, skills: {directory: string}}} options - resolved plugin options and the notes channel a write records into.
 * @returns {SkillService} the service the prompt section reads.
 */
export function installSkills(ctx, options) {
  const service = new SkillService(ctx, {
    logger: options.logger,
    notes: options.notes,
    root: options.skills.directory,
  })
  ctx.inject(['tools'], child => child.effect(
    () => registerSkillTools(child, service, child.logger),
    'token-fish.skill.tools()',
  ))

  ctx.inject(['skills'], child => child.effect(() => {
    // One provider for all three layers: it re-lists on demand, so the catalog
    // the model can load follows the directories instead of the process start.
    const disposers = [child.skills.registerProvider((control) => {
      service.watch(control.invalidate)
      return new SkillProvider(service)
    })]
    return () => {
      service.watch(() => {})
      for (const dispose of disposers) dispose()
    }
  }, 'token-fish.skills()'))

  return service
}

export { PROVIDER_NAME, REGISTRY_RANK } from './provider.js'
