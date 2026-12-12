/**
 * Learning for one agent composition: what a session runs into, and the cards a
 * review turns it into.
 *
 * 1. **Notice.** Tool failures, closed tasks and user turns are recorded as
 *    signals while the task runs, so "任务完成后自动做一次学习检查" runs on its own
 *    signals, model memory aside. Each signal is a reference into the ledger, and
 *    every write happens off the delivery path. A delegated session files what it
 *    ran into under the session that started it, so the main agent reviews it.
 * 2. **Judge.** 'check' turns a review into a card: the method, the conditions it
 *    holds under, the owner that will keep it, and the use that proved it. A method
 *    whose use on a real task is still pending stays a signal.
 * 3. **Hand over.** A card names the module that should own it, and 'submit'
 *    writes it into that module's pool. Learning decides the method and the owner;
 *    the owning module keeps its own format, review and publish steps.
 *
 * A card that stops holding is deleted outright: 'use' with discard removes it.
 *
 * @module dsh-token-fish/learning/service
 */

import { Service } from '@deepseek-ai/cordis'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { isSubagent, projectIdOf } from '../share/project.js'
import { normalizeText, tokenize } from '../share/search.js'
import { renderLearningBlock, renderLearningReminder } from './board.js'
import { LearningError, addUse, createCard, patchCard, useTally, viewOf } from './model.js'
import { reusableFor, searchCases } from './recall.js'
import { checkCandidate } from './router.js'
import { SessionLedger, textOf } from './session.js'
import {
  listCases,
  listPending,
  newCaseId,
  pendingKeyOf,
  pendingPath,
  readCase,
  readPending,
  removeCase,
  removePending,
  scanCases,
  writeCase,
  writePending,
} from './store.js'

/** Name the service is registered under; also the `isolate` realm key in the preset patch. */
export const SERVICE_NAME = 'fishLearning'

/** Tokens one request contributes to matching. */
const FOCUS_TOKENS = 24

/** Render one failure as a single line. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Read the session a call runs in.
 * @param {object} [exec] - execution context.
 * @returns {object | undefined} the caller's session.
 */
function sessionOf(exec) {
  return exec?.agent?.session
}

/**
 * Read the key one session is tracked under.
 * @param {object} [session] - the session.
 * @returns {string} the key, or an empty string when the session is absent.
 */
function keyOf(session) {
  const id = session?.id
  return id === undefined || id === null ? '' : String(id)
}

/** Refuse a write from a delegated session: a card belongs to the agent that confirmed it. */
function assertWritable(session) {
  if (isSubagent(session)) {
    throw new LearningError('LEARNING_READ_ONLY', 'subagents cannot write a learning card; report the finding and let the main assistant decide whether it is worth keeping')
  }
}

/**
 * Read the titles out of one module's search answer, whichever module it came
 * from, because knowledge and memory answer with different shapes.
 * @param {object} result - a search result.
 * @returns {string[]} up to three titles.
 */
function titlesOf(result) {
  const list = Array.isArray(result?.hits)
    ? result.hits
    : Array.isArray(result?.memories)
      ? result.memories
      : []
  const titles = []
  for (const entry of list) {
    const title = typeof entry === 'string' ? entry : entry?.doc?.title ?? entry?.title
    if (typeof title === 'string' && title.length > 0 && !titles.includes(title)) titles.push(title)
  }
  return titles
}

/** Merge one stored pending file with the signals still in memory. */
function mergePending(stored, live) {
  if (stored === null || stored === undefined) return live === null || live === undefined ? null : live
  if (live === null || live === undefined) return stored
  const failures = Array.isArray(stored.failures) ? [...stored.failures] : []
  for (const failure of Array.isArray(live.failures) ? live.failures : []) {
    if (!failures.some(held => held.at === failure.at && held.tool === failure.tool)) failures.push(failure)
  }
  const taskIds = [...new Set([
    ...(Array.isArray(stored.taskIds) ? stored.taskIds : []),
    ...(Array.isArray(live.taskIds) ? live.taskIds : []),
  ])]
  return { ...stored, failures, taskIds, userTurns: Math.max(stored.userTurns ?? 0, live.userTurns ?? 0) }
}

/** Learning for one agent composition. */
export class LearningService extends Service {
  #knowledge
  #memory
  #rules
  #skills
  #tasks
  #directory
  /** What each write meant, for the snapshot that follows it. */
  #notes
  #logger
  /** The signals each running session has produced, in memory only. */
  #ledger = new SessionLedger()
  /** Agent scope key to session id, learned from `agent/created`. */
  #scopes = new WeakMap()
  /** Session id to the project its working directory names, learned once. */
  #projects = new Map()
  /** Session id to the id of the session that created it, learned from the header. */
  #parents = new Map()
  /** The last parsed ledger, reused while the directory fingerprint is unchanged. */
  #loaded
  /** Last block handed to each scope, returned when the ledger is momentarily unreadable. */
  #texts = new WeakMap()
  /** Signature of the problems last reported, so one broken file warns once. */
  #problemSignature = ''

  /**
   * @param {import('@deepseek-ai/cordis').Context} ctx - the row's context.
   * @param {object} [options] - the four services a candidate is written through, the task board, this module's directory, its prompt budget, its notes channel and its logger.
   */
  constructor(ctx, options = {}) {
    super(ctx, SERVICE_NAME)
    this.#knowledge = options.knowledge
    this.#memory = options.memory
    this.#rules = options.rules
    this.#skills = options.skills
    this.#tasks = options.tasks
    this.#directory = options.directory ?? ''
    this.#notes = options.notes
    this.#logger = options.logger
  }

  /**
   * Tell the snapshot what this write meant.
   * @param {string} text - one short line, such as `新增经验「部署顺序」`.
   * @param {string | string[]} paths - the absolute paths the write touched.
   * @returns {void}
   */
  #note(text, paths) {
    this.#notes?.record(text, paths)
  }

  // ---- session bookkeeping -------------------------------------------------

  /**
   * Learn which session one agent scope belongs to, so the prompt block and the
   * signals can be resolved per assembly.
   * @param {object} agent - the live agent.
   * @returns {void}
   */
  remember(agent) {
    const session = agent?.session
    if (session === undefined || session === null) return
    this.register(session)
    const scope = agent?.ctx === undefined ? undefined : scopeOf(agent.ctx)
    if (scope !== undefined) this.#scopes.set(scope, keyOf(session))
  }

  /**
   * Remember one session's project and, when the header names one, its creator.
   * @param {object} session - the agent's session.
   * @returns {void}
   */
  register(session) {
    const key = keyOf(session)
    if (key.length === 0) return
    if (!this.#projects.has(key)) this.#projects.set(key, projectIdOf(session))
    const parent = session?.header?.parentSession
    if (typeof parent === 'string' && parent.length > 0) this.#parents.set(key, parent)
  }

  /**
   * The session whose ledger one session's signals belong to.
   *
   * A delegated session shares its starter's ledger: what it ran into is the
   * main agent's to review, so its signals are filed under the session that
   * started it, following the chain the headers record.
   * @param {object} [session] - the calling session.
   * @returns {string} the ledger key, or an empty string for an absent session.
   */
  #ledgerKey(session) {
    const key = keyOf(session)
    if (key.length === 0) return ''
    let current = key
    for (let depth = 0; depth < 8; depth += 1) {
      const parent = this.#parents.get(current)
      if (parent === undefined || parent.length === 0) return current
      current = parent
    }
    return current
  }

  /**
   * Record the outcome of one tool call. Called from the `tools/result` listener,
   * so it always returns normally and stays off the delivery path.
   * @param {object} exec - the tool execution.
   * @param {object} result - its final outcome.
   * @returns {void}
   */
  observe(exec, result) {
    try {
      const key = this.#ledgerKey(sessionOf(exec))
      if (key.length === 0) return
      const name = typeof exec?.name === 'string' ? exec.name : ''
      if (result?.isError === true) {
        this.#ledger.noteFailure(key, {
          tool: name,
          code: result?.error?.info?.code ?? '',
          message: result?.error?.message ?? '',
        })
        return
      }
      if (name === 'task_close' && exec?.arguments?.action === 'done') {
        const taskId = exec.arguments.id
        if (typeof taskId === 'string' && taskId.length > 0) this.#ledger.noteTaskClose(key, taskId)
      }
    } catch (error) {
      this.#logger?.info?.('token-fish: cannot record a tool outcome for learning: ' + messageOf(error))
    }
  }

  /**
   * Record one user turn: that it happened, and what it was about.
   *
   * The text itself stays where it already is. Only the tokens are held, in
   * memory, so a stored card can be matched against the request in hand.
   * @param {object} agent - the live agent.
   * @param {object} message - the user message.
   * @returns {void}
   */
  noteUserMessage(agent, message) {
    try {
      const key = this.#ledgerKey(agent?.session)
      if (key.length === 0) return
      if (message?.source?.kind !== 'user') return
      const text = textOf(message)
      this.#ledger.noteUserMessage(key, {
        tokens: tokenize(text).slice(0, FOCUS_TOKENS),
        phrase: normalizeText(text),
      })
    } catch (error) {
      this.#logger?.info?.('token-fish: cannot read a user turn for learning: ' + messageOf(error))
    }
  }

  /**
   * Persist one session's unreviewed signals when it goes idle, so the next
   * interaction — or the next start — still knows a review is owed.
   * @param {object} agent - the live agent.
   * @returns {void}
   */
  settle(agent) {
    try {
      const key = this.#ledgerKey(agent?.session)
      if (key.length === 0 || this.#directory.length === 0) return
      if (!this.#ledger.hasWork(key)) return
      const snapshot = this.#ledger.snapshot(key)
      // A failure on its own stays out of pending material: it is a lead the reviewer
      // reads at the end of that same turn, and the record stays in memory. Saving
      // it would leave a file that every later step skips.
      if (snapshot.taskIds.length === 0) return
      const pending = {
        key: pendingKeyOf(key),
        sessionId: key,
        failures: snapshot.failures,
        taskIds: snapshot.taskIds,
        userTurns: snapshot.userTurns,
        followUps: snapshot.followUps,
        updatedAt: new Date().toISOString(),
      }
      const projectId = this.#projects.get(key)
      if (projectId !== undefined) pending.projectId = projectId
      if (writePending(this.#directory, pending)) this.#note('暂存待复盘信号', pendingPath(this.#directory, pending.key))
    } catch (error) {
      this.#logger?.info?.('token-fish: cannot persist learning signals: ' + messageOf(error))
    }
  }

  /**
   * Drop one session's in-memory signals, after it is gone.
   * @param {object} agent - the agent that is leaving.
   * @returns {void}
   */
  dispose(agent) {
    try {
      this.settle(agent)
      const key = keyOf(agent?.session)
      if (key.length > 0) this.#ledger.forget(key)
    } catch (error) {
      this.#logger?.info?.('token-fish: cannot settle a disposed session: ' + messageOf(error))
    }
  }

  // ---- retrieval -----------------------------------------------------------

  /**
   * Search the ledger, and the task records it points into.
   *
   * A later task asks this before it starts: is there a method for this, and did
   * it hold. Tasks come along because a card names the tasks it was used in.
   * @param {object} input - the query and filters.
   * @param {object} [exec] - the tool run context, read for the caller's session.
   * @returns {{cases: object[], tasks: object[], total: number, query: string, skipped: number}} the hits, the related task records, and how many cases matched.
   */
  recall(input = {}, exec) {
    const projectId = this.#projectOf(sessionOf(exec))
    const loaded = this.#load()
    const across = input?.acrossProjects === true
    const scoped = loaded.cases.filter(record => across
      || record.projectId === undefined
      || projectId === undefined
      || record.projectId === projectId)
    const outcome = searchCases(scoped, input ?? {})
    const cases = outcome.hits.map(hit => {
      const view = viewOf(hit.case)
      view.score = hit.score
      if (hit.excerpt !== undefined) view.excerpt = hit.excerpt
      return view
    })
    return {
      cases,
      tasks: this.#relatedTasks(outcome.query, exec),
      total: outcome.total,
      query: outcome.query,
      skipped: loaded.problems.length,
    }
  }

  /**
   * Project one task onto the shape a learning tool declares.
   * @param {object} view - the task view.
   * @returns {object} the projection.
   */
  #taskView(view) {
    const projected = {
      id: view.id,
      title: view.title,
      acceptance: [...view.acceptance],
      priority: view.priority,
      done: view.done === true,
      createdAt: view.createdAt,
    }
    if (typeof view.doneAt === 'string') projected.doneAt = view.doneAt
    if (typeof view.projectId === 'string') projected.projectId = view.projectId
    if (typeof view.result === 'object' && view.result !== null) {
      projected.result = { summary: view.result.summary, proof: [...view.result.proof] }
    }
    if (typeof view.statement === 'object' && view.statement !== null) {
      projected.statement = { current: view.statement.current, at: view.statement.at }
      if (typeof view.statement.next === 'string') projected.statement.next = view.statement.next
    }
    return projected
  }

  /**
   * Read the task records that match one query, including what they resulted in.
   * @param {string} query - the query; empty matches the newest few.
   * @param {object} [exec] - the tool run context.
   * @returns {object[]} the matching task views.
   */
  #relatedTasks(query, exec) {
    if (this.#tasks === undefined || typeof this.#tasks.list !== 'function') return []
    try {
      const projectId = this.#projectOf(sessionOf(exec))
      const listed = this.#tasks.list({ limit: 200 }, exec)
      const views = (Array.isArray(listed?.views) ? listed.views : [])
        .filter(view => view.projectId === undefined || projectId === undefined || view.projectId === projectId)
      const tokens = tokenize(query)
      const phrase = normalizeText(query)
      const scored = []
      for (const view of views) {
        const text = [
          view.title,
          view.acceptance.join(' '),
          view.result === undefined ? '' : view.result.summary,
          view.result === undefined ? '' : view.result.proof.join(' '),
        ].join(' ')
        const folded = normalizeText(text)
        let score = 0
        if (phrase.length > 0 && folded.includes(phrase)) score += 6
        for (const token of tokens) {
          if (folded.includes(token)) score += 1
        }
        if (tokens.length === 0) score = 1
        if (score <= 0) continue
        scored.push({ view, score })
      }
      scored.sort((left, right) => right.score - left.score)
      return scored.map(entry => this.#taskView(entry.view))
    } catch (error) {
      this.#logger?.info?.('token-fish: cannot read task records for a recall: ' + messageOf(error))
      return []
    }
  }

  // ---- judgement -----------------------------------------------------------

  /**
   * Record one reviewed method as a card.
   *
   * 'verdict: none' is a first-class answer: a check that says "I looked, and every
   * method I have used keeps its shape" is what keeps the check a real step. A
   * 'learning' answer must name a use that helped — a method awaiting its first
   * application is an opinion, and an opinion stays in the pending file.
   * @param {object} input - the check.
   * @param {object} [exec] - the tool run context.
   * @returns {object} the card as stored, and the look-alikes its owner already keeps.
   * @throws {LearningError} when a supplied field is unusable, or the method is unused.
   */
  check(input = {}, exec) {
    const session = sessionOf(exec)
    assertWritable(session)
    this.#assertDirectory()
    const key = this.#ledgerKey(session)
    const now = new Date().toISOString()
    const verdict = typeof input?.verdict === 'string' ? input.verdict : 'learning'
    if (verdict === 'none') {
      const observation = typeof input?.observation === 'string' ? input.observation.trim() : ''
      if (observation.length === 0) {
        throw new LearningError('LEARNING_INVALID', 'verdict="none" needs "observation": one line on what you checked')
      }
      this.#ledger.clear(key)
      const dropped = pendingKeyOf(key)
      removePending(this.#directory, dropped)
      if (dropped.length > 0) this.#note('复核无收获', pendingPath(this.#directory, dropped))
      return { verdict: 'none', saved: false, observation, cleared: true }
    }
    if (verdict !== 'learning') throw new LearningError('LEARNING_INVALID', 'verdict must be "learning" or "none"')
    const taskId = typeof input?.taskId === 'string' && input.taskId.length > 0 ? input.taskId : undefined
    const context = {
      now,
      projectId: this.#projectOf(session),
      sessionId: key.length === 0 ? undefined : key,
      taskId,
    }
    let record
    if (typeof input?.caseId === 'string' && input.caseId.length > 0) {
      const stored = readCase(this.#directory, input.caseId)
      if (stored === null) throw new LearningError('LEARNING_NOT_FOUND', 'no learning record holds the id ' + JSON.stringify(input.caseId))
      record = patchCard(stored, input, { now, taskId, sessionId: context.sessionId })
    } else {
      record = createCard(input, { ...context, id: newCaseId() })
    }
    const written = writeCase(this.#directory, record)
    this.#loaded = undefined
    this.#note('记录经验「' + record.title + '」', written)
    this.#ledger.clear(key)
    removePending(this.#directory, pendingKeyOf(key))
    return {
      verdict: 'learning',
      saved: true,
      case: viewOf(record),
      handoff: this.#handoffLookAlike(record, exec),
    }
  }

  /**
   * Record one reuse of a stored card, or delete the card once it stops holding.
   *
   * This is the half of learning that keeps it honest: a method earns its value by
   * being applied, and one that keeps failing to apply is wrong, which means
   * deletion is the remedy, ahead of a stale mark.
   * @param {object} input - the reuse, or the discard flag.
   * @param {object} [exec] - the tool run context.
   * @returns {object} the card as it now stands, its tally, and what the outcome suggests.
   * @throws {LearningError} when the card is unknown or the outcome is unusable.
   */
  use(input = {}, exec) {
    const session = sessionOf(exec)
    assertWritable(session)
    this.#assertDirectory()
    const id = typeof input?.caseId === 'string' ? input.caseId.trim() : ''
    if (id.length === 0) throw new LearningError('LEARNING_INVALID', 'learning_use needs "caseId": which stored card did you use')
    const stored = readCase(this.#directory, id)
    if (stored === null) throw new LearningError('LEARNING_NOT_FOUND', 'no learning record holds the id ' + JSON.stringify(id))
    const now = new Date().toISOString()
    const lastTask = this.#ledger.snapshot(this.#ledgerKey(session)).taskIds.slice(-1)[0]
    const taskId = typeof input?.taskId === 'string' && input.taskId.length > 0 ? input.taskId : lastTask
    if (input?.discard === true) {
      const view = viewOf(stored)
      const tally = useTally(stored)
      removeCase(this.#directory, id)
      this.#loaded = undefined
      this.#note('删除经验「' + stored.title + '」', '')
      return { case: view, tally: { helped: tally.helped, noEffect: tally.noEffect, total: tally.total }, advice: [], removed: true }
    }
    const patched = addUse(stored, { ...input, taskId }, now)
    const written = writeCase(this.#directory, patched)
    this.#loaded = undefined
    this.#note('复用「' + patched.title + '」', written)
    const tally = useTally(patched)
    const advice = []
    if (tally.misfit > 0) advice.push('遇到不适用的情况：把适用边界写进 conditions，或者用 discard: true 直接删掉这条')
    if (tally.noEffect >= 2) advice.push('已经两次没起作用：修正 conditions，或者用 discard: true 删掉这条')
    if (tally.helped > 0 && tally.total > tally.helped) advice.push('有效 ' + tally.helped + ' 次、无效 ' + (tally.total - tally.helped) + ' 次：条件写细一点')
    return {
      case: viewOf(patched),
      tally: { helped: tally.helped, noEffect: tally.noEffect, total: tally.total },
      advice,
      removed: false,
    }
  }

  // ---- hand-off ------------------------------------------------------------

  /**
   * Submit one reviewed method.
   *
   * Each candidate is written into its target's pool through that module's own
   * candidate call, so validation, naming and file layout stay with the module
   * that owns them. Publishing stays with those modules.
   * @param {object} input - the candidates.
   * @param {object} [exec] - the tool run context, read for the caller's session.
   * @returns {object} what was written.
   * @throws {LearningError} on a malformed call, or a candidate field a write rejects.
   */
  submit(input = {}, exec) {
    const session = sessionOf(exec)
    assertWritable(session)
    const candidates = this.#candidatesOf(input.candidates)
    const saved = candidates.map(candidate => ({ target: candidate.target, ...this.#write(candidate, exec, session) }))
    return { saved }
  }

  // ---- prompt projection ---------------------------------------------------

  /**
   * Render this session's learning block in full, cards and all.
   *
   * Kept out of the prompt today: that block rebuilt itself on every model
   * step, so one failure count re-sent every stored card on the next step. The
   * live path is {@link reminderFor}, which speaks once at the end of a turn and
   * only when that turn left something to review. This renderer is kept because
   * it is the complete view of the same signals, and it is what a future
   * on-demand surface would read.
   *
   * Returns a string on every call: the block is advice, and a model step survives it.
   * @param {object} [scope] - the assembling scope key.
   * @returns {string} the block, or this scope's last rendered block.
   */
  promptFor(scope) {
    if (this.#directory.length === 0) return ''
    try {
      const sessionKey = scope === undefined ? '' : this.#scopes.get(scope) ?? ''
      const pendingKey = pendingKeyOf(sessionKey)
      const stored = pendingKey.length === 0 ? null : readPending(this.#directory, pendingKey)
      const pending = mergePending(stored, this.#livePending(sessionKey))
      const others = sessionKey.length === 0
        ? 0
        : listPending(this.#directory).items.filter(entry => entry.key !== pendingKey).length
      const focus = this.#ledger.focusOf(sessionKey)
      const loaded = this.#load()
      const matches = reusableFor(loaded.cases, focus.tokens, focus.phrase, { excludeSessions: [sessionKey] })
      const text = renderLearningBlock({ pending, others, matches })
      if (scope !== undefined) this.#texts.set(scope, text)
      return text
    } catch (error) {
      this.#logger?.warn?.('token-fish: cannot render the learning block: ' + messageOf(error))
      return scope === undefined ? '' : this.#texts.get(scope) ?? ''
    }
  }

  /**
   * Compose the review reminder for the end of one turn.
   *
   * Deliberately narrow: only the signals *this* turn produced count, and only the
   * ones that mean something was delivered — a closed task. Failures are context;
   * the material is a delivered result: a review earns a step when it hands on
   * something that already worked.
   * @param {object} agent - the agent whose turn is stopping.
    * @returns {string} the reminder, or an empty string when the review list is empty.
   */
  reminderFor(agent) {
    try {
      if (this.#directory.length === 0) return ''
      const session = agent?.session
      if (session === undefined || session === null) return ''
      if (isSubagent(session)) return ''
      const key = this.#ledgerKey(session)
      if (key.length === 0 || !this.#ledger.hasWork(key)) return ''
      return renderLearningReminder(this.#ledger.snapshot(key))
    } catch (error) {
      this.#logger?.info?.('token-fish: cannot compose the learning reminder: ' + messageOf(error))
      return ''
    }
  }

  /**
   * Turn this session's in-memory signals into the shape a pending file has.
   * @param {string} sessionKey - the session key.
   * @returns {object | null} the signals, or null when the set is empty.
   */
  #livePending(sessionKey) {
    if (sessionKey.length === 0 || !this.#ledger.hasWork(sessionKey)) return null
    const snapshot = this.#ledger.snapshot(sessionKey)
    if (snapshot.taskIds.length === 0) return null
    const pending = {
      key: pendingKeyOf(sessionKey),
      sessionId: sessionKey,
      failures: snapshot.failures,
      taskIds: snapshot.taskIds,
      userTurns: snapshot.userTurns,
      followUps: snapshot.followUps,
      updatedAt: snapshot.updatedAt,
    }
    const projectId = this.#projects.get(sessionKey)
    if (projectId !== undefined) pending.projectId = projectId
    return pending
  }

  // ---- internals -----------------------------------------------------------

  /** Refuse a write while the directory is unconfigured; skip the process's own. */
  #assertDirectory() {
    if (this.#directory.length === 0) {
      throw new LearningError('LEARNING_IO', 'learning has no directory configured; set learning.directory or leave it empty to use <data root>/learning')
    }
  }

  /**
   * Read the project one session works in.
   * @param {object} [session] - the session.
   * @returns {string | undefined} the project id.
   */
  #projectOf(session) {
    const key = keyOf(session)
    if (key.length === 0) return undefined
    if (!this.#projects.has(key)) this.register(session)
    return this.#projects.get(key)
  }

  /**
   * Find the entries the owning module already keeps on this subject, so a
   * hand-off keeps one record per thing.
   * @param {object} record - the card.
   * @param {object} [exec] - the tool run context.
   * @returns {string[]} the titles of look-alike entries, at most three.
   */
  #handoffLookAlike(record, exec) {
    const query = [record.title, ...record.conditions].join(' ')
    try {
      if (record.target === 'knowledge' && typeof this.#knowledge?.search === 'function') {
        return titlesOf(this.#knowledge.search({ query, limit: 3 }, exec))
      }
      if (record.target === 'memory' && typeof this.#memory?.search === 'function') {
        return titlesOf(this.#memory.search({ query, limit: 3 }, exec))
      }
    } catch (error) {
      this.#logger?.info?.('token-fish: cannot compare a hand-off with its target module: ' + messageOf(error))
    }
    return []
  }

  /**
   * The ledger this moment, parsed only when the directory fingerprint moved.
   * @returns {{cases: object[], problems: {path: string, reason: string}[], fingerprint: string}} the listing.
   */
  #load() {
    if (this.#directory.length === 0) return { cases: [], problems: [], fingerprint: 'none' }
    const scanned = scanCases(this.#directory)
    if (this.#loaded !== undefined && this.#loaded.fingerprint === scanned.fingerprint) return this.#loaded
    const listed = listCases(this.#directory, { scan: scanned })
    this.#report(listed.problems)
    this.#loaded = listed
    return listed
  }

  /**
   * Report each unreadable file once per signature.
   * @param {{path: string, reason: string}[]} problems - the unusable files.
   * @returns {void}
   */
  #report(problems) {
    if (problems.length === 0) return
    const signature = problems.map(problem => problem.path + ':' + problem.reason).join('|')
    if (signature === this.#problemSignature) return
    this.#problemSignature = signature
    for (const problem of problems) {
      this.#logger?.warn?.('token-fish: learning record ' + problem.path + ' is unusable: ' + problem.reason)
    }
  }

  /** Read the validated candidates. */
  #candidatesOf(value) {
    if (!Array.isArray(value) || value.length === 0) {
      throw new LearningError('LEARNING_INVALID', 'learning_submit needs at least one candidate; a result with nothing in it is not worth submitting')
    }
    try {
      return value.map(checkCandidate)
    } catch (error) {
      throw new LearningError(/** @type {{code?: string}} */ (error)?.code ?? 'LEARNING_INVALID', messageOf(error))
    }
  }

  /**
   * Write one candidate into the pool of its target.
   * @param {object} candidate - a checked candidate.
   * @param {object} exec - the tool run context.
   * @param {object} [session] - the caller's session.
   * @returns {object} what was written.
   */
  #write(candidate, exec, session) {
    if (candidate.target === 'knowledge') {
      const doc = this.#knowledge.create({ title: candidate.title, content: candidate.content, tags: candidate.tags }, exec)
      return { title: candidate.title, path: doc.path }
    }
    if (candidate.target === 'memory') {
      const doc = this.#memory.createCandidate({ title: candidate.title, content: candidate.content, tags: candidate.tags }, exec)
      return { title: candidate.title, path: doc.path }
    }
    if (candidate.target === 'rule') {
      const result = this.#rules.createCandidate({
        name: candidate.name,
        triggers: candidate.triggers,
        enforcement: candidate.enforcement,
        content: candidate.content,
        tags: candidate.tags,
      }, session === undefined ? undefined : String(session.id))
      return { title: candidate.title, path: result.relativePath, similar: result.similar.length }
    }
    const result = this.#skills.createCandidate({
      name: candidate.name,
      description: candidate.description,
      ...candidate.whenToUse === undefined ? {} : { whenToUse: candidate.whenToUse },
      content: candidate.content,
    }, session)
    return { title: candidate.title, path: result.relativePath }
  }
}
