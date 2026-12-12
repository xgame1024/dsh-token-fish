/**
 * The learning module entry: create the service, attach the triggers, and
 * register its tools once the tools registry is available.
 *
 * Learning keeps its own working ledger — cards and their reuse history — as its
 * whole scope. A candidate it decides to keep is written into the pool of the
 * module that will own it, so the prompt index, the review and the publish step
 * stay where they already are.
 *
 * @module dsh-token-fish/learning
 */

import { installLearningLifecycle } from './lifecycle.js'
import { LearningService } from './service.js'
import { registerLearningTools } from './tools.js'

/**
 * Install learning for the mounting preset.
 * @param {import('@deepseek-ai/cordis').Context} ctx - the row's context.
 * @param {object} options - the resolved plugin options, the four services a candidate is written through, and the task board recall reads.
 * @returns {LearningService} the service the prompt block and the triggers read and write through.
 */
export function installLearning(ctx, options) {
  const service = new LearningService(ctx, {
    logger: options.logger,
    notes: options.notes,
    knowledge: options.knowledge,
    memory: options.memory,
    rules: options.rules,
    skills: options.skills,
    tasks: options.tasks,
    directory: options.learning.directory,
  })
  ctx.inject(['tools'], child => child.effect(
    () => registerLearningTools(child, service, child.logger),
    'token-fish.learning.tools()',
  ))
  ctx.effect(() => installLearningLifecycle(ctx, service), 'token-fish.learning.lifecycle()')
  return service
}
