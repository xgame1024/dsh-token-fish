/**
 * The end-of-turn reminder: what this turn owes before it is done.
 *
 * The board arrives through the task tools, read at the moment a step needs it,
 * so the one thing still worth deciding when the answer is sent is what the turn
 * should leave behind. The reminder therefore carries a single voice — the
 * review line from {@link LearningService.prototype.reminderFor} — which also
 * names the module each finding belongs to: memory, knowledge, rule, skill, or
 * the task board itself.
 *
 * `agent/turn-stopping` is the last point at which a step can still be added, so
 * steering there makes this a property of the turn rather than of the wording.
 * Four rules keep it quiet:
 *
 * - One reminder per turn. The step it adds ends the turn, so steering again on
 *   that step's own boundary would keep the turn open forever.
 * - The review is included only when this turn produced a failed call or a closed
 *   task ({@link LearningService.prototype.reminderFor}). A turn where both are
 *   absent gets its own single step.
 * - Every path here leaves the turn intact: a refused steer is logged and dropped.
 * - Steering stays with the main agent: a delegated session files its signals
 *   under the session that started it, which reviews them itself.
 *
 * @module dsh-token-fish/reminder
 */

import { randomUUID } from 'node:crypto'

import { isSubagent } from './share/project.js'

/** The reminder's log source, so a reader sees a reminder rather than a human turn. */
const REMINDER_KIND = 'token-fish:turn-reminder'

/** The one-line summary the transcript shows for this reminder. */
const REMINDER_SUMMARY = '收尾提醒'

/**
 * Read one error as a log line.
 * @param {unknown} error - anything thrown.
 * @returns {string} the message.
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Build the message the model reads on the extra step.
 *
 * The factory is used when it resolves, because the host owns the message shape
 * and a hand-built object is only a fallback: both carry the same content, the
 * same reminder source and a fresh message id, so a deployment with a missing
 * dependency still gets a reminder — and a log entry the validator accepts.
 * @param {string} text - the reminder text.
 * @returns {object} the user message to steer.
 */
function reminderMessage(text) {
  return {
    // Identified before the steer: the session log validator requires a message id
    // with text in it, and this fallback is used whenever the host factory (which
    // mints one itself) is still pending. A message with an empty id makes the whole
    // session log fail validation on the next load ("lacks an identified message").
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: REMINDER_KIND, form: 'notice', summary: REMINDER_SUMMARY },
  }
}

/**
 * Compose the reminder from the review line.
 *
 * The review is the only voice: it carries what this turn owes, and it is where
 * each finding is routed to the module that owns it.
 * @param {{learning?: object}} services - the review source.
 * @param {object} agent - the agent whose turn is stopping.
 * @returns {string} the reminder text, or an empty string when the review is empty.
 */
function composeReminder({ learning }, agent) {
  if (typeof learning?.reminderFor !== 'function') return ''
  const review = learning.reminderFor(agent)
  return typeof review === 'string' ? review : ''
}

/**
 * Install the end-of-turn reminder for the mounting preset.
 * @param {import('@deepseek-ai/cordis').Context} ctx - the row's context.
 * @param {{learning?: object, logger?: {warn?: (message: string) => void, info?: (message: string) => void}}} options - the review source, and where a refused steer is reported.
 * @returns {() => void} the listener disposer.
 */
export function installTurnReminder(ctx, { learning, logger } = {}) {
  let createUserMessage
  // The factory is optional: the host owns the message shape, and the fallback in
  // `reminderMessage` keeps the reminder working where the dependency is unresolved.
  void import('@deepseek-ai/dsh-llm')
    .then((module) => {
      if (typeof module?.createUserMessage === 'function') createUserMessage = module.createUserMessage
    })
    .catch((error) => {
      logger?.info?.('token-fish: cannot load the message factory for the turn reminder: ' + messageOf(error))
    })

  // One reminder per turn, keyed by the live agent: the step this adds settles the
  // turn, and steering on that step's own boundary would keep going forever.
  const reminded = new WeakMap()

  return ctx.effect(() => ctx.on('agent/turn-stopping', ({ agent, turn, signal }) => {
    try {
      if (signal?.aborted === true) return
      if (isSubagent(agent?.session)) return
      if (reminded.get(agent) === turn) return
      const text = composeReminder({ learning }, agent)
      if (typeof text !== 'string' || text.length === 0) return
      const input = reminderMessage(text)
      const message = typeof createUserMessage === 'function'
        ? createUserMessage({ content: input.content, source: input.source })
        : input
      // Marked before the steer, so the next boundary reads as reminded even when a
      // driver refuses the write.
      reminded.set(agent, turn)
      agent.steer(message)
    } catch (error) {
      logger?.warn?.('token-fish: cannot steer the turn reminder: ' + messageOf(error))
    }
  }), 'token-fish.reminder()')
}
