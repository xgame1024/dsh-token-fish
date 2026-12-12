/**
 * What `patch.yml` may say, and what each key is allowed to hold.
 *
 * The file is a flat key/value document: a dotted key is a path, and the only
 * values are scalars and lists of scalars (see `share/frontmatter.js`, which
 * parses it). That shape is deliberate — it costs no new parser — and it puts the
 * whole vocabulary in one readable table instead of in nested YAML a reader has
 * to reconstruct.
 *
 * The reader is total: every line that is not understood is a problem with the
 * key that caused it, never a silently ignored line. A prompt that quietly lost
 * an entry looks like a bug in the model, which is the worst place to look for
 * one.
 *
 * @module dsh-token-fish/prompting/schema
 */

import { RESPONSE_LANGUAGES, normalizeResponseLanguage } from '../share/i18n.js'
import { REGIONS } from './check.js'

/** The kinds of source a deployment may declare. */
const KINDS = ['file', 'inline']

/** How often a source's content can change, and therefore whether it may be in the prompt. */
const STABILITIES = ['deployment', 'session', 'step']

/** What a missing file means: nothing, a warning, or a refusal to mount. */
const MISSING = ['empty', 'warn', 'throw']

/**
 * Value names the engine already fills or uses as a region.
 *
 * `{{persona}}` contains `{persona}`, and the values are filled before the regions
 * are: a value under a name like that would rewrite the region marker into plain
 * text and the block would disappear without a word. Refusing the name is the only
 * place that collision can be seen.
 */
const RESERVED_VALUES = ['root', 'version', 'packageDir', 'label', 'language', 'persona']

/** Source fields, besides the kind-dependent ones. */
const SOURCE_FIELDS = ['kind', 'path', 'text', 'stability', 'budget', 'missing']

/** The three shapes one rule may take in the prompt. */
export const MODES = ['body', 'index', 'off']

/** Layers a rule injection key may name. */
const LAYERS = ['plugin', 'user', 'project']

/** Per-prompt fields, besides the `inject` family. */
const PROMPT_FIELDS = ['priority', 'match', 'template', 'persona', 'budget']

/** The configuration an absent or unreadable `patch.yml` resolves to. */
export const DEFAULT_CONFIG = {
  persona: undefined,
  responseLanguage: normalizeResponseLanguage(undefined),
  budget: undefined,
  values: {},
  inject: { default: undefined, layers: {}, names: {} },
  prompts: [],
}

/**
 * Split one selector — `provider` or `provider:model` — into its two globs.
 * @param {string} text - the selector as written.
 * @returns {{provider: string, model: string} | undefined} the split selector, or undefined when it is malformed.
 */
export function parseSelector(text) {
  const flat = String(text ?? '').trim()
  if (flat.length === 0) return undefined
  const at = flat.indexOf(':')
  if (at < 0) return { provider: flat, model: '*' }
  const provider = flat.slice(0, at).trim()
  const model = flat.slice(at + 1).trim()
  if (provider.length === 0 || model.length === 0) return undefined
  if (model.includes(':')) return undefined
  return { provider, model }
}

/**
 * Read one mode value.
 * @param {unknown} value - the value as parsed.
 * @returns {string | undefined} the mode, or undefined when it is not one.
 */
function modeOf(value) {
  const flat = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return MODES.includes(flat) ? flat : undefined
}

/**
 * Read one positive whole number.
 * @param {unknown} value - the value as parsed.
 * @returns {number | undefined} the number, or undefined when it is not one.
 */
function countOf(value) {
  const number = typeof value === 'string' ? Number(value.trim()) : Number.NaN
  if (!Number.isFinite(number) || Number.isInteger(number) === false || number < 0) return undefined
  return number
}

/**
 * Read a list field, accepting a single scalar as a one-item list.
 * @param {unknown} value - the value as parsed.
 * @returns {string[] | undefined} the items, or undefined when the value is neither.
 */
function listOf(value) {
  if (Array.isArray(value)) return value.map(item => String(item).trim()).filter(item => item.length > 0)
  if (typeof value === 'string' && value.trim().length > 0) return [value.trim()]
  return undefined
}

/**
 * Read the `inject` family under one prefix.
 * @param {Map<string, string | string[]>} fields - the parsed document.
 * @param {string} prefix - the dotted prefix ending in `inject`.
 * @param {(key: string) => void} fail - called with a line per problem.
 * @returns {{default: string | undefined, layers: object, names: object}} the injection settings.
 */
function injectOf(fields, prefix, fail) {
  const inject = { default: undefined, layers: {}, names: {} }
  for (const [key, value] of fields) {
    if (key.startsWith(prefix + '.') === false) continue
    const rest = key.slice(prefix.length + 1)
    if (rest === 'default') {
      const mode = modeOf(value)
      if (mode === undefined) fail(key + ': must be one of ' + MODES.join(', '))
      else inject.default = mode
      continue
    }
    if (LAYERS.includes(rest)) {
      const mode = modeOf(value)
      if (mode === undefined) fail(key + ': must be one of ' + MODES.join(', '))
      else inject.layers[rest] = mode
      continue
    }
    if (rest.startsWith('name.')) {
      const name = rest.slice('name.'.length).trim()
      const mode = modeOf(value)
      if (name.length === 0) fail(key + ': name is empty')
      else if (mode === undefined) fail(key + ': must be one of ' + MODES.join(', '))
      else inject.names[name] = mode
      continue
    }
    fail(key + ': unknown key; expected ' + prefix + '.default, ' + prefix + '.<layer> or ' + prefix + '.name.<rule>')
  }
  return inject
}

/**
 * Read the whole document into the resolved configuration.
 *
 * Two families exist outside the prompt list: the top-level settings a deployment
 * has exactly one of (persona, answer language, budget, values) and the global
 * rule injection a prompt may override. A key outside them is a problem, because
 * `patch.yml` is the only place these settings live — a typo there is an edit
 * that never took effect.
 * @param {Map<string, string | string[]>} fields - the parsed document.
 * @returns {{config: object, problems: string[]}} the configuration and every problem found while reading it.
 */
export function readConfig(fields) {
  const problems = []
  const fail = message => problems.push(message)
  const config = {
    persona: undefined,
    responseLanguage: DEFAULT_CONFIG.responseLanguage,
    budget: undefined,
    values: {},
    inject: { default: undefined, layers: {}, names: {} },
    sources: [],
    prompts: [],
  }
  const drafts = new Map()
  const sources = new Map()

  for (const [key, value] of fields) {
    if (key.startsWith('rules.inject.')) continue
    if (key.startsWith('prompt.')) {
      const rest = key.slice('prompt.'.length)
      const dot = rest.indexOf('.')
      if (dot <= 0) {
        fail(key + ': expected prompt.<id>.<field>')
        continue
      }
      const id = rest.slice(0, dot)
      const field = rest.slice(dot + 1)
      if (field.startsWith('inject')) {
        draftOf(drafts, id).nested.set(key, value)
        continue
      }
      if (PROMPT_FIELDS.includes(field) === false) {
        fail(key + ': unknown prompt field; expected ' + PROMPT_FIELDS.join(', ') + ' or inject.*')
        continue
      }
      draftOf(drafts, id).fields.set(field, value)
      continue
    }
    if (key.startsWith('value.')) {
      const name = key.slice('value.'.length).trim()
      if (name.length === 0) fail(key + ': value name is empty')
      else if (RESERVED_VALUES.includes(name)) fail(key + ': "' + name + '" is a built-in placeholder or region name')
      else if (typeof value !== 'string') fail(key + ': a value must be a single line')
      else config.values[name] = value
      continue
    }
    if (key.startsWith('source.')) {
      const rest = key.slice('source.'.length)
      const dot = rest.indexOf('.')
      if (dot <= 0) {
        fail(key + ': expected source.<name>.<field>')
        continue
      }
      draftOf(sources, rest.slice(0, dot)).fields.set(rest.slice(dot + 1), value)
      continue
    }
    if (key === 'persona') {
      if (typeof value !== 'string' || value.trim().length === 0) fail('persona: must be a non-empty persona id')
      else config.persona = value.trim()
      continue
    }
    if (key === 'responseLanguage') {
      const flat = typeof value === 'string' ? value.trim().toLowerCase() : ''
      if (RESPONSE_LANGUAGES.includes(flat) === false) fail('responseLanguage: must be one of ' + RESPONSE_LANGUAGES.join(', '))
      else config.responseLanguage = flat
      continue
    }
    if (key === 'budget') {
      const budget = countOf(value)
      if (budget === undefined) fail('budget: must be a whole number of bytes')
      else config.budget = budget
      continue
    }
    fail(key + ': unknown key')
  }

  config.inject = injectOf(fields, 'rules.inject', fail)
  config.sources = sourcesOf(sources, fail)

  for (const [id, draft] of drafts) {
    const prompt = { id, priority: 0, selectors: [], template: id, persona: undefined, budget: undefined, inject: undefined }
    let sound = true
    for (const [field, value] of draft.fields) {
      const key = 'prompt.' + id + '.' + field
      if (field === 'priority') {
        const priority = countOf(value)
        if (priority === undefined) { fail(key + ': must be a whole number'); sound = false }
        else prompt.priority = priority
        continue
      }
      if (field === 'match') {
        const items = listOf(value)
        if (items === undefined || items.length === 0) { fail(key + ': must be a list of provider or provider:model selectors'); sound = false; continue }
        for (const item of items) {
          const selector = parseSelector(item)
          if (selector === undefined) { fail(key + ': "' + item + '" is not a selector; write provider or provider:model'); sound = false }
          else prompt.selectors.push(selector)
        }
        continue
      }
      if (field === 'template') {
        if (typeof value !== 'string' || value.trim().length === 0) { fail(key + ': must be a template name'); sound = false; continue }
        if (/[\\/]/u.test(value)) { fail(key + ': must be a name, not a path'); sound = false; continue }
        prompt.template = value.trim().replace(/\.md$/u, '')
        continue
      }
      if (field === 'persona') {
        if (typeof value !== 'string' || value.trim().length === 0) { fail(key + ': must be a persona id or none'); sound = false; continue }
        prompt.persona = value.trim()
        continue
      }
      if (field === 'budget') {
        const budget = countOf(value)
        if (budget === undefined) { fail(key + ': must be a whole number of bytes'); sound = false }
        else prompt.budget = budget
        continue
      }
    }
    if (prompt.selectors.length === 0) {
      fail('prompt.' + id + ': has no match selectors, so it can never be chosen')
      sound = false
    }
    if (draft.nested.size > 0) {
      const nestedInject = injectOf(draft.nested, 'prompt.' + id + '.inject', fail)
      prompt.inject = nestedInject
    }
    if (sound) config.prompts.push(prompt)
  }

  return { config, problems }
}

/**
 * Turn the `source.*` drafts into resolved sources.
 *
 * A name is a region name, so it is held to the characters a region marker
 * accepts and kept out of the built-in four: a source called `persona` would
 * shadow the persona rather than add to it, which is never what a reader means.
 * @param {Map<string, {fields: Map<string, string | string[]>}>} sources - the drafts by name.
 * @param {(message: string) => void} fail - called with a line per problem.
 * @returns {object[]} the sources, in declaration order.
 */
function sourcesOf(sources, fail) {
  const resolved = []
  for (const [name, draft] of sources) {
    const key = 'source.' + name
    if (/^[A-Za-z0-9_-]+$/u.test(name) === false) {
      fail(key + ': a source name may hold letters, digits, dashes and underscores only')
      continue
    }
    if (REGIONS.includes(name) || name.startsWith('rules.')) {
      fail(key + ': "' + name + '" is a built-in region and cannot be a source name')
      continue
    }
    const source = { name, kind: undefined, path: undefined, text: undefined, stability: 'session', budget: undefined, missing: 'warn' }
    let sound = true
    for (const [field, value] of draft.fields) {
      if (SOURCE_FIELDS.includes(field) === false) {
        fail(key + '.' + field + ': unknown field; expected ' + SOURCE_FIELDS.join(', '))
        sound = false
        continue
      }
      if (field === 'kind') {
        const flat = typeof value === 'string' ? value.trim().toLowerCase() : ''
        if (KINDS.includes(flat) === false) { fail(key + '.kind: must be file or inline'); sound = false }
        else source.kind = flat
        continue
      }
      if (field === 'stability') {
        const flat = typeof value === 'string' ? value.trim().toLowerCase() : ''
        if (STABILITIES.includes(flat) === false) { fail(key + '.stability: must be one of ' + STABILITIES.join(', ')); sound = false }
        else source.stability = flat
        continue
      }
      if (field === 'missing') {
        const flat = typeof value === 'string' ? value.trim().toLowerCase() : ''
        if (MISSING.includes(flat) === false) { fail(key + '.missing: must be one of ' + MISSING.join(', ')); sound = false }
        else source.missing = flat
        continue
      }
      if (field === 'budget') {
        const budget = countOf(value)
        if (budget === undefined || budget < 1) { fail(key + '.budget: must be a positive number of bytes'); sound = false }
        else source.budget = budget
        continue
      }
      if (field === 'path' || field === 'text') {
        if (typeof value !== 'string' || value.trim().length === 0) { fail(key + '.' + field + ': must hold a single line'); sound = false }
        else source[field] = value.trim()
      }
    }
    if (source.kind === undefined) { fail(key + '.kind: is required (file or inline)'); sound = false }
    else if (source.kind === 'file' && source.path === undefined) { fail(key + '.path: is required for a file source'); sound = false }
    else if (source.kind === 'inline' && source.text === undefined) { fail(key + '.text: is required for an inline source'); sound = false }
    if (source.kind === 'file' && source.text !== undefined) { fail(key + '.text: a file source reads its text from the file'); sound = false }
    if (source.kind === 'inline' && source.path !== undefined) { fail(key + '.path: an inline source carries its text here'); sound = false }
    if (sound) resolved.push(source)
  }
  return resolved
}

/**
 * One prompt's draft, created on first mention so key order does not matter.
 * @param {Map<string, object>} drafts - the drafts by id.
 * @param {string} id - the prompt id.
 * @returns {object} the draft.
 */
function draftOf(drafts, id) {
  const existing = drafts.get(id)
  if (existing !== undefined) return existing
  const draft = { fields: new Map(), nested: new Map() }
  drafts.set(id, draft)
  return draft
}
