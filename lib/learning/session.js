/**
 * What one running session has done that might be worth learning from, held in
 * memory only.
 *
 * Signals where material stays out: a tool name, an error code, a task id, a count.
 * The text of a message stays in the session log — that log already holds it, the
 * can read its own conversation, and a second copy would be both a duplicate and
 * a privacy surface. The ledger therefore points at what to review; the review
 * itself reads the real thing.
 *
 * The message itself is used for one thing, in memory and for one purpose:
 * tokenizing the current request so stored lessons can be matched against it.
 *
 * Every method here is total: a throw stays clear of the agent loop.
 *
 * @module dsh-token-fish/learning/session
 */

/**
 * The signal ledger of one process's sessions.
 */
export class SessionLedger {
  /** Session key to its record. */
  #sessions = new Map()

  /**
   * Read (or create) one session's record.
   * @param {string} key - the session key.
   * @returns {{failures: object[], taskIds: string[], userTurns: number, followUps: number, tokens: string[], phrase: string, updatedAt: string}} the record.
   */
  #record(key) {
    let record = this.#sessions.get(key)
    if (record === undefined) {
      record = { failures: [], taskIds: [], userTurns: 0, followUps: 0, tokens: [], phrase: '', updatedAt: new Date().toISOString() }
      this.#sessions.set(key, record)
    }
    return record
  }

  /**
   * Record one failed tool call.
   * @param {string} key - the session key.
   * @param {{tool: string, code?: string, message?: string}} failure - what failed and why.
   * @returns {void}
   */
  noteFailure(key, failure) {
    if (typeof key !== 'string' || key.length === 0) return
    const record = this.#record(key)
    record.failures.push({
      tool: typeof failure.tool === 'string' ? failure.tool : 'unknown',
      code: typeof failure.code === 'string' ? failure.code : '',
      message: typeof failure.message === 'string' ? failure.message : '',
      at: new Date().toISOString(),
    })
    record.updatedAt = new Date().toISOString()
  }

  /**
   * Record one closed task, so its review stays on the list.
   * @param {string} key - the session key.
   * @param {string} taskId - the task that was closed.
   * @returns {void}
   */
  noteTaskClose(key, taskId) {
    if (typeof key !== 'string' || key.length === 0) return
    if (typeof taskId !== 'string' || taskId.length === 0) return
    const record = this.#record(key)
    if (!record.taskIds.includes(taskId)) record.taskIds.push(taskId)
    record.updatedAt = new Date().toISOString()
  }

  /**
   * Record one user turn, and the tokens its text yields.
   * @param {string} key - the session key.
   * @param {{tokens: string[], phrase: string}} focus - what the request is about.
   * @returns {void}
   */
  noteUserMessage(key, focus) {
    if (typeof key !== 'string' || key.length === 0) return
    const record = this.#record(key)
    record.userTurns += 1
    // A message that arrives after something already failed is the one worth a
    // second look: it is usually the correction.
    if (record.failures.length > 0) record.followUps += 1
    record.tokens = Array.isArray(focus?.tokens) ? focus.tokens : []
    record.phrase = typeof focus?.phrase === 'string' ? focus.phrase : ''
    record.updatedAt = new Date().toISOString()
  }

  /**
   * Read what one session is about right now.
   * @param {string} key - the session key.
   * @returns {{tokens: string[], phrase: string}} the focus; empty until text arrives.
   */
  focusOf(key) {
    const record = this.#sessions.get(key)
    return record === undefined ? { tokens: [], phrase: '' } : { tokens: record.tokens, phrase: record.phrase }
  }

  /**
   * Read one session's unreviewed signals.
   * @param {string} key - the session key.
   * @returns {{failures: object[], taskIds: string[], userTurns: number, followUps: number, updatedAt: string}} the signals; empty arrays before the first signal.
   */
  snapshot(key) {
    const record = this.#sessions.get(key)
    if (record === undefined) return { failures: [], taskIds: [], userTurns: 0, followUps: 0, updatedAt: new Date().toISOString() }
    return {
      failures: record.failures.map(failure => ({ ...failure })),
      taskIds: [...record.taskIds],
      userTurns: record.userTurns,
      followUps: record.followUps,
      updatedAt: record.updatedAt,
    }
  }

  /**
   * Drop one session's signals, after they have been reviewed.
   * @param {string} key - the session key.
   * @returns {void}
   */
  clear(key) {
    const record = this.#sessions.get(key)
    if (record === undefined) return
    record.failures = []
    record.taskIds = []
    record.updatedAt = new Date().toISOString()
  }

  /**
   * Forget one session entirely.
   * @param {string} key - the session key.
   * @returns {void}
   */
  forget(key) {
    this.#sessions.delete(key)
  }

  /**
   * Whether one session has anything worth reviewing.
   *
   * A closed task, and only a closed task. Failures stay in the ledger as context,
   * but a turn that only failed leaves the reusable side empty, and prompting a
   * review for it would ask the model to write down a guess.
   * @param {string} key - the session key.
   * @returns {boolean} whether a closed task is waiting.
   */
  hasWork(key) {
    const record = this.#sessions.get(key)
    if (record === undefined) return false
    return record.taskIds.length > 0
  }
}

/**
 * Split one message's content blocks into the text a request can be matched by.
 * @param {{content?: readonly object[]} | undefined} message - the user message.
 * @returns {string} the text, joined; empty until the message carries text.
 */
export function textOf(message) {
  const blocks = message?.content
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const block of blocks) {
    if (block !== null && typeof block === 'object' && /** @type {{type?: string}} */ (block).type === 'text') {
      const text = /** @type {{text?: unknown}} */ (block).text
      if (typeof text === 'string') parts.push(text)
    }
  }
  return parts.join('\n')
}
