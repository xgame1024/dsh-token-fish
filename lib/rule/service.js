/**
 * Long-term rules for one agent composition: admission, ownership, retrieval and
 * prompt projection over the Markdown document store.
 *
 * Ownership: a session always sees the plugin layer and its user layer, and its
 * project layer only for the directory it was created in. A rule name is unique
 * within that visible set, not globally, so each project may keep its own rule on
 * the same subject.
 *
 * Admission is deliberate: the user states a long-term requirement and the rule
 * is stored; one-off instructions are carried out instead. The tools carry that
 * wording, the module only enforces the shape here — a name short enough to be a
 * file name and a whenToUse of one line.
 *
 * What a *set* of rules means lives here as well: three layers collapse to one
 * entry per name, in a stable order, and the whole set reaches the prompt.
 *
 * The pool is a directory, not a fourth layer: a candidate waits in
 * `<root>/pool`, contributes to no index and resolves for no name, until
 * `publish` renames it into the user or project layer the user chose.
 *
 * @module dsh-token-fish/rule/service
 */

import { Service } from '@deepseek-ai/cordis'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { isSubagent, projectIdOf } from '../share/project.js'
import {
  CODES,
  FIELDS,
  LAYERS,
  RuleError,
  WRITABLE,
  isValidName,
  layerOf,
  listRules,
  moveRule,
  relativePath,
  removeRule,
  rulePath,
  writeRule,
} from './store.js'

/** Name the service is registered under; also the `isolate` realm key in the preset patch. */
export const SERVICE_NAME = 'fishRules'

/** Heading of the prompt block. */
const INDEX_HEADING = '## 必须遵守的规则'

/** What the index is, where the bodies are, and the order that settles conflicts between them. */
const INDEX_INTRO =
  '以下条目是你必须遵守的规则索引：name 是规则主题，whenToUse 说明何时适用。' +
  '这些条目不是参考资料，而是对你的硬性约束——凡是与当前任务相关的条目，动手前必须先用 rule_get 读出正文并照做；' +
  '不得跳过，不得只挑合意的执行，不得等用户提醒才遵守。越靠后的条目越具体，冲突时以后者为准。'

/** How the layers settle a conflict between rules. */
const INDEX_FOOTER =
  '规则冲突时严格按序判断，低优先级不得覆盖高优先级：系统与安全约束 > 用户本次明确要求 > 项目规则 > 用户长期规则 > 插件规则。' +
  '判断不出时必须先向用户确认，不得自行取舍、变通或打折扣；系统与安全约束始终优先。'

/** Render one failure as a single line. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Collapse one stored scalar to the single line it is meant to be.
 * @param {unknown} value - the stored value.
 * @returns {string} the line, or an empty string when nothing was stored.
 */
function line(value) {
  return typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : ''
}

/**
 * Validate one rule name.
 * @param {unknown} value - candidate name.
 * @returns {string} the trimmed name.
 * @throws {RuleError} with code `invalid` when the name cannot identify a rule.
 */
function requireName(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!isValidName(text)) {
    throw new RuleError(CODES.invalid, 'rule name ' + JSON.stringify(text) + ' is unusable; give one short subject phrase such as「注释规范」, at most 120 characters, with no control characters')
  }
  return text
}

/**
 * Read a required field or reject the document.
 * @param {unknown} value - the stored value.
 * @param {string} key - the field's key, for the message.
 * @param {string} source - the file's path, for the message.
 * @returns {string} the value.
 * @throws {RuleError} with code `invalid` when the field holds no text.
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
 * @throws {RuleError} with code `invalid` when the value is neither true nor false.
 */
function requireStoredFlag(value, key, source) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (text.length === 0) return false
  if (text === 'true') return true
  if (text === 'false') return false
  throw new RuleError(CODES.invalid, 'the rule at ' + source + ' has "' + key + ': ' + text + '", which is neither true nor false')
}

/**
 * Read one required field from a call as a single line.
 * @param {string} key - the field's key, for the message.
 * @param {unknown} value - the supplied value.
 * @returns {string} the value.
 * @throws {RuleError} with code `invalid` when the value is not a non-empty string.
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
 * @throws {RuleError} with code `invalid` when the value is not a boolean.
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
 * @throws {RuleError} with code `invalid` when a supplied field is unusable.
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
    fields[field.key] = field.type === 'boolean' ? requireFlag(field.key, value) : requireText(field.key, value)
  }
  return fields
}

/**
 * Read a rule body from a call. The body is stored as given, minus the blank
 * edges that carry no meaning.
 * @param {unknown} value - the supplied body.
 * @returns {string} the body.
 * @throws {RuleError} with code `invalid` when the value is not a string.
 */
function contentOfInput(value) {
  if (value === undefined) return ''
  if (typeof value !== 'string') throw new RuleError(CODES.invalid, '"content" must be a string')
  return value.trim()
}

/**
 * Map one stored document to a rule.
 * @param {object} file - a document as the store listed it.
 * @returns {object} the rule: name, scope, path, the declared fields, its body, and the raw frontmatter.
 * @throws {RuleError} with code `invalid` when a required field holds no text.
 */
function mapRule(file) {
  const rule = { scope: file.scope, path: file.path, fields: file.fields, content: file.body }
  for (const field of FIELDS) {
    if (field.type === 'boolean') rule[field.key] = requireStoredFlag(file.fields.get(field.key), field.key, file.path)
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
 * Merge one session's layers into one entry per name.
 * @param {{scope: string, label: string, rank: number, rules: object[]}[]} layers - layers from the most general to the most specific.
 * @returns {{entries: object[], ambiguous: Map<string, string>}} the effective rules, each carrying its layer's `scopeLabel` and `rank`; and the names two rules of one layer claim, mapped to that layer's scope.
 */
function merge(layers) {
  const effective = new Map()
  const ambiguous = new Map()
  for (const layer of layers) {
    const counts = new Map()
    for (const rule of layer.rules) counts.set(rule.name, (counts.get(rule.name) ?? 0) + 1)
    for (const rule of layer.rules) {
      if (counts.get(rule.name) > 1) {
        effective.delete(rule.name)
        ambiguous.set(rule.name, layer.scope)
        continue
      }
      const held = effective.get(rule.name)
      if (held === undefined || layer.rank > held.rank) {
        effective.set(rule.name, { ...rule, scopeLabel: layer.label, rank: layer.rank })
        ambiguous.delete(rule.name)
      }
    }
  }
  return { entries: [...effective.values()], ambiguous }
}

/**
 * Order entries for the prompt: by layer, then by name, so editing one rule
 * leaves the rest of the block — and the reusable prompt prefix — unchanged.
 * @param {object} left - one entry.
 * @param {object} right - another entry.
 * @returns {number} their order.
 */
function compareForIndex(left, right) {
  return left.rank - right.rank || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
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
 * @returns {boolean} whether the rule's name, whenToUse or body contains the query.
 */
function matches(rule, query) {
  const needle = normalize(query).trim()
  if (needle.length === 0) return true
  return searchable(rule).some(text => normalize(text).includes(needle))
}

/**
 * Collect the text one rule can be found by.
 * @param {object} rule - the rule.
 * @returns {string[]} its name, whenToUse and body.
 */
function searchable(rule) {
  return [rule.name ?? '', rule.whenToUse ?? '', rule.content ?? '']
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
 * Render one rule as the lines the prompt shows: the entry line naming the
 * subject and the layer that supplies it, then one line per remaining indexed
 * field. The name doubles as the rule's identity, so it is not repeated.
 * @param {object} rule - a rule carrying its `scopeLabel`.
 * @returns {string[]} the lines.
 */
export function indexLines(rule) {
  const label = rule.scopeLabel ?? rule.scope
  const lines = ['- ' + rule.name + '【' + label + '】']
  for (const field of FIELDS) {
    if (field.indexed !== true || field.key === 'name') continue
    lines.push('  ' + field.promptLabel + '：' + rule[field.key])
  }
  return lines
}

/**
 * Whether one entry's body travels in the prompt already. A list result carries no
 * body, so an entry only has a body to render when one is known and it is not empty.
 * @param {object} rule - a rule carrying its `injectAll` flag and, when known, its body.
 * @returns {boolean} whether the body is rendered.
 */
function carriesBody(rule) {
  if (rule.injectAll !== true) return false
  return typeof rule.content === 'string' && rule.content.trim().length > 0
}

/**
 * Render one rule as the lines the prompt shows for it: its index lines, and for a
 * rule marked `injectAll` the body itself.
 *
 * The body is indented under its entry, so the two stay one item: the lines above
 * say what the rule is for, these say what it says. That is the whole point of the
 * flag — the model follows the rule without spending a `rule_get` on it first.
 * @param {object} rule - a rule carrying its `scopeLabel`.
 * @returns {string[]} the lines.
 */
function promptLines(rule) {
  const lines = indexLines(rule)
  if (!carriesBody(rule)) return lines
  const body = rule.content.trim()
  // Blank lines stay blank: indenting them would leave trailing whitespace in the prompt.
  for (const text of body.split('\n')) lines.push(text.trim().length === 0 ? '' : '  ' + text)
  return lines
}

/**
 * Render the prompt block for one session's library.
 *
 * The block has no length budget: every effective rule is in it, whole. That is a
 * deliberate choice — an entry the budget hid was a rule the model silently did not
 * know about, which is worse than a long prompt.
 * @param {object[]} entries - effective entries for the session.
 * @returns {string} the block, or an empty string when no rule applies.
 */
function renderIndex(entries) {
  if (entries.length === 0) return ''
  return indexBlock(entries)
}

/**
 * Assemble the block from every effective entry.
 *
 * It reads as two parts: the rules whose bodies travel in the block come first, so
 * what the model must follow to the letter is in front of anything it might have to
 * look up, whatever layer supplies one. The index — what it is and which rules are
 * behind it — follows, in layer order, most general first. Within each part the
 * order is the same, so editing one rule leaves the rest of the block unchanged.
 *
 * The index lead-in belongs to that second part alone: with no rule left to look up
 * there is nothing to explain, so the block is just the injected bodies and the
 * conflict order they are judged by.
 * @param {object[]} entries - every effective rule, in any order.
 * @returns {string} the block.
 */
function indexBlock(entries) {
  const injected = entries.filter(entry => entry.injectAll === true).sort(compareForIndex).flatMap(promptLines)
  const indexed = entries.filter(entry => entry.injectAll !== true).sort(compareForIndex).flatMap(promptLines)
  const blocks = [INDEX_HEADING]
  if (injected.length > 0) blocks.push(injected.join('\n'))
  if (indexed.length > 0) blocks.push(INDEX_INTRO)
  if (indexed.length > 0) blocks.push(indexed.join('\n'))
  blocks.push(INDEX_FOOTER)
  return blocks.join('\n\n')
}

/**
 * Take the entries a caller asked for, or all of them.
 *
 * There is no ceiling above: a caller may narrow a listing because it wants fewer,
 * never because the library is too big to answer honestly.
 * @param {object[]} list - the entries to take from.
 * @param {unknown} limit - how many the caller asked for; undefined takes them all.
 * @returns {object[]} the entries.
 * @throws {RuleError} with code `invalid` when the limit is not a positive whole number.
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
  /** Last index handed to each scope's prompt, returned when rendering fails. */
  #texts = new WeakMap()
  /** Signature of the problems last reported, so one broken library warns once. */
  #problemSignature = ''
  /** Session key to its last rendered index block, reused while the library fingerprint is unchanged. */
  #index = new Map()

  /**
   * Register the service.
   * @param {import('@deepseek-ai/cordis').Context} ctx - the row's context.
   * @param {{logger?: {warn?: (message: string) => void}, notes?: {record: (text: string, paths: string | string[]) => void}, root: string}} options - logger, the notes channel a write records into, and the absolute rule root.
   */
  constructor(ctx, { logger, notes, root } = {}) {
    super(ctx, SERVICE_NAME)
    this.#logger = logger
    this.#notes = notes
    this.#root = root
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
   * @param {{name: string, scope?: string, whenToUse?: string, injectAll?: boolean, content?: string}} input - the rule to store.
   * @param {string} [sessionId] - the calling session, which decides whether the project layer is available.
   * @returns {{rule: object, similar: object[]}} the rule as stored, and the rules it looks like.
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
    const content = contentOfInput(input?.content)
    const target = rulePath({ root: this.#root, scope, projectId, name })
    const listed = listRules({ root: this.#root, scopes: [{ scope, projectId }] })
    // Two different names can escape to one file name — a "/" and a "-" both become
    // "-" — so the path decides the collision, not the name alone.
    if (listed.files.some(file => file.path === target || line(file.fields?.get('name')) === name)) {
      throw new RuleError(CODES.exists, 'rule "' + name + '" already exists in the ' + layer.label + ' layer; use rule_update to change it')
    }
    const rule = { name, scope, whenToUse: fields.whenToUse, injectAll: fields.injectAll === true, content }
    writeRule(target, rule)
    this.#note('新增规则「' + name + '」', target)
    return { rule, similar: this.#similar(rule, sessionId) }
  }

  /**
   * Write one candidate into the pool.
   *
   * A candidate is a rule the assistant believes should apply but has no
   * instruction for; it waits in `pool/` and reaches no index, so nothing in it
   * governs behaviour until the user publishes it.
   * @param {{name: string, whenToUse?: string, injectAll?: boolean, content?: string}} input - the candidate, with the fields a rule needs.
   * @param {string} [sessionId] - the calling session.
   * @returns {{rule: object, similar: object[], relativePath: string}} the candidate as stored, the rules it looks like, and its path below the rule root.
   * @throws {RuleError} with code `invalid`, `exists`, `readOnly` or `io`.
   */
  createCandidate(input, sessionId) {
    this.#assertWritable(sessionId)
    const fields = fieldsOfInput(input, { required: true })
    const name = requireName(fields.name)
    const content = contentOfInput(input?.content)
    const target = rulePath({ root: this.#root, scope: 'pool', name })
    const pooled = listRules({ root: this.#root, scopes: [{ scope: 'pool' }] })
    if (pooled.files.some(file => file.path === target || line(file.fields?.get('name')) === name)) {
      throw new RuleError(CODES.exists, 'rule candidate "' + name + '" is already in the pool; publish or delete it first')
    }
    const rule = { name, scope: 'pool', whenToUse: fields.whenToUse, injectAll: fields.injectAll === true, content }
    writeRule(target, rule)
    this.#note('新增候选规则「' + name + '」', target)
    return { rule: { ...rule, path: target }, similar: this.#similar(rule, sessionId), relativePath: relativePath(this.#root, target) }
  }

  /**
   * Publish one pooled candidate into the user or project layer.
   * @param {string} name - candidate name.
   * @param {{scope?: string, confirm?: unknown}} [input] - the destination layer and the user's confirmation.
   * @param {string} [sessionId] - the calling session.
   * @returns {{rule: object, similar: object[]}} the published rule and the rules it looks like.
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
    const file = pooled.files.find(entry => entry.path === poolPath)
    if (file === undefined) {
      throw new RuleError(CODES.notFound, 'rule candidate "' + wanted + '" is not in the pool; use rule_create to add it first')
    }
    const target = rulePath({ root: this.#root, scope, projectId, name: wanted })
    const existing = listRules({ root: this.#root, scopes: [{ scope, projectId }] })
    if (existing.files.some(entry => entry.path === target || line(entry.fields?.get('name')) === wanted)) {
      throw new RuleError(CODES.exists, 'rule "' + wanted + '" already exists in the ' + layer.label + ' layer; use rule_update to change it instead of publishing over it')
    }
    moveRule(poolPath, target)
    this.#note('发布规则「' + wanted + '」', [poolPath, target])
    const rule = { ...mapRule(file), scope, path: target }
    return { rule, similar: this.#similar(rule, sessionId) }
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
   * different `newName` moves the file and leaves nothing at the old one.
   * @param {string} name - the name of the rule to change.
   * @param {{newName?: string, whenToUse?: string, injectAll?: boolean, content?: string}} patch - the fields to change.
   * @param {string} [sessionId] - the calling session.
   * @returns {{rule: object, similar: object[]}} the rule as stored, and the rules it looks like.
   * @throws {RuleError} with code `notFound`, `ambiguous`, `invalid`, `readOnly`, `noProject` or `io`.
   */
  update(name, patch, sessionId) {
    const entry = this.#resolve(name, sessionId)
    this.#assertWritable(sessionId)
    let layer = layerOf(entry.scope)
    if (layer.readOnly === true) layer = layerOf('user')
    const projectId = this.#projectId(layer, sessionId)
    const fields = fieldsOfInput({ whenToUse: patch?.whenToUse, injectAll: patch?.injectAll }, { required: false })
    const nextName = patch?.newName === undefined ? entry.name : requireName(patch.newName)
    const rule = {
      name: nextName,
      scope: layer.scope,
      whenToUse: fields.whenToUse ?? entry.whenToUse,
      injectAll: fields.injectAll ?? (entry.injectAll === true),
      content: patch?.content === undefined ? entry.content : contentOfInput(patch.content),
    }
    const target = rulePath({ root: this.#root, scope: layer.scope, projectId, name: nextName })
    writeRule(target, rule, entry.fields)
    // A rename, or the promotion of a shipped rule into the user layer, leaves the
    // previous file behind; only a layer this module owns may lose one.
    const moved = layer.scope === entry.scope && target !== entry.path
    if (moved) removeRule(entry.path)
    this.#note(moved && nextName !== entry.name
      ? '改名「' + entry.name + '」→「' + nextName + '」'
      : '更新规则「' + nextName + '」', moved ? [target, entry.path] : [target])
    return { rule, similar: this.#similar(rule, sessionId) }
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
    const matched = merge(visible).entries.filter(entry => matches(entry, query)).sort(compareByName)
    return { rules: take(matched, limit), total: matched.length, skipped: problems.length, problems }
  }

  /**
   * Delete one rule the tools may write. A rule shipped inside the package can
   * only be replaced, not removed.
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
   * Render the index block for the rules that apply to one session.
   * @param {string} [sessionId] - the session to render for.
   * @returns {string} the block, or an empty string when no rule applies or the index is off.
   * @throws {RuleError} with code `io` when the library cannot be read.
   */
  renderIndex(sessionId) {
    const key = sessionId ?? ''
    const scan = listRules({ root: this.#root, scopes: this.#scopesFor(sessionId), content: false })
    const cached = this.#index.get(key)
    if (cached !== undefined && cached.fingerprint === scan.fingerprint) return cached.text
    const loaded = this.#load(sessionId)
    const text = renderIndex(merge(loaded.layers).entries)
    this.#index.set(key, { fingerprint: loaded.fingerprint, text })
    return text
  }

  /**
   * Render the prompt text for one assembly. Never throws: a failure here would
   * otherwise fail the model step. The fallback is per scope, so a session only
   * ever falls back to text it was itself given.
   * @param {object} [scope] - the assembling scope key.
   * @returns {string} the index block, or this scope's last rendered block.
   */
  promptFor(scope) {
    const sessionId = scope === undefined ? undefined : this.#scopes.get(scope)
    try {
      const text = this.renderIndex(sessionId)
      if (scope !== undefined) this.#texts.set(scope, text)
      return text
    } catch (error) {
      this.#logger?.warn?.('token-fish: cannot render the rule index: ' + messageOf(error))
    }
    return scope === undefined ? '' : this.#texts.get(scope) ?? ''
  }

  /**
   * The layers one session resolves against, as the store wants them described.
   * @param {string | undefined} sessionId - the session; without one, no project layer participates.
   * @returns {{scope: string, projectId?: string}[]} the scope descriptors, most general first.
   */
  #scopesFor(sessionId) {
    const projectId = sessionId === undefined ? undefined : this.#projects.get(sessionId)
    const scopes = [{ scope: 'plugin' }, { scope: 'user' }]
    if (projectId !== undefined) scopes.push({ scope: 'project', projectId })
    return scopes
  }

  /**
   * Read every layer one session sees, with the files it could not use reported.
   * A file that cannot be read, parsed or mapped is left out and reported once.
   * The load is reused while the library fingerprint is unchanged.
   * @param {string | undefined} sessionId - the session; without one, no project layer participates.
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
        const first = seen.get(rule.name)
        if (first === undefined) {
          seen.set(rule.name, rule)
          continue
        }
        problems.push({
          path: relativePath(this.#root, rule.path),
          reason: 'duplicate name "' + rule.name + '" (also ' + relativePath(this.#root, first.path) + ')',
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
   * on the step it breaks, not on every step after.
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
    const { entries, ambiguous } = merge(this.#load(sessionId).layers)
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
   * @throws {RuleError} with code `noProject` when the project layer is asked for without a working directory.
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
    return similar(rule, merge(this.#load(sessionId).layers).entries)
  }
}
