/**
 * Retrieval over the learning ledger: the one place a later task asks "is there a
 * method for this, and did it hold".
 *
 * A card is a title, the symptoms it is recognised by, the conditions it holds
 * under, and the steps that carry it out, so a query is scored against all four.
 * Symptoms weigh the most after the title: a task arrives holding an error string
 * or an empty result, where a summary of which method would fit stays out, so the
 * literal match is the only field the situation supplies by itself. Every hit
 * carries the line that matched, because a title alone says too little about the
 * task at hand.
 *
 * Scoring reuses the shared tokenizer, so a Chinese query matches the same way it
 * matches memory and knowledge: ASCII words plus CJK bigrams.
 *
 * @module dsh-token-fish/learning/recall
 */

import { firstMatchingLine, normalizeText, tokenize } from '../share/search.js'
import { EFFECTS, isUsable } from './model.js'
import { TARGETS } from './router.js'

/** Tokens one query contributes; more than this is noise rather than signal. */
const TOKEN_LIMIT = 16

/** Weights by field: a title hit outranks a symptom hit, which outranks a condition hit. */
const WEIGHT = { title: 6, symptom: 4, condition: 2, step: 1 }

/**
 * Count how many of one text's tokens the query holds.
 * @param {string} text - the text to look in.
 * @param {string[]} tokens - the query tokens.
 * @param {string} phrase - the whole normalized query.
 * @returns {number} the number of matching tokens, plus one for a phrase hit.
 */
function countIn(text, tokens, phrase) {
  const folded = normalizeText(text)
  if (folded.length === 0) return 0
  let hits = phrase.length > 0 && folded.includes(phrase) ? 1 : 0
  for (const token of tokens) {
    if (folded.includes(token)) hits += 1
  }
  return hits
}

/**
 * The text one card can be found by.
 * @param {object} record - the card.
 * @returns {string} its title and conditions.
 */
export function searchableOf(record) {
  const symptoms = Array.isArray(record.symptoms) ? record.symptoms : []
  const steps = Array.isArray(record.steps) ? record.steps : []
  return [record.title, ...symptoms, ...record.conditions, ...steps].join('\n')
}

/**
 * Score one card against a query.
 * @param {object} record - the card.
 * @param {string[]} tokens - the query tokens.
 * @param {string} phrase - the whole normalized query.
 * @returns {number} the score; 0 for a card with zero shared tokens.
 */
export function scoreOf(record, tokens, phrase) {
  if (tokens.length === 0 && phrase.length === 0) return 1
  let score = countIn(record.title, tokens, phrase) * WEIGHT.title
  for (const symptom of Array.isArray(record.symptoms) ? record.symptoms : []) {
    score += countIn(symptom, tokens, phrase) * WEIGHT.symptom
  }
  for (const condition of record.conditions) score += countIn(condition, tokens, phrase) * WEIGHT.condition
  for (const step of Array.isArray(record.steps) ? record.steps : []) {
    score += countIn(step, tokens, phrase) * WEIGHT.step
  }
  return score
}

/**
 * Read one filter value, refusing a value outside its closed set.
 * @param {unknown} value - the supplied value.
 * @param {string[]} allowed - the accepted values.
 * @returns {string | undefined} the value.
 * @throws {Error} with code 'LEARNING_INVALID' when the value falls outside the set.
 */
function filterValue(value, allowed) {
  if (value === undefined || value === null || value === '') return undefined
  const text = typeof value === 'string' ? value.trim() : String(value)
  if (!allowed.includes(text)) {
    const error = new Error('"' + value + '" is not one of ' + allowed.join(', '))
    /** @type {{code?: string}} */ (error).code = 'LEARNING_INVALID'
    throw error
  }
  return text
}

/**
 * Test one card against one set of filters.
 * @param {object} record - the card.
 * @param {{target?: string, effect?: string, projectId?: string, onlyReusable?: boolean}} filter - the normalized filter.
 * @returns {boolean} whether the card passes.
 */
function passes(record, filter) {
  if (filter.target !== undefined && record.target !== filter.target) return false
  if (filter.effect !== undefined && !record.uses.some(use => use.effect === filter.effect)) return false
  if (filter.projectId !== undefined && record.projectId !== filter.projectId) return false
  if (filter.onlyReusable === true && !isUsable(record)) return false
  return true
}

/**
 * Search the ledger.
 * @param {object[]} cases - every card.
 * @param {{query?: unknown, target?: unknown, effect?: unknown, projectId?: unknown, onlyReusable?: unknown, limit?: unknown}} [input] - the query and filters.
 * @returns {{hits: {case: object, score: number, excerpt?: string}[], total: number, query: string}} the page, how many matched, and the query it used.
 * @throws {Error} with code 'LEARNING_INVALID' when a filter value is unusable.
 */
export function searchCases(cases, input = {}) {
  const query = typeof input.query === 'string' ? input.query.trim() : ''
  const filter = {
    target: filterValue(input.target, TARGETS),
    effect: filterValue(input.effect, EFFECTS),
    projectId: typeof input.projectId === 'string' && input.projectId.trim().length > 0 ? input.projectId.trim() : undefined,
    onlyReusable: input.onlyReusable === true,
  }
  const tokens = tokenize(query).slice(0, TOKEN_LIMIT)
  const phrase = normalizeText(query)
  const limit = typeof input.limit === 'number' && Number.isFinite(input.limit) && input.limit > 0
    ? Math.trunc(input.limit)
    : Infinity
  const hits = []
  for (const record of cases) {
    if (!passes(record, filter)) continue
    const score = scoreOf(record, tokens, phrase)
    if (score <= 0) continue
    const excerpt = tokens.length === 0 && phrase.length === 0
      ? undefined
      : firstMatchingLine(searchableOf(record), tokens, phrase)
    hits.push(excerpt === undefined ? { case: record, score } : { case: record, score, excerpt })
  }
  hits.sort((left, right) => right.score - left.score
    || String(right.case.updatedAt).localeCompare(String(left.case.updatedAt)))
  return { hits: hits.slice(0, limit), total: hits.length, query }
}

/**
 * Pick the few cards a fresh request most resembles.
 *
 * Used for the prompt block only, so it stays short: a learner that shows six
 * hits on every first message is a learner that gets skimmed past. Only cards that
 * still hold are considered, and a hit has to clear a floor that sits above a
 * single shared bigram.
 * @param {object[]} cases - every card.
 * @param {string[]} tokens - the request's tokens.
 * @param {string} phrase - the request as one normalized string.
 * @param {{limit?: number, floor?: number, excludeSessions?: string[]}} [options] - how many to return, the lowest score worth showing, and the sessions whose own cards stay out of the recommendation.
 * @returns {{id: string, title: string, conditions: string[]}[]} the matches.
 */
export function reusableFor(cases, tokens, phrase, options = {}) {
  const limit = options.limit ?? Infinity
  const floor = options.floor ?? 12
  const excluded = new Set(Array.isArray(options.excludeSessions) ? options.excludeSessions : [])
  if (tokens.length === 0 && phrase.length === 0) return []
  const hits = []
  for (const record of cases) {
    if (!isUsable(record)) continue
    if (excluded.size > 0 && record.sessionIds.some(session => excluded.has(session))) continue
    const score = scoreOf(record, tokens, phrase)
    if (score < floor) continue
    hits.push({ record, score })
  }
  hits.sort((left, right) => right.score - left.score)
  return hits.slice(0, limit).map(hit => {
    const view = { id: hit.record.id, title: hit.record.title, conditions: hit.record.conditions }
    if (Array.isArray(hit.record.symptoms) && hit.record.symptoms.length > 0) view.symptoms = hit.record.symptoms
    return view
  })
}
