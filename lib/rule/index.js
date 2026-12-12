/**
 * The rule module entry: create the service and register its tools once the
 * tools registry is available.
 *
 * @module dsh-token-fish/rule
 */

import { RuleService } from './service.js'
import { registerRuleTools } from './tools.js'

/**
 * Install long-term rules for the mounting preset.
 * @param {import('@deepseek-ai/cordis').Context} ctx - the row's context.
 * @param {{logger?: object, notes?: object, language: string, rules: {directory: string}, promptsRoot?: string}} options - resolved plugin options, including where prompt templates live and the notes channel a write records into.
 * @returns {RuleService} the service the prompt section reads.
 */
export function installRules(ctx, options) {
  const service = new RuleService(ctx, {
    logger: options.logger,
    notes: options.notes,
    root: options.rules.directory,
    // Prompt templates live in the plugin data root, not next to the rules: the rule
    // index reads its entry format and lead-in from the template the section renders.
    templateRoot: options.promptsRoot,
    language: options.language,
  })
  ctx.inject(['tools'], child => child.effect(
    () => registerRuleTools(child, service, child.logger),
    'token-fish.rules.tools()',
  ))
  return service
}
