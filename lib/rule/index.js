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
 * @param {{logger?: object, notes?: object, rules: {directory: string}}} options - resolved plugin options and the notes channel a write records into.
 * @returns {RuleService} the service the prompt section reads.
 */
export function installRules(ctx, options) {
  const service = new RuleService(ctx, {
    logger: options.logger,
    notes: options.notes,
    root: options.rules.directory,
  })
  ctx.inject(['tools'], child => child.effect(
    () => registerRuleTools(child, service, child.logger),
    'token-fish.rules.tools()',
  ))
  return service
}
