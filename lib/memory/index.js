/**
 * The memory module entry: create the service and register its tools once the
 * tools registry is available.
 *
 * In contrast to the rule, skill and task modules, memory contributes a fixed
 * footprint to the system prompt: a record is looked up when a step needs it, so
 * the section keeps the same size however much has been remembered.
 *
 * @module dsh-token-fish/memory
 */

import { MemoryService } from './service.js'
import { registerMemoryTools } from './tools.js'

/**
 * Install long-term memory for the mounting preset.
 * @param {import('@deepseek-ai/cordis').Context} ctx - the row's context.
 * @param {{logger?: object, notes?: object, memory: {directory: string}}} options - resolved plugin options and the notes channel a write records into.
 * @returns {MemoryService} the service the tools read and write through.
 */
export function installMemory(ctx, options) {
  const service = new MemoryService(ctx, {
    logger: options.logger,
    notes: options.notes,
    root: options.memory.directory,
  })
  ctx.inject(['tools'], child => child.effect(
    () => registerMemoryTools(child, service, child.logger),
    'token-fish.memory.tools()',
  ))
  return service
}
