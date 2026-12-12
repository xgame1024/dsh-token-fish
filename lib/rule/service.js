/**
 * Long-term rules for one agent composition: admission, ownership, retrieval and
 * prompt projection over the Markdown document store.
 *
 * Ownership: a session always sees the plugin layer and its user layer, and its
 * project layer for the directory it was created in. A rule name is unique
 * within that visible set, which lets each project keep its own rule on
 * the same subject.
 *
 * Admission is deliberate: the user states a long-term requirement and the rule
 * is stored; one-off instructions are carried out instead. The tools carry that
 * wording, the module only enforces the shape here — a name short enough to be a
 * file name, at least one trigger, and a declared enforcement mode.
 *
 * What a *set* of rules means lives here as well: three layers collapse to one
 * entry per name, in a stable order, and the whole set reaches the prompt.
 *
 * The pool is a directory beside the three layers: a candidate waits in
 * `<root>/pool`, contributes to the pool’s index alone, and gains a name when
 * `publish` renames it into the user or project layer the user chose.
 *
 * @module dsh-token-fish/rule/service
 */

import { basename, dirname, join } from 'node:path'
import { Service } from '@deepseek-ai/cordis'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { DEFAULT_LANGUAGE, normalizeLanguage } from '../share/i18n.js'
import { DEFAULT_PROMPT_ID, fieldOf, readTemplate } from '../share/prompt-library.js'
import { isSubagent, projectIdOf } from '../share/project.js'
import { bodiesOf, countsOf, entryLines, indexOf } from './index-block.js'
import {
  CODES,
  DEFAULT_ENFORCEMENT,
  FIELDS,
  LAYERS,
  RuleError,
  WRITABLE,
  directoryOf,
  isValidName,
  layerOf,
  listRules,
  moveRule,
  normalizeDirectory,
  relativePath,
  removeRule,
  ruleFileName,
  rulePath,
  writeRule,
} from './store.js'

/** Name the service is registered under; also the `isolate` realm key in the preset patch. */
export const SERVICE_NAME = 'fishRules'

/** Render one failure as a single line. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Collapse one stored scalar to the single line it is meant to be.
 * @param {unknown} value - the stored value.
 * @returns {string} the line, or an empty string when the field is absent.
 */
function line(value) {
  return typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : ''
}

/**
 * Validate one rule name.
 * @param {unknown} value - candidate name.
 * @returns {string} the trimmed name.
 * @throws {RuleError} with code `invalid` when the name fails to identify a rule.
 */
function requireName(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!isValidName(text)) {
    throw new RuleError(CODES.invalid, 'rule name ' + JSON.stringify(text) + ' is unusable; give one short ASCII slug such as "memory-usage", at most 120 characters, with no control characters')
  }
  return text
}

/**
 * Read a required field or reject the document.
 * @param {unknown} value - the stored value.
 * @param {string} key - the field's key, for the message.
 * @param {string} source - the file's path, for the message.
 * @returns {string} the value.
 * @throws {RuleError} with code `invalid` when the field's text is empty.
 */
function requireStoredLine(value, key, source) {
  const text = line(value)
  if (text.length === 0) throw new RuleError(CODES.invalid, 'the rule at ' + source + ' has no "' + key + '" in its frontmatter')
  return text
}

/**
 * Read one flag field, or reject the document.
 *
 * A flag is read strictly: an absent key is off, `true` and `false` are what they
 * say, and anything else is reported rather than guessed — a misspelt `ture` would
 * otherwise leave the rule silently out of the prompt it was meant to be in.
 * @param {unknown} value - the stored value.
 * @param {string} key - the field's key, for the message.
 * @param {string} source - the file's path, for the message.
 * @returns {boolean} whether the flag is on.
 * @throws {RuleError} with code `invalid` when the value is other than true or false.
 */
function requireStoredFlag(value, key, source) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (text.length === 0) return false
  if (text === 'true') return true
  if (text === 'false') return false
  throw new RuleError(CODES.invalid, 'the rule at ' + source + ' has "' + key + ': ' + text + '", which is neither true nor false')
}

/**
 * Read one list field from a stored document.
 *
 * A list field holds one trigger per line. A single scalar is accepted as a
 * one-item list — a hand edit that wrote one sentence, or a file carried over
 * from the older single-sentence field — because the value is still exactly what
 * the index needs, and rejecting it would take the whole rule out of the prompt.
 * @param {unknown} value - the stored value.
 * @param {string} key - the field's key, for the message.
 * @param {string} source - the file's path, for the message.
 * @returns {string[]} the lines that carry text.
 * @throws {RuleError} with code `invalid` when every line the field holds is empty.
 */
function requireStoredList(value, key, source) {
  const items = typeof value === 'string' ? [line(value)] : Array.isArray(value) ? value.map(line) : []
  const kept = items.filter(item => item.length > 0)
  if (kept.length === 0) {
    throw new RuleError(CODES.invalid, 'the rule at ' + source + ' has no "' + key + '" in its frontmatter; give it at least one line saying when the rule applies')
  }
  return kept
}

/**
 * Read one choice field from a stored document, falling back to its declared default.
 * @param {unknown} value - the stored value.
 * @param {string} key - the field's key, for the message.
 * @param {string} source - the file's path, for the message.
 * @param {object} field - the field declaration, carrying its choices and fallback.
 * @returns {string} the chosen key.
 * @throws {RuleError} with code `invalid` when the value falls outside the choices.
 */
function requireStoredChoice(value, key, source, field) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (text.length === 0) return field.fallback
  if (!field.choices.includes(text)) {
    throw new RuleError(CODES.invalid, 'the rule at ' + source + ' has "' + key + ': ' + text + '", which is not one of ' + field.choices.join(', '))
  }
  return text
}

/**
 * Read one list field from a call: one entry per situation, blanks dropped, repeats dropped.
 * @param {string} key - the field's key, for the message.
 * @param {unknown} value - the supplied value: a list, or one line on its own.
 * @returns {string[]} the entries.
 * @throws {RuleError} with code `invalid` when an entry is of another type or the list ends up empty.
 */
function requireList(key, value) {
  const items = Array.isArray(value) ? value : [value]
  const kept = []
  for (const item of items) {
    if (typeof item !== 'string') throw new RuleError(CODES.invalid, '"' + key + '" must be a list of strings')
    const text = item.replace(/\s+/gu, ' ').trim()
    if (text.length > 0 && !kept.includes(text)) kept.push(text)
  }
  if (kept.length === 0) throw new RuleError(CODES.invalid, '"' + key + '" needs at least one line saying when the rule applies')
  return kept
}

/**
 * Read one choice field from a call.
 * @param {string} key - the field's key, for the message.
 * @param {unknown} value - the supplied value.
 * @param {object} field - the field declaration, carrying its choices.
 * @returns {string} the chosen key.
 * @throws {RuleError} with code `invalid` when the value falls outside the choices.
 */
function requireChoice(key, value, field) {
  if (typeof value !== 'string') throw new RuleError(CODES.invalid, '"' + key + '" must be a string')
  const text = value.trim().toLowerCase()
  if (!field.choices.includes(text)) {
    throw new RuleError(CODES.invalid, '"' + key + '" must be one of ' + field.choices.map(choice => '"' + choice + '"').join(', ') + ', not ' + JSON.stringify(value))
  }
  return text
}

/**
 * Read one required field from a call as a single line.
 * @param {string} key - the field's key, for the message.
 * @param {unknown} value - the supplied value.
 * @returns {string} the value.
 * @throws {RuleError} with code `invalid` when the value is empty or of another type.
 */
function requireText(key, value) {
  if (typeof value !== 'string') throw new RuleError(CODES.invalid, '"' + key + '" must be a string')
  const text = value.replace(/\s+/gu, ' ').trim()
  if (text.length === 0) throw new RuleError(CODES.invalid, '"' + key + '" cannot be empty')
  return text
}

/**
 * Read one flag from a call.
 * @param {string} key - the field's key, for the message.
 * @param {unknown} value - the supplied value.
 * @returns {boolean} the flag.
 * @throws {RuleError} with code `invalid` when the value is of another type.
 */
function requireFlag(key, value) {
  if (typeof value !== 'boolean') throw new RuleError(CODES.invalid, '"' + key + '" must be true or false')
  return value
}

/**
 * Validate and normalize the writable fields of one call.
 * @param {object} input - raw fields from a tool call.
 * @param {{required?: boolean}} [options] - whether every required field must be present (create) or only the supplied ones change (update).
 * @returns {object} the fields to store.
 * @throws {RuleError} with code `invalid` when a supplied field fails validation.
 */
function fieldsOfInput(input, { required = true } = {}) {
  const fields = {}
  for (const field of FIELDS) {
    const value = input?.[field.key]
    if (value === undefined) {
      if (required && field.required === true) {
        throw new RuleError(CODES.invalid, 'a rule needs a "' + field.key + '": ' + field.description)
      }
      continue
    }
    if (field.type === 'boolean') fields[field.key] = requireFlag(field.key, value)
    else if (field.type === 'list') fields[field.key] = requireList(field.key, value)
    else if (field.type === 'choice') fields[field.key] = requireChoice(field.key, value, field)
    else fields[field.key] = requireText(field.key, value)
  }
  return fields
}

/**
 * Read a rule body from a call. The body is stored as given, with the blank
 * edges trimmed away.
 * @param {unknown} value - the supplied body.
 * @returns {string} the body.
 * @throws {RuleError} with code `invalid` when the value is of another type.
 */
function contentOfInput(value) {
  if (value === undefined) return ''
  if (typeof value !== 'string') throw new RuleError(CODES.invalid, '"content" must be a string')
  return value.trim()
}

/**
 * Map one stored document to a rule.
 * @param {object} file - a document as the store listed it.
 * @returns {object} the rule: name, scope, language, path, the declared fields, its body, and the raw frontmatter.
 * @throws {RuleError} with code `invalid` when a required field's text is empty.
 */
function mapRule(file) {
  // A file written before the format change is named as such, rather than reported
  // as "triggers missing": the fix is a rename, and saying so is the whole message.
  if (!file.fields.has('triggers') && file.fields.has('whenToUse')) {
    throw new RuleError(CODES.invalid, 'the rule at ' + file.path + ' declares "whenToUse", which was replaced by "triggers": rename the key and split the sentence into one line per situation')
  }
  const rule = { scope: file.scope, path: file.path, lang: file.lang, fields: file.fields, content: file.body }
  for (const field of FIELDS) {
    if (field.type === 'boolean') rule[field.key] = requireStoredFlag(file.fields.get(field.key), field.key, file.path)
    else if (field.type === 'list') rule[field.key] = requireStoredList(file.fields.get(field.key), field.key, file.path)
    else if (field.type === 'choice') rule[field.key] = requireStoredChoice(file.fields.get(field.key), field.key, file.path, field)
    else if (field.required === true) rule[field.key] = requireStoredLine(file.fields.get(field.key), field.key, file.path)
    else rule[field.key] = line(file.fields.get(field.key))
  }
  return rule
}

/**
 * Fold text for comparison: compatibility-normalized, so full-width and
 * half-width forms match, and case-insensitive.
 * @param {unknown} value - text to fold.
 * @returns {string} the folded text.
 */
function normalize(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase()
}

/**
 * Choose the file one language reads, among the translations of one rule name.
 *
 * Preference: the file written in the language the prompt is injected in, then the
 * untranslated one an author wrote without a language, then the default language,
 * then the first variant by code — so a library with one translation and no second
 * copy still shows that rule instead of hiding it.
 *
 * Two files of the same language are not a choice: the name is ambiguous and the
 * rule is dropped from the prompt entirely, which is what two untranslated files
 * with one name have always meant.
 * @param {object[]} rules - the files carrying one name inside one layer.
 * @param {string} language - the language the prompt is injected in.
 * @returns {object | 'ambiguous'} the file to read, or the ambiguity marker.
 */
function pickTranslation(rules, language) {
  const byLanguage = new Map()
  for (const rule of rules) {
    const code = rule.lang ?? ''
    if (byLanguage.has(code)) return 'ambiguous'
    byLanguage.set(code, rule)
  }
  return byLanguage.get(language) ?? byLanguage.get('') ?? byLanguage.get(DEFAULT_LANGUAGE) ?? rules[0]
}

/**
 * Merge one session’s layers into one entry per name.
 *
 * A name is resolved twice: the most specific layer wins it, and inside that layer
 * the file written in the prompt language wins (see {@link pickTranslation}). The
 * order matters — a user rule that shadows a shipped one is the user’s own text in
 * whatever language the user wrote, never the shipped translation of it.
 * @param {{scope: string, label: string, rank: number, rules: object[]}[]} layers - layers from the most general to the most specific.
 * @param {string} [language] - the language the prompt is injected in.
 * @returns {{entries: object[], ambiguous: Map<string, string>}} the effective rules, each carrying its layer’s `scopeLabel` and `rank`; and the names two rules of one layer claim, mapped to that layer’s scope.
 */
function merge(layers, language = DEFAULT_LANGUAGE) {
  const active = normalizeLanguage(language)
  const effective = new Map()
  const ambiguous = new Map()
  for (const layer of layers) {
    const grouped = new Map()
    for (const rule of layer.rules) {
      const held = grouped.get(rule.name)
      if (held === undefined) grouped.set(rule.name, [rule])
      else held.push(rule)
    }
    for (const [name, rules] of grouped) {
      const picked = pickTranslation(rules, active)
      if (picked === 'ambiguous') {
        effective.delete(name)
        ambiguous.set(name, layer.scope)
        continue
      }
      const held = effective.get(name)
      if (held === undefined || layer.rank > held.rank) {
        effective.set(name, { ...picked, scopeLabel: layer.label, rank: layer.rank })
        ambiguous.delete(name)
      }
    }
  }
  return { entries: [...effective.values()], ambiguous }
}

/**
 * Order entries by name, the order list results arrive in.
 * @param {object} left - one entry.
 * @param {object} right - another entry.
 * @returns {number} their order.
 */
function compareByName(left, right) {
  return left.name < right.name ? -1 : left.name > right.name ? 1 : 0
}

/**
 * Test one rule against a search query.
 * @param {object} rule - the rule to test.
 * @param {string} [query] - what to look for; empty matches everything.
 * @returns {boolean} whether the rule's name, triggers, enforcement or body contains the query.
 */
function matches(rule, query) {
  const needle = normalize(query).trim()
  if (needle.length === 0) return true
  return searchable(rule).some(text => normalize(text).includes(needle))
}

/**
 * Collect the text one rule can be found by.
 * @param {object} rule - the rule.
 * @returns {string[]} its name, its triggers, its enforcement mode and its body.
 */
function searchable(rule) {
  const triggers = Array.isArray(rule.triggers) ? rule.triggers : []
  return [rule.name ?? '', ...triggers, rule.enforcement ?? '', rule.content ?? '']
}

/**
 * Find the rules a written rule looks like: a name contained in another's.
 * Reported with the write so a duplicate is noticed while it is cheap.
 * @param {object} rule - the rule just written.
 * @param {object[]} entries - every effective rule, including the written one.
 * @returns {object[]} the look-alikes, ordered by name.
 */
function similar(rule, entries) {
  const name = normalize(rule.name)
  const hits = []
  for (const entry of entries) {
    if (entry.name === rule.name && entry.scope === rule.scope) continue
    const other = normalize(entry.name)
    if (name.length > 0 && other.length > 0 && (name.includes(other) || other.includes(name))) hits.push(entry)
  }
  return hits.sort(compareByName)
}

/**
 * Take the entries a caller asked for, or all of them.
 *
 * The ceiling always sits above: a caller narrows a listing by choice, and the
 * library stays answerable in full.
 * @param {object[]} list - the entries to take from.
 * @param {unknown} limit - how many the caller asked for; undefined takes them all.
 * @returns {object[]} the entries.
 * @throws {RuleError} with code `invalid` when the limit falls outside the positive
 * whole numbers.
 */
function take(list, limit) {
  if (limit === undefined) return list
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1) {
    throw new RuleError(CODES.invalid, '"limit" must be a positive whole number')
  }
  return list.slice(0, limit)
}

/** Rule management for one agent composition. */
export class RuleService extends Service {
  #root
  /** @type {{warn?: (message: string) => void} | undefined} */
  #logger
  /** What each write meant, for the snapshot that follows it. */
  #notes
  /** Session id to the project id its working directory maps to, learned once. */
  #projects = new Map()
  /** Session id to whether it belongs to a subagent; those sessions only read. */
  #subagents = new Map()
  /** Agent scope key to session id, learned from `agent/created` and tool calls. */
  #scopes = new WeakMap()
  /** Last rule parts handed to each scope's prompt, returned when rendering fails. */
  #texts = new WeakMap()
  /** Signature of the problems last reported, so one broken library warns once. */
  #problemSignature = ''
  /** Session key to its last rendered rule parts, reused while the library fingerprint is unchanged. */
  #index = new Map()
  /** The plugin data root that holds prompt templates, when the mount named one. */
  #templateRoot
  /** Language the prompt is injected in; it decides which translation of a rule is read. */
  #language

  /**
   * Register the service.
   * @param {import('@deepseek-ai/cordis').Context} ctx - the row's context.
   * @param {{logger?: {warn?: (message: string) => void}, notes?: {record: (text: string, paths: string | string[]) => void}, root: string, language?: string}} options - logger, the notes channel a write records into, the absolute rule root, and the prompt language.
   */
  constructor(ctx, { logger, notes, root, templateRoot, language } = {}) {
    super(ctx, SERVICE_NAME)
    this.#logger = logger
    this.#notes = notes
    this.#root = root
    // Where prompt templates live. The rule index takes its entry format and its
    // lead-in from the template the section renders, so it needs that root rather
    // than the rule root it reads documents from.
    this.#templateRoot = templateRoot
    this.#language = normalizeLanguage(language)
  }

  /**
   * The language this library reads in, for the callers that render one rule.
   * @returns {string} the prompt language.
   */
  get language() {
    return this.#language
  }

  /**
   * Render one rule as the prompt shows it, for a tool result.
   *
   * The tool layer reads what the prompt reads: the same fragment, the same
   * language, the same data root a deployment may override the fragment in. A
   * tool result that phrased an entry differently from the injected index would
   * make the model match two spellings of one rule.
   * @param {object} rule - a rule, from any layer.
   * @returns {string[]} the index lines.
   */
  renderOne(rule) {
    return entryLines({ ...rule, scopeLabel: layerOf(rule.scope)?.label ?? rule.scope }, this.#entryFormat())
  }

  /**
   * The entry line format the active prompt template declares.
   *
   * The prompt owns its own phrasing, so a rule entry is rendered from the
   * template rather than from a constant here — a deployment that rephrases the
   * index gets the same line in a tool result as in the injected prompt.
   * @returns {string} the format, empty when the template declares none.
   */
  #entryFormat(templateId = DEFAULT_PROMPT_ID) {
    return fieldOf(readTemplate({ id: templateId, root: this.#templateRoot }), 'rule.entry')
  }

  /**
   * Tell the snapshot what this write meant.
   * @param {string} text - one short line, such as `发布「部署约定」到项目`.
   * @param {string | string[]} paths - the absolute paths the write touched.
   * @returns {void}
   */
  #note(text, paths) {
    this.#notes?.record(text, paths)
  }

  /**
   * Learn which session one agent scope belongs to, so the prompt section can
   * resolve the session a model step is assembling for.
   * @param {import('@deepseek-ai/dsh-agent').Agent} agent - the live agent.
   */
  remember(agent) {
    const session = agent?.session
    if (session === undefined || session === null) return
    this.register(session)
    const scope = agent?.ctx === undefined ? undefined : scopeOf(agent.ctx)
    if (scope !== undefined) this.#scopes.set(scope, String(session.id))
  }

  /**
   * Register one session: the project its working directory names, and whether
   * it belongs to a subagent. Both come from the session header, once.
   * @param {{id: unknown, header?: {cwd?: string, origin?: string, delegationDepth?: number}}} session - the agent's session.
   */
  register(session) {
    const id = session?.id
    if (id === undefined || id === null) return
    const key = String(id)
    if (!this.#projects.has(key)) this.#projects.set(key, projectIdOf(session))
    if (!this.#subagents.has(key)) this.#subagents.set(key, isSubagent(session))
  }

  /**
   * Create one rule.
   * @param {{name: string, scope?: string, triggers?: string[], enforcement?: string, content?: string, directory?: string}} input - the rule to store, and the folder to file it in.
   * @param {string} [sessionId] - the calling session, which decides whether the project layer is available.
   * @returns {{rule: object, similar: object[], relativePath: string}} the rule as stored, the rules it looks like, and where its file sits below the rule root.
   * @throws {RuleError} with code `invalid`, `exists`, `readOnly`, `noProject` or `io`.
   */
  create(input, sessionId) {
    const scope = input?.scope ?? 'user'
    const layer = layerOf(scope)
    if (layer === undefined) {
      throw new RuleError(CODES.invalid, 'scope "' + String(scope) + '" is not a layer; use ' + WRITABLE.map(name => '"' + name + '"').join(' or '))
    }
    if (layer.readOnly === true) {
      throw new RuleError(CODES.readOnly, 'the ' + layer.label + ' layer ships inside the plugin package and cannot be written; create the rule in the ' + layerOf('user').label + ' layer, with the same name to replace that rule')
    }
    this.#assertWritable(sessionId)
    const projectId = this.#projectId(layer, sessionId)
    const fields = fieldsOfInput(input, { required: true })
    const name = requireName(fields.name)
    const directory = normalizeDirectory(input?.directory)
    const content = contentOfInput(input?.content)
    const target = rulePath({ root: this.#root, scope, projectId, name, directory })
    const listed = listRules({ root: this.#root, scopes: [{ scope, projectId }] })
    // The name is the rule's identity and stays unique across the layer, whatever
    // folder a file sits in; the path is compared as well because two different
    // names can escape to one file name — a "/" and a "-" both become "-".
    if (listed.files.some(file => file.path === target || line(file.fields?.get('name')) === name)) {
      throw new RuleError(CODES.exists, 'rule "' + name + '" already exists in the ' + layer.label + ' layer; use rule_update to change it')
    }
    const rule = { name, scope, triggers: fields.triggers, enforcement: fields.enforcement ?? DEFAULT_ENFORCEMENT, content }
    writeRule(target, rule)
    this.#note('新增规则「' + name + '」', target)
    return { rule, similar: this.#similar(rule, sessionId), relativePath: relativePath(this.#root, target) }
  }

  /**
   * Write one candidate into the pool.
   *
   * A candidate is a rule the assistant believes should apply and still awaits a
   * user instruction; it stays in `pool/`, outside every index, and governs
   * behaviour once the user publishes it.
   * @param {{name: string, triggers?: string[], enforcement?: string, content?: string, directory?: string}} input - the candidate, with the fields a rule needs and the folder to file it in.
   * @param {string} [sessionId] - the calling session.
   * @returns {{rule: object, similar: object[], relativePath: string}} the candidate as stored, the rules it looks like, and its path below the rule root.
   * @throws {RuleError} with code `invalid`, `exists`, `readOnly` or `io`.
   */
  createCandidate(input, sessionId) {
    this.#assertWritable(sessionId)
    const fields = fieldsOfInput(input, { required: true })
    const name = requireName(fields.name)
    const directory = normalizeDirectory(input?.directory)
    const content = contentOfInput(input?.content)
    const target = rulePath({ root: this.#root, scope: 'pool', name, directory })
    const pooled = listRules({ root: this.#root, scopes: [{ scope: 'pool' }] })
    if (pooled.files.some(file => file.path === target || line(file.fields?.get('name')) === name)) {
      throw new RuleError(CODES.exists, 'rule candidate "' + name + '" is already in the pool; publish or delete it first')
    }
    const rule = { name, scope: 'pool', triggers: fields.triggers, enforcement: fields.enforcement ?? DEFAULT_ENFORCEMENT, content }
    writeRule(target, rule)
    this.#note('新增候选规则「' + name + '」', target)
    return { rule: { ...rule, path: target }, similar: this.#similar(rule, sessionId), relativePath: relativePath(this.#root, target) }
  }

  /**
   * Publish one pooled candidate into the user or project layer.
   * @param {string} name - candidate name.
   * @param {{scope?: string, confirm?: unknown, directory?: string}} [input] - the destination layer, the user's confirmation, and the folder to file it in.
   * @param {string} [sessionId] - the calling session.
   * @returns {{rule: object, similar: object[], relativePath: string}} the published rule, the rules it looks like, and where its file sits below the rule root.
   * @throws {RuleError} with code `confirm`, `invalid`, `notFound`, `exists`, `readOnly`, `noProject` or `io`.
   */
  publish(name, input = {}, sessionId) {
    this.#assertWritable(sessionId)
    if (input.confirm !== true) {
      throw new RuleError(CODES.confirm, 'rule_publish needs confirm: true, and the user must have agreed to keep this candidate')
    }
    const wanted = requireName(name)
    const scope = input.scope ?? 'user'
    const layer = layerOf(scope)
    if (layer === undefined || layer.readOnly === true) {
      throw new RuleError(CODES.invalid, 'publish to the "user" or "project" layer, not "' + String(scope) + '"')
    }
    const projectId = this.#projectId(layer, sessionId)
    const poolPath = rulePath({ root: this.#root, scope: 'pool', name: wanted })
    const pooled = listRules({ root: this.#root, scopes: [{ scope: 'pool' }] })
    // A candidate may be filed in a folder of its own, so it is found by the name it
    // carries as well as by the path a root-level candidate would have.
    const file = pooled.files.find(entry => entry.path === poolPath || line(entry.fields?.get('name')) === wanted)
    if (file === undefined) {
      throw new RuleError(CODES.notFound, 'rule candidate "' + wanted + '" is not in the pool; use rule_create to add it first')
    }
    // A candidate keeps the folder it was filed in unless the call names another.
    const directory = input.directory === undefined
      ? directoryOf({ root: this.#root, scope: 'pool', path: file.path })
      : normalizeDirectory(input.directory)
    const target = rulePath({ root: this.#root, scope, projectId, name: wanted, directory })
    const existing = listRules({ root: this.#root, scopes: [{ scope, projectId }] })
    if (existing.files.some(entry => entry.path === target || line(entry.fields?.get('name')) === wanted)) {
      throw new RuleError(CODES.exists, 'rule "' + wanted + '" already exists in the ' + layer.label + ' layer; use rule_update to change it instead of publishing over it')
    }
    moveRule(file.path, target)
    this.#note('发布规则「' + wanted + '」', [file.path, target])
    const rule = { ...mapRule(file), scope, path: target }
    return { rule, similar: this.#similar(rule, sessionId), relativePath: relativePath(this.#root, target) }
  }

  /**
   * Read the pool: candidates that wait for a decision.
   * @param {string} [sessionId] - the calling session.
   * @returns {{rules: object[], problems: {path: string, reason: string}[]}} the candidates and the files left out.
   */
  poolList(sessionId) {
    const listed = listRules({ root: this.#root, scopes: [{ scope: 'pool' }] })
    const problems = listed.problems.map(problem => ({ path: relativePath(this.#root, problem.path), reason: problem.reason }))
    const rules = []
    for (const file of listed.files) {
      try {
        rules.push(mapRule(file))
      } catch (error) {
        problems.push({ path: relativePath(this.#root, file.path), reason: messageOf(error) })
      }
    }
    this.#logProblems(problems)
    return { rules, problems }
  }

  /**
   * Change one rule. Fields left out keep their current value; the body is
   * replaced whole. A rule that only exists in the plugin layer is rewritten as a
   * user rule with the same name, which then replaces the shipped one.
   *
   * The name is the rule's identity, so it changes in its own parameter: a
   * different `newName` moves the file and clears the old path away.
   * @param {string} name - the name of the rule to change.
   * @param {{newName?: string, triggers?: string[], enforcement?: string, content?: string, directory?: string}} patch - the fields to change; `directory` refiles the rule, and an empty string moves it back to the layer root.
   * @param {string} [sessionId] - the calling session.
   * @returns {{rule: object, similar: object[], relativePath: string}} the rule as stored, the rules it looks like, and where its file sits below the rule root.
   * @throws {RuleError} with code `notFound`, `ambiguous`, `invalid`, `readOnly`, `noProject` or `io`.
   */
  update(name, patch, sessionId) {
    const entry = this.#resolve(name, sessionId)
    this.#assertWritable(sessionId)
    let layer = layerOf(entry.scope)
    if (layer.readOnly === true) layer = layerOf('user')
    const projectId = this.#projectId(layer, sessionId)
    const fields = fieldsOfInput({ triggers: patch?.triggers, enforcement: patch?.enforcement }, { required: false })
    const nextName = patch?.newName === undefined ? entry.name : requireName(patch.newName)
    const rule = {
      name: nextName,
      scope: layer.scope,
      triggers: fields.triggers ?? entry.triggers,
      enforcement: fields.enforcement ?? entry.enforcement,
      content: patch?.content === undefined ? entry.content : contentOfInput(patch.content),
    }
    if (nextName !== entry.name) {
      const taken = merge(this.#load(sessionId).layers, this.#language).entries.find(candidate => candidate.name === nextName)
      if (taken !== undefined) {
        throw new RuleError(CODES.exists, 'rule "' + nextName + '" already exists at ' + relativePath(this.#root, taken.path) + '; the name identifies a rule, so pick a name that is free')
      }
    }
    const flat = rulePath({ root: this.#root, scope: layer.scope, projectId, name: nextName })
    // A rule kept in a subdirectory stays in it unless the call asks for another
    // folder: the tools own the file's name, not the folder the author filed it
    // under. A promotion from a read-only layer has no folder to keep, so it lands
    // in the layer's own directory.
    // The file is replaced where it was read: a rule the user keeps as a translation
    // stays that translation, so the language it was edited in is the one that changes.
    const sameLayer = layer.scope === entry.scope
    const target = patch?.directory === undefined
      // The folder is kept, so a translation stays a translation: the language folder is
      // part of the path, not part of the name.
      ? (sameLayer ? join(dirname(entry.path), ruleFileName(nextName)) : flat)
      : rulePath({ root: this.#root, scope: layer.scope, projectId, name: nextName, directory: patch.directory })
    writeRule(target, rule, entry.fields)
    // A rename, or the promotion of a shipped rule into the user layer, leaves the
    // previous file behind; only a layer this module owns may lose one.
    const moved = layer.scope === entry.scope && target !== entry.path
    if (moved) removeRule(entry.path)
    this.#note(moved && nextName !== entry.name
      ? '改名「' + entry.name + '」→「' + nextName + '」'
      : '更新规则「' + nextName + '」', moved ? [target, entry.path] : [target])
    return { rule, similar: this.#similar(rule, sessionId), relativePath: relativePath(this.#root, target) }
  }

  /**
   * Read one rule, including its body.
   * @param {string} name - rule name.
   * @param {string} [sessionId] - the calling session, which decides which project layer applies.
   * @returns {object} the rule.
   * @throws {RuleError} with code `notFound` or `ambiguous`.
   */
  get(name, sessionId) {
    return this.#resolve(name, sessionId)
  }

  /**
   * List the rules that apply to one session, one entry per name.
   * @param {{query?: string, scope?: string, limit?: number}} [filter] - what to match and how many to return.
   * @param {string} [sessionId] - the calling session.
   * @returns {{rules: object[], total: number, skipped: number, problems: {path: string, reason: string}[]}} the matching rules, how many matched before the limit, and the files left out of the library.
   * @throws {RuleError} with code `invalid` when the filter is unusable.
   */
  list({ query, scope, limit } = {}, sessionId) {
    if (scope === 'pool') {
      const pooled = this.poolList(sessionId)
      const candidates = pooled.rules.filter(entry => matches(entry, query)).sort(compareByName)
      return {
        rules: take(candidates, limit),
        total: candidates.length,
        skipped: pooled.problems.length,
        problems: pooled.problems,
      }
    }
    if (scope !== undefined && layerOf(scope) === undefined) {
      throw new RuleError(CODES.invalid, 'scope "' + String(scope) + '" is not a layer; use ' + LAYERS.map(layer => '"' + layer.scope + '"').join(', '))
    }
    const { layers, problems } = this.#load(sessionId)
    const visible = layers.filter(layer => scope === undefined || layer.scope === scope)
    const matched = merge(visible, this.#language).entries.filter(entry => matches(entry, query)).sort(compareByName)
    return { rules: take(matched, limit), total: matched.length, skipped: problems.length, problems }
  }

  /**
   * Delete one rule the tools may write. A rule shipped inside the package takes
   * a replacement; the shipped copy stays in place.
   * @param {string} name - rule name.
   * @param {string} [sessionId] - the calling session.
   * @returns {{rule: object}} the rule that was removed.
   * @throws {RuleError} with code `notFound`, `ambiguous`, `readOnly`, `io`.
   */
  remove(name, sessionId) {
    const entry = this.#resolve(name, sessionId)
    const layer = layerOf(entry.scope)
    if (layer.readOnly === true) {
      throw new RuleError(CODES.readOnly, 'the ' + layer.label + ' rule "' + entry.name + '" ships inside the plugin package and cannot be deleted; write a ' + layerOf('user').label + ' rule with the same name to replace it')
    }
    this.#assertWritable(sessionId)
    if (!removeRule(entry.path)) {
      throw new RuleError(CODES.notFound, 'rule "' + entry.name + '" is recorded in the ' + layer.label + ' layer but its file is gone')
    }
    this.#note('删除规则「' + entry.name + '」', entry.path)
    return { rule: entry }
  }

  /**
   * Render the rule parts for the rules that apply to one session.
   *
   * Two parts rather than one block: the bodies and the index sit in different
   * places of a prompt template, and only the caller knows where. Splitting them
   * here also keeps the "does any rule wait to be looked up" question with the
   * part that answers it.
   * @param {string} [sessionId] - the session to render for.
   * @param {{id?: string, inject?: object}} [prompt] - the prompt being served, which decides how each rule travels.
   * @returns {{bodies: string, index: string, counts: {body: number, index: number, off: number}}} the parts and how many rules took each shape.
   * @throws {RuleError} with code `io` when the library refuses the read.
   */
  blockOf(sessionId, prompt) {
    const inject = prompt?.inject
    // The phrasing belongs to the prompt's own template: a deployment that rephrases
    // the entry line or the lead-in gets it here, and editing either one is an edit
    // to this block — so both ride the cache key next to the injection settings.
    const template = readTemplate({ id: prompt?.template ?? DEFAULT_PROMPT_ID, root: this.#templateRoot })
    const entry = fieldOf(template, 'rule.entry')
    const lead = fieldOf(template, 'rules.lead')
    const key = (sessionId ?? '')
      + '\u0000' + (prompt?.id ?? DEFAULT_PROMPT_ID)
      + '\u0000' + JSON.stringify(inject ?? null)
      + '\u0000' + entry + '\u0000' + lead
    const scan = listRules({ root: this.#root, scopes: this.#scopesFor(sessionId), content: false })
    const cached = this.#index.get(key)
    if (cached !== undefined && cached.fingerprint === scan.fingerprint) return cached
    const loaded = this.#load(sessionId)
    const entries = merge(loaded.layers, this.#language).entries
    const block = {
      fingerprint: loaded.fingerprint,
      bodies: bodiesOf(entries, entry, inject),
      index: indexOf(entries, entry, lead, inject),
      counts: countsOf(entries, inject),
    }
    this.#index.set(key, block)
    return block
  }

  /**
   * Render the parts for one agent rather than one assembly.
   *
   * A tool call has an agent but no assembly, so the project layer is resolved from
   * the agent's own session: the report a deployment reads and the prompt a step
   * gets then count the same rules.
   * @param {object} [agent] - the live agent, when the caller has one.
   * @param {{id?: string, template?: string, inject?: object}} [prompt] - the prompt being reported on.
   * @returns {{bodies: string, index: string, counts: {body: number, index: number, off: number}}} the parts.
   */
  blockForAgent(agent, prompt) {
    this.remember(agent)
    return this.blockFor(agent?.ctx === undefined ? undefined : scopeOf(agent.ctx), prompt)
  }

  /**
   * Render the rule parts for one assembly. It returns a value on every call: a
   * failure here keeps the model step alive. The fallback is per scope, so a
   * session only ever falls back to text it was itself given.
   * @param {object} [scope] - the assembling scope key.
   * @param {{id?: string, inject?: object}} [prompt] - the prompt being served.
   * @returns {{bodies: string, index: string}} the parts, or this scope's last rendered parts.
   */
  blockFor(scope, prompt) {
    const empty = { bodies: '', index: '' }
    const sessionId = scope === undefined ? undefined : this.#scopes.get(scope)
    try {
      const block = this.blockOf(sessionId, prompt)
      if (scope !== undefined) this.#texts.set(scope, block)
      return block
    } catch (error) {
      this.#logger?.warn?.('token-fish: cannot render the rule index: ' + messageOf(error))
    }
    return scope === undefined ? empty : this.#texts.get(scope) ?? empty
  }

  /**
   * The layers one session resolves against, as the store wants them described.
   * @param {string | undefined} sessionId - the session; the project layer joins once one exists.
   * @returns {{scope: string, projectId?: string}[]} the scope descriptors, most general first.
   */
  #scopesFor(sessionId) {
    const projectId = sessionId === undefined ? undefined : this.#projects.get(sessionId)
    const scopes = [{ scope: 'plugin' }, { scope: 'user' }]
    if (projectId !== undefined) scopes.push({ scope: 'project', projectId })
    return scopes
  }

  /**
   * Read every layer one session sees, with the files it set aside reported.
   * A file that resists reading, parsing or mapping is left out and reported once.
   * The load is reused while the library fingerprint is unchanged.
   * @param {string | undefined} sessionId - the session; the project layer joins once one exists.
   * @returns {{fingerprint: string, layers: {scope: string, label: string, rank: number, rules: object[]}[], problems: {path: string, reason: string}[]}} the fingerprint, the layers and the files left out.
   */
  #load(sessionId) {
    const byScope = new Map(LAYERS.map(layer => [layer.scope, []]))
    const listed = listRules({ root: this.#root, scopes: this.#scopesFor(sessionId) })
    const problems = listed.problems.map(problem => ({ path: relativePath(this.#root, problem.path), reason: problem.reason }))

    for (const file of listed.files) {
      try {
        byScope.get(file.scope).push(mapRule(file))
      } catch (error) {
        problems.push({ path: relativePath(this.#root, file.path), reason: messageOf(error) })
      }
    }

    for (const [scope, rules] of byScope) {
      const seen = new Map()
      for (const rule of rules) {
        // Two files of one name in one language collide; the same name in two languages
        // is a translation, and the prompt reads one of them.
        const key = rule.name + '\u0000' + (rule.lang ?? '')
        const first = seen.get(key)
        if (first === undefined) {
          seen.set(key, rule)
          continue
        }
        problems.push({
          path: relativePath(this.#root, rule.path),
          reason: 'duplicate name "' + rule.name + '"'
            + (rule.lang === undefined ? '' : ' in ' + rule.lang)
            + ' (also ' + relativePath(this.#root, first.path) + ')',
        })
      }
    }

    this.#logProblems(problems)
    return {
      fingerprint: listed.fingerprint,
      layers: LAYERS.map(layer => ({ ...layer, rules: byScope.get(layer.scope) })),
      problems,
    }
  }

  /**
   * Report the current problem set, once per distinct set: a broken library warns
   * on the step where it breaks and stays quiet on the steps after.
   * @param {{path: string, reason: string}[]} problems - the problems of one load.
   */
  #logProblems(problems) {
    if (problems.length === 0) {
      this.#problemSignature = ''
      return
    }
    const signature = problems.map(problem => problem.path + ':' + problem.reason).join('|')
    if (signature === this.#problemSignature) return
    this.#problemSignature = signature
    const sample = problems.map(problem => problem.path + ' (' + problem.reason + ')').join('; ')
    this.#logger?.warn?.('token-fish: ' + problems.length + ' rule file(s) skipped: ' + sample)
  }

  /**
   * Find the rule one name resolves to, preferring the most specific layer.
   * @param {string} name - rule name.
   * @param {string | undefined} sessionId - the session.
   * @returns {object} the rule.
   * @throws {RuleError} with code `invalid`, `ambiguous` or `notFound`.
   */
  #resolve(name, sessionId) {
    const wanted = requireName(name)
    const { entries, ambiguous } = merge(this.#load(sessionId).layers, this.#language)
    const contested = ambiguous.get(wanted)
    if (contested !== undefined) {
      throw new RuleError(CODES.ambiguous, 'rule "' + wanted + '" is ambiguous: two ' + (layerOf(contested)?.label ?? contested) + ' rules carry that name, so both are skipped; rename one of the files')
    }
    const entry = entries.find(candidate => candidate.name === wanted)
    if (entry === undefined) {
      const known = entries.map(candidate => candidate.name).sort().join(', ')
      throw new RuleError(CODES.notFound, 'no rule named "' + wanted + '" applies here; available: ' + (known.length === 0 ? '(none)' : known))
    }
    return entry
  }

  /**
   * The project id one layer needs.
   * @param {{scope: string}} layer - the layer being written.
   * @param {string | undefined} sessionId - the session.
   * @returns {string | undefined} the id, undefined for every layer but `project`.
   * @throws {RuleError} with code `noProject` when the project layer is asked for and the directory is unknown.
   */
  #projectId(layer, sessionId) {
    if (layer.scope !== 'project') return undefined
    const id = sessionId === undefined ? undefined : this.#projects.get(sessionId)
    if (id === undefined) {
      throw new RuleError(CODES.noProject, 'this session has no working directory, so it has no project rule directory; use scope="user"')
    }
    return id
  }

  /**
   * Refuse a write from a session whose rules are read-only.
   * @param {string | undefined} sessionId - the calling session.
   * @throws {RuleError} with code `readOnly` when the session belongs to a subagent.
   */
  #assertWritable(sessionId) {
    if (sessionId !== undefined && this.#subagents.get(sessionId) === true) {
      throw new RuleError(CODES.readOnly, 'this session is a subagent and uses rules read-only; change rules from the session that started it')
    }
  }

  /**
   * Find the rules one written rule looks like, across the layers the session sees.
   * @param {object} rule - the rule just written.
   * @param {string | undefined} sessionId - the session.
   * @returns {object[]} the look-alikes.
   */
  #similar(rule, sessionId) {
    return similar(rule, merge(this.#load(sessionId).layers, this.#language).entries)
  }
}
