/**
 * Where learning attaches to a running agent.
 *
 * Four triggers, all of them observations rather than interventions:
 *
 * - `tools/result` — a failed call, and a closed task. The event is a plain
 *   notification whose listener failures are contained, so noticing leaves a tool
 *   call untouched.
 * - `agent/inbox/inserted` — a user turn, kept only as the tokens a stored
 *   lesson is matched against.
 * - `agent/status` — going idle, which is when the signals are written down
 *   so a review still owed survives the turn.
 * - `agent/disposed` — the last chance to write them.
 *
 * A delivery stays untouched here: every listener sits off the waterfall and passes
 * the value through rather than deciding, and the service catches a throw inside.
 *
 * @module dsh-token-fish/learning/lifecycle
 */

/**
 * Install the learning triggers for the mounting preset.
 * @param {import('@deepseek-ai/cordis').Context} ctx - the row's context.
 * @param {import('./service.js').LearningService} service - the learning service.
 * @returns {() => void} the disposer for every listener.
 */
export function installLearningLifecycle(ctx, service) {
  const disposers = [
    ctx.effect(
      () => ctx.on('tools/result', (exec, result) => service.observe(exec, result)),
      'token-fish.learning.observe()',
    ),
    ctx.effect(
      () => ctx.on('agent/inbox/inserted', ({ agent, message }) => service.noteUserMessage(agent, message)),
      'token-fish.learning.focus()',
    ),
    ctx.effect(
      () => ctx.on('agent/status', ({ agent, status }) => {
        if (status === 'idle') service.settle(agent)
      }),
      'token-fish.learning.settle()',
    ),
    ctx.effect(
      () => ctx.on('agent/disposed', ({ agent }) => service.dispose(agent)),
      'token-fish.learning.dispose()',
    ),
  ]
  return () => {
    for (const dispose of disposers) dispose()
  }
}
