/**
 * Target routing and candidate checking for one learning result.
 *
 * Every target now has a pool: knowledge, memory, rule and skill all keep a
 * `pool/` directory a candidate can land in before anyone approves it, and each
 * publishes by moving a file out of it. So a candidate is always written down as a
 * file of its own rather than described in passing, and a live area, a prompt index
 * and a registry all wait for the user's publish.
 *
 * Structural checks only: shape, one-line fields, non-empty content, the fields a
 * target requires, and an obvious secret. Whether the claim is *true* is the
 * caller's judgement, guided by the learning skill — truth stays outside a regex.
 *
 * @module dsh-token-fish/learning/router
 */

import { ENFORCEMENT_KEYS } from '../rule/store.js'
import { slugOf } from '../share/slug.js'

/** The targets one candidate may name. Persona stays out: knowledge alone fits. */
export const TARGETS = ['knowledge', 'memory', 'rule', 'skill']

/** A private key block stays out of a candidate. */
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----/u

/** A skill name is kebab-case; the skill registry enforces the same shape. */
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u

/** One failure the tool layer reports as-is. */
function failure(code, message) {
  const error = new Error('learning: ' + message)
  error.code = code
  return error
}

/** One routing or shape failure. */
function invalid(message) {
  return failure('LEARNING_INVALID', message)
}

/** One candidate holding content that writing refuses. */
function unsafe(message) {
  return failure('LEARNING_UNSAFE', message)
}

/**
 * Read one optional single-line field.
 * @param {unknown} value - caller value at the field.
 * @param {string} at - the field's position, for the failure message.
 * @returns {string} the trimmed text, empty when absent.
 * @throws {Error} when the field spans several lines or is of another type.
 */
function optionalLine(value, at) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw invalid(at + ' must be a string')
  const text = value.trim()
  if (text.includes('\n') || text.includes('\r')) throw invalid(at + ' must be one line')
  return text
}

/**
 * Read one optional list field: one entry per line, blanks and repeats dropped.
 * @param {unknown} value - caller value at the field.
 * @param {string} at - the field's position, for the failure message.
 * @returns {string[]} the entries, empty when absent.
 * @throws {Error} when the field's shape differs from a list of single-line strings.
 */
function optionalLines(value, at) {
  if (value === undefined || value === null) return []
  const items = Array.isArray(value) ? value : [value]
  const kept = []
  for (const item of items) {
    const text = optionalLine(item, at)
    if (text.length > 0 && !kept.includes(text)) kept.push(text)
  }
  return kept
}

/**
 * Read one candidate and settle the fields its target requires.
 *
 * A rule needs `triggers` — the situations it governs, which is what its index
 * entry shows and what decides when it applies — and may declare an
 * `enforcement` mode. A skill still needs a `description` for the same reason,
 * and a kebab-case `name` to address its bundle: a Chinese title stays outside
 * ASCII, so the name is derived when possible and demanded otherwise.
 * @param {unknown} value - caller value at one position.
 * @param {number} index - its position, for the failure message.
 * @returns {{target: string, title: string, content: string, tags: string[], name?: string, triggers?: string[], enforcement?: string, whenToUse?: string, description?: string}} the candidate.
 * @throws {Error} when the candidate is unusable or carries a secret.
 */
export function checkCandidate(value, index) {
  const at = 'candidates[' + index + ']'
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid(at + ' must be an object')
  const { target, title, content } = value
  if (typeof target !== 'string' || !TARGETS.includes(target)) {
    throw invalid(at + '.target must be one of ' + TARGETS.join(', '))
  }
  if (typeof title !== 'string' || title.trim().length === 0) throw invalid(at + '.title must be a non-empty string')
  if (title.includes('\n') || title.includes('\r')) throw invalid(at + '.title must be one line')
  if (typeof content !== 'string' || content.trim().length === 0) throw invalid(at + '.content must be a non-empty string')
  if (PRIVATE_KEY.test(content)) throw unsafe(at + '.content looks like it carries a private key; redact it before submitting')

  const tags = []
  if (value.tags !== undefined) {
    if (!Array.isArray(value.tags)) throw invalid(at + '.tags must be a list of strings')
    for (const tag of value.tags) {
      if (typeof tag !== 'string') throw invalid(at + '.tags must be a list of strings')
      const text = tag.trim()
      if (text.length > 0 && !tags.includes(text)) tags.push(text)
    }
  }

  const candidate = { target, title: title.trim(), content: content.trim(), tags }
  const name = optionalLine(value.name, at + '.name')
  const whenToUse = optionalLine(value.whenToUse, at + '.whenToUse')
  const triggers = optionalLines(value.triggers, at + '.triggers')
  const enforcement = optionalLine(value.enforcement, at + '.enforcement').toLowerCase()
  const description = optionalLine(value.description, at + '.description')

  if (target === 'rule') {
    if (triggers.length === 0) throw invalid(at + ' is a rule, so it needs triggers: at least one situation in which the rule applies, one line each')
    candidate.name = name.length > 0 ? name : candidate.title
    candidate.triggers = triggers
    if (enforcement.length > 0) {
      if (!ENFORCEMENT_KEYS.includes(enforcement)) {
        throw invalid(at + '.enforcement must be one of ' + ENFORCEMENT_KEYS.join(', ') + ', not ' + JSON.stringify(enforcement))
      }
      candidate.enforcement = enforcement
    }
    return candidate
  }
  if (target === 'skill') {
    if (description.length === 0) throw invalid(at + ' is a skill, so it needs description: the one line that routes to it')
    const derived = name.length > 0 ? name : slugOf(candidate.title)
    if (derived.length === 0) throw invalid(at + ' is a skill, so it needs name in kebab-case; a Chinese title cannot name a bundle')
    if (!SKILL_NAME.test(derived)) throw invalid(at + '.name must be kebab-case, such as "release-notes"')
    candidate.name = derived
    candidate.description = description
    if (whenToUse.length > 0) candidate.whenToUse = whenToUse
    return candidate
  }
  return candidate
}
