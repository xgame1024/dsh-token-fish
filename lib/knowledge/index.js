/**
 * The knowledge module entry: create the service and register its tools once the
 * tools registry is available.
 *
 * Knowledge contributes a title index to the system prompt: the library is meant to
 * be asked rather than carried, but the titles are what tell a step there is
 * something worth asking about
 * in every request.
 *
 * @module dsh-token-fish/knowledge
 */

import { KnowledgeService } from './service.js'
import { registerKnowledgeTools } from './tools.js'

/**
 * Install the knowledge library for the mounting preset.
 * @param {import('@deepseek-ai/cordis').Context} ctx - the row's context.
 * @param {{logger?: object, notes?: object, knowledge: {directory: string}}} options - resolved plugin options and the notes channel a write records into.
 * @returns {KnowledgeService} the service the tools and the prompt section read.
 */
export function installKnowledge(ctx, options) {
  const service = new KnowledgeService(ctx, {
    logger: options.logger,
    notes: options.notes,
    root: options.knowledge.directory,
  })
  ctx.inject(['tools'], child => child.effect(
    () => registerKnowledgeTools(child, service, child.logger),
    'token-fish.knowledge.tools()',
  ))
  return service
}
