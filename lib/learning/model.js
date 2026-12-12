/**
 * What one learning record is: a method that was used on a real task and helped,
 * written down so the next task can pick it up again.
 *
 * A card carries the method alone and leaves the producing occasion aside: symptom,
 * cost, material kind, cause and expiry date all stay out. A method that
 * stops holding is deleted outright: the record keeps a live state alone.
 * What makes the record a card rather than a guess is the use that proved it, so
 * a review whose method stays unused on a real task leaves a signal in the
 * pending file, and the card waits for a later review.
 *
 * Pure by design — the filesystem, the service and the clock all stay outside.
 *
 * @module dsh-token-fish/learning/model
 */

import { TARGETS } from './router.js'

/** One learning failure with a stable code the tool layer reports unchanged. */
export class LearningError extends Error {
  /**
   * @param {string} code - stable error code such as 'LEARNING_INVALID'.
   * @param {string} message - actionable, model-facing text.
   */
  constructor(code, message) {
    super(message)
    this.name = 'LearningError'
    this.code = code
  }
}

/** How one reuse turned out. A misfit is corrected or deleted outright. */
export const EFFECTS = ['helped', 'no-effect', 'misfit']

/** What one stored field may hold, in characters where it applies. */
export const LIMITS = {
  title: 120,
  line: 300,
  items: 8,
  item: 300,
  symptoms: 8,
  steps: 12,
}

/** Render one failure as a single line. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Refuse one unusable argument. */
function invalid(message) {
  return new LearningError('LEARNING_INVALID', message)
}

/**
 * Read one optional single line.
 * @param {unknown} value - the supplied value.
 * @param {string} at - its position, for the failure message.
 * @param {number} [max] - the longest accepted line.
 * @returns {string} the trimmed line, empty when absent.
 * @throws {LearningError} when the value spans several lines or is of another type.
 */
function optionalLine(value, at, max = LIMITS.line) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw invalid(at + ' must be a string')
  const text = value.replace(/\s+/gu, ' ').trim()
  if (text.includes('\n') || text.includes('\r')) throw invalid(at + ' must be one line')
  if ([...text].length > max) throw invalid(at + ' is longer than ' + max + ' characters')
  return text
}

/**
 * Read one required single line.
 * @param {unknown} value - the supplied value.
 * @param {string} at - its position, for the failure message.
 * @param {number} [max] - the longest accepted line.
 * @returns {string} the trimmed line.
 * @throws {LearningError} when the supplied value is unusable.
 */
function requiredLine(value, at, max = LIMITS.line) {
  const text = optionalLine(value, at, max)
  if (text.length === 0) throw invalid(at + ' cannot be empty')
  return text
}

/**
 * Read one optional list of lines.
 * @param {unknown} value - the supplied value.
 * @param {string} at - its position, for the failure message.
 * @returns {string[]} the lines, trimmed and deduplicated in first-seen order.
 * @throws {LearningError} when the value's shape differs from a list of strings.
 */
function optionalList(value, at, max = LIMITS.items) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw invalid(at + ' must be a list of strings')
  if (value.length > max) throw invalid(at + ' holds more than ' + max + ' entries')
  const items = []
  for (const entry of value) {
    const text = optionalLine(entry, at + '[]', LIMITS.item)
    if (text.length > 0 && !items.includes(text)) items.push(text)
  }
  return items
}

/**
 * Read one value that must come from a closed set.
 * @param {unknown} value - the supplied value.
 * @param {string} at - its position, for the failure message.
 * @param {string[]} allowed - the accepted values.
 * @returns {string} the value.
 * @throws {LearningError} when the value is outside the set.
 */
function oneOf(value, at, allowed) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!allowed.includes(text)) throw invalid(at + ' must be one of ' + allowed.join(', '))
  return text
}

/**
 * Read the conditions a method holds under.
 * @param {unknown} value - the supplied value.
 * @returns {string[]} the conditions; always at least one entry.
 * @throws {LearningError} when the list is empty — the conditions make a method.
 */
function conditionsOf(value) {
  const conditions = optionalList(value, 'conditions')
  if (conditions.length === 0) {
    throw invalid('conditions cannot be empty: a method with no "何时成立" is a guess, and a guess is not a card')
  }
  return conditions
}

/**
 * Read the symptoms a method is recognised by.
 *
 * A symptom is what the next task holds in hand before it knows the method: an
 * error string, a command with empty output, a page that refused to open. They
 * are stored apart from the conditions because they answer a different question —
 * "is this the same situation?" rather than "does the method hold here?" — and
 * because a query can be matched against them literally.
 * @param {unknown} value - the supplied value.
 * @returns {string[]} the symptoms; always at least one entry.
 * @throws {LearningError} when the value's shape differs from a list of single lines.
 */
function symptomsOf(value) {
  const symptoms = optionalList(value, 'symptoms', LIMITS.symptoms)
  if (symptoms.length === 0) {
    throw invalid('symptoms cannot be empty: name the error text or the symptom that makes this card the right one to recall')
  }
  return symptoms
}

/**
 * Read the steps that carry out a method.
 *
 * Steps exist because a condition line carries conditions alone: it is capped at 300
 * characters, has to stay on one line, and is read as a precondition rather than as
 * an instruction. Keeping them in their own field leaves both readable.
 * @param {unknown} value - the supplied value.
 * @returns {string[]} the steps; always at least one entry.
 * @throws {LearningError} when the value's shape differs from a list of single lines.
 */
function stepsOf(value) {
  const steps = optionalList(value, 'steps', LIMITS.steps)
  if (steps.length === 0) {
    throw invalid('steps cannot be empty: a card that does not say what to do is a guess')
  }
  return steps
}

/**
 * Read one stored reuse record.
 * @param {unknown} value - the stored value.
 * @param {number} index - its position, for the failure message.
 * @returns {object} the reuse.
 * @throws {LearningError} when the record is unusable.
 */
function useOf(value, index) {
  const at = 'uses[' + index + ']'
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid(at + ' must be an object')
  const record = /** @type {Record<string, unknown>} */ (value)
  const use = {
    effect: oneOf(record.effect, at + '.effect', EFFECTS),
    at: requiredLine(record.at, at + '.at', 40),
  }
  const taskId = optionalLine(record.taskId, at + '.taskId')
  if (taskId.length > 0) use.taskId = taskId
  if (record.conditionsMet === false) use.conditionsMet = false
  const note = optionalLine(record.note, at + '.note')
  if (note.length > 0) use.note = note
  return use
}

/**
 * Read the reuse history of one record.
 * @param {unknown} value - the stored value.
 * @returns {object[]} the reuses.
 * @throws {LearningError} when the list is unusable.
 */
function usesOf(value) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw invalid('uses must be a list')
  return value.map(useOf)
}

/**
 * Read the ids one record carries.
 * @param {unknown} value - the stored value.
 * @returns {string[]} the ids.
 */
function idsOf(value) {
  return Array.isArray(value) ? value.filter(entry => typeof entry === 'string' && entry.length > 0) : []
}

/**
 * Build one card from a review.
 *
 * The use is the admission ticket: a method awaiting its first real task
 * stands on an opinion alone, so the call must say where it was used and
 * that it helped. Everything the occasion contributed — what failed, what it cost,
 * which kind of material it was — stays deliberately out of the record.
 * @param {object} input - the review arguments.
 * @param {{id: string, now: string, projectId?: string, sessionId?: string, taskId?: string}} context - the id, the clock, and where it was used.
 * @returns {object} the record, in the shape it takes before storage.
 * @throws {LearningError} when a supplied field is unusable.
 */
export function createCard(input, context) {
  const title = requiredLine(input?.title, 'title', LIMITS.title)
  const conditions = conditionsOf(input?.conditions)
  const symptoms = symptomsOf(input?.symptoms)
  const steps = stepsOf(input?.steps)
  const target = oneOf(input?.target, 'target', TARGETS)
  const usedIn = requiredLine(input?.usedIn, 'usedIn', LIMITS.line)
  const use = { effect: 'helped', at: context.now, note: usedIn }
  const taskId = optionalLine(input?.taskId ?? context.taskId, 'taskId')
  if (taskId.length > 0) use.taskId = taskId
  const record = {
    id: context.id,
    title,
    conditions,
    symptoms,
    steps,
    target,
    uses: [use],
    taskIds: taskId.length > 0 ? [taskId] : [],
    sessionIds: context.sessionId === undefined ? [] : [context.sessionId],
    createdAt: context.now,
    updatedAt: context.now,
  }
  if (context.projectId !== undefined) record.projectId = context.projectId
  return record
}

/**
 * Apply one review to a stored card.
 *
 * The method may be corrected — a sharper title, a narrower set of conditions, a
 * different owner — and a new use may be added. The old occasion stays out of the
 * patch, because the stored card keeps the method alone.
 * @param {object} record - the stored record.
 * @param {object} input - the supplied fields.
 * @param {{now: string, taskId?: string, sessionId?: string}} context - the clock and where the new use happened.
 * @returns {object} the patched record.
 * @throws {LearningError} when a supplied field is unusable.
 */
export function patchCard(record, input, context) {
  const next = { ...record, conditions: [...record.conditions], uses: [...record.uses], taskIds: [...record.taskIds], sessionIds: [...record.sessionIds] }
  if (input?.title !== undefined) next.title = requiredLine(input.title, 'title', LIMITS.title)
  if (input?.conditions !== undefined) next.conditions = conditionsOf(input.conditions)
  if (input?.symptoms !== undefined) next.symptoms = symptomsOf(input.symptoms)
  if (input?.steps !== undefined) next.steps = stepsOf(input.steps)
  if (input?.target !== undefined) next.target = oneOf(input.target, 'target', TARGETS)
  if (input?.usedIn !== undefined) {
    const use = { effect: 'helped', at: context.now, note: requiredLine(input.usedIn, 'usedIn', LIMITS.line) }
    const taskId = optionalLine(input?.taskId ?? context.taskId, 'taskId')
    if (taskId.length > 0) use.taskId = taskId
    next.uses.push(use)
  }
  if (context.taskId !== undefined && !next.taskIds.includes(context.taskId)) next.taskIds.push(context.taskId)
  if (context.sessionId !== undefined && !next.sessionIds.includes(context.sessionId)) next.sessionIds.push(context.sessionId)
  next.updatedAt = context.now
  return next
}

/**
 * Append one reuse to a stored card.
 * @param {object} record - the stored record.
 * @param {{effect: string, taskId?: string, conditionsMet?: boolean, note?: string}} input - the reuse.
 * @param {string} now - the clock.
 * @returns {object} the patched record.
 * @throws {LearningError} when the reuse is unusable.
 */
export function addUse(record, input, now) {
  const use = { effect: oneOf(input?.effect, 'effect', EFFECTS), at: now }
  const taskId = optionalLine(input?.taskId, 'taskId')
  if (taskId.length > 0) use.taskId = taskId
  use.conditionsMet = input?.conditionsMet !== false
  const note = optionalLine(input?.note, 'note')
  if (note.length > 0) use.note = note
  const next = { ...record, uses: [...record.uses, use], updatedAt: now }
  if (taskId.length > 0 && !next.taskIds.includes(taskId)) next.taskIds = [...next.taskIds, taskId]
  return next
}

/**
 * Count how one card's reuses went.
 * @param {object} record - the record.
 * @returns {{total: number, helped: number, noEffect: number, misfit: number}} the tally.
 */
export function useTally(record) {
  const tally = { total: 0, helped: 0, noEffect: 0, misfit: 0 }
  for (const use of record.uses) {
    tally.total += 1
    if (use.effect === 'helped') tally.helped += 1
    else if (use.effect === 'no-effect') tally.noEffect += 1
    else if (use.effect === 'misfit') tally.misfit += 1
  }
  return tally
}

/**
 * Whether one card is still worth recommending: a method that helped at least
 * once and keeps helping at least as often as it misfires.
 * @param {object} record - the record.
 * @returns {boolean} whether the card is usable.
 */
export function isUsable(record) {
  const tally = useTally(record)
  return tally.helped > 0 && tally.misfit < tally.helped
}

/**
 * Project one record onto the shape the tools and the prompt show.
 * @param {object} record - the stored record.
 * @returns {object} the view.
 */
export function viewOf(record) {
  const tally = useTally(record)
  const view = {
    id: record.id,
    title: record.title,
    conditions: [...record.conditions],
    target: record.target,
    uses: { total: tally.total, helped: tally.helped, noEffect: tally.noEffect, misfit: tally.misfit },
    taskIds: [...record.taskIds],
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
  if (record.projectId !== undefined) view.projectId = record.projectId
  if (Array.isArray(record.symptoms) && record.symptoms.length > 0) view.symptoms = [...record.symptoms]
  if (Array.isArray(record.steps) && record.steps.length > 0) view.steps = [...record.steps]
  return view
}

/**
 * Read one stored record back into this module's shape.
 *
 * Fields this module has retired are dropped rather than rejected: a file
 * written by an older build still names the method, the conditions and the owner,
 * which is everything a card is. A record short of those is a problem,
 * and migration stays out of scope.
 * @param {unknown} raw - the parsed file.
 * @param {string} id - the id the file name carries.
 * @returns {object} the record.
 * @throws {LearningError} when the file holds something other than a usable card.
 */
export function normalizeStored(raw, id) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new LearningError('LEARNING_IO', 'learning record ' + id + ' does not hold an object')
  const record = /** @type {Record<string, unknown>} */ (raw)
  if (record.id !== undefined && record.id !== id) {
    throw new LearningError('LEARNING_IO', 'learning record ' + id + ' carries the id ' + JSON.stringify(record.id) + '; the file name and the id must agree')
  }
  try {
    const uses = usesOf(record.uses)
    // A card is a method that was used on a real task and helped. A file short of
    // that use stays out of the card set, whatever else it holds.
    if (!uses.some(use => use.effect === 'helped')) {
      throw invalid('uses needs at least one "helped" entry: a method nobody has applied is not a card')
    }
    const normalized = {
      id,
      title: requiredLine(record.title, 'title', LIMITS.title),
      conditions: conditionsOf(record.conditions),
      symptoms: symptomsOf(record.symptoms),
      steps: stepsOf(record.steps),
      target: oneOf(record.target, 'target', TARGETS),
      uses,
      taskIds: idsOf(record.taskIds),
      sessionIds: idsOf(record.sessionIds),
      createdAt: requiredLine(record.createdAt, 'createdAt', 40),
      updatedAt: requiredLine(record.updatedAt, 'updatedAt', 40),
    }
    if (typeof record.projectId === 'string' && record.projectId.length > 0) normalized.projectId = record.projectId
    return normalized
  } catch (error) {
    if (error instanceof LearningError) throw new LearningError('LEARNING_IO', 'learning record ' + id + ' is unusable: ' + messageOf(error))
    throw error
  }
}
