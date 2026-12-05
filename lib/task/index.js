/**
 * The task module entry: create the service and register its tools once the tools
 * registry is available.
 *
 * @module dsh-token-fish/task
 */

import { TaskService } from './service.js'
import { registerTaskTools } from './tools.js'

/**
 * Install task management for the mounting preset.
 * @param {import('@deepseek-ai/cordis').Context} ctx - the row's context.
 * @param {{logger?: object, notes?: object, tasks: {directory: string}}} options - resolved plugin options and the notes channel a write records into.
 * @returns {TaskService} the service the prompt section reads.
 */
export function installTasks(ctx, options) {
  const service = new TaskService(ctx, {
    logger: options.logger,
    notes: options.notes,
    directory: options.tasks.directory,
  })
  ctx.inject(['tools'], child => child.effect(
    () => registerTaskTools(child, service, child.logger),
    'token-fish.tasks.tools()',
  ))
  return service
}
