/**
 * The rule document store: where rule files live, how they are read, and how a
 * complete document is written back whole.
 *
 * Paths carry ownership; the fields carry identity:
 * - `<root>/user/<name>.md` is user memory;
 * - `<root>/projects/<projectId>/<name>.md` is project memory;
 * - the plugin layer is the package's own `rules/` directory, read-only.
 *
 * A file carries the declared fields in its frontmatter; scope and project are
 * derived from the directory it is found in, and its contents describe the rule
 * alone. Reading reports the files it left out and leaves the meaning to the caller.
 *
 * @module dsh-token-fish/rule/store
 */

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse, serialize } from '../share/frontmatter.js'
import { LANGUAGES } from '../share/i18n.js'

/** Longest accepted rule name, in code points. */
const NAME_MAX_LENGTH = 120

/** Control characters, kept out of every name: they break logs and file names alike. */
const CONTROL = /[\u0000-\u001F\u007F]/u

/** Characters kept out of every path segment on each platform this module runs on. */
const UNSAFE_IN_FILE_NAME = /[<>:"/\\|?*\u0000-\u001F]/gu

/** Characters kept out of one directory segment; unlike a rule name, a folder has no escaped form, so they are reported instead of rewritten. */
const UNSAFE_IN_SEGMENT = /[<>:"|?*\u0000-\u001F]/u

/** Stems Windows refuses even though they are legal file names elsewhere. */
const RESERVED_FILE_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/iu

/** Rule files carry this suffix; everything before it is the name's file form. */
const SUFFIX = '.md'

/**
 * Read the language one rule file is written in.
 *
 * A translation is told apart by its folder: `<layer>/<name>.md` is the rule as its
 * author wrote it, and `<layer>/<lang>/<name>.md` is that same rule in another
 * language. A folder below that is the usual filing directory, so
 * `<lang>/safety/<name>.md` is the safety rule in that language — the language sits
 * closest to the layer, and everything under it keeps its ordinary meaning.
 * @param {string} nestedName - the path of the file relative to its layer directory, with forward slashes.
 * @returns {string | undefined} the language code, or undefined for a file outside a language folder.
 */
export function languageIn(nestedName) {
  // A nested name is joined with the platform separator below the layer directory, so
  // both separators are accepted here rather than the listing being rewritten.
  const segments = String(nestedName).split(/[\\/]+/u)
  if (segments.length < 2) return undefined
  const code = segments[0].toLowerCase()
  return LANGUAGES.includes(code) ? code : undefined
}

/**
 * Render the file name one rule occupies inside its folder.
 * @param {string} name - the rule name.
 * @returns {string} the file name, suffix included.
 */
export function ruleFileName(name) {
  return fileNameFor(name) + SUFFIX
}

/**
 * How many levels below a layer directory rule files are still looked for.
 *
 * A depth ceiling keeps a deliberately nested library readable while ruling out
 * an accidental crawl through a deep or linked tree.
 */
const MAX_DEPTH = 6

/** Rules published inside this package; read-only at runtime. */
const PACKAGE_DIR = fileURLToPath(new URL('../../rules/', import.meta.url))

/**
 * The enforcement modes a rule may declare, from the binding ones to the merely
 * informative.
 *
 * A rule says two things beyond its subject: which situations it governs, and how
 * binding it is there. The trigger is a list, because one rule usually governs
 * several situations and a single sentence forced them into a compound the model
 * had to unpack; the mode is one of these four, because "always follow this" and
 * "ask before doing this" are different instructions and a rule that stays silent
 * which one it is leaves the model to guess.
 */
export const ENFORCEMENTS = [
  { key: 'must', label: '强制', description: '必须遵守：硬约束，没有例外，做不到就是错误。' },
  { key: 'approval', label: '授权', description: '默认不做：越界或执行高风险动作前，必须先取得用户明确授权并说明影响。' },
  { key: 'should', label: '建议', description: '默认照做：有充分理由时可以偏离，偏离必须说明理由。' },
  { key: 'info', label: '参考', description: '仅作背景与判断依据，不构成操作约束。' },
]

/** The keys an `enforcement` field may hold, in declaration order. */
export const ENFORCEMENT_KEYS = ENFORCEMENTS.map(entry => entry.key)

/** What a rule enforces when its frontmatter stays silent: a rule binds by default, and a declaration sets another mode. */
export const DEFAULT_ENFORCEMENT = 'must'

/**
 * Find one enforcement mode by its key.
 * @param {unknown} key - the declared key.
 * @returns {{key: string, label: string, description: string} | undefined} the mode, or undefined when the key falls outside the declared set.
 */
export function enforcementOf(key) {
  return ENFORCEMENTS.find(entry => entry.key === key)
}

/**
 * The fields one rule carries beyond its name, in the order they are written.
 *
 * An `indexed` field reaches the prompt: the first one labels the entry, the rest
 * follow as `key: value` lines carrying the file's own wording, and a `required` field must hold a value. A
 * `boolean` field is a flag: it is written as `true` when it is on, left out when
 * it is off, and it leaves the index entry's own lines untouched. A `list` field
 * holds one entry per line; a `choice` field holds one of its `choices` and falls
 * back to `fallback` when the file stays silent.
 */
export const FIELDS = [
  {
    key: 'name',
    required: true,
    indexed: true,
    description: 'The rule subject: a short ASCII slug such as "memory-usage" or "task-policy". It is the entry line of the prompt index, the identity the tools address, and the name of the rule file; the human-readable detail belongs in content.',
  },
  {
    key: 'triggers',
    type: 'list',
    required: true,
    indexed: true,
    description:
      'The situations this rule governs, one short sentence per line: what the agent is doing, what the user asked for, or where it is working. ' +
      'The rule applies whenever one of them matches, so name situations rather than restating the subject; give at least one.',
  },
  {
    key: 'enforcement',
    type: 'choice',
    choices: ENFORCEMENT_KEYS,
    fallback: DEFAULT_ENFORCEMENT,
    indexed: true,
    description:
      'How binding the rule is where its triggers match. One of ' +
      ENFORCEMENTS.map(entry => '"' + entry.key + '"（' + entry.description + '）').join('、') +
      '. Defaults to "' + DEFAULT_ENFORCEMENT + '"; declare a weaker mode when the rule is advice rather than law.',
  },
]

/**
 * Fields this module has retired.
 *
 * `injectAll` is gone: whether a body travels in the prompt is now decided by the
 * layer that supplies the rule, which spares the author a flag to remember. A file
 * that still carries the key loses it the next time the rule is written through
 * the tools, which is also how an older rule file gets cleaned up.
 */
export const RETIRED_FIELDS = ['injectAll', 'whenToUse']

/** Stable failure codes the tool layer reports; the shape follows the memory module. */
export const CODES = {
  invalid: 'RULE_INVALID',
  exists: 'RULE_EXISTS',
  notFound: 'RULE_NOT_FOUND',
  ambiguous: 'RULE_AMBIGUOUS',
  readOnly: 'RULE_READ_ONLY',
  noProject: 'RULE_NO_PROJECT',
  io: 'RULE_IO',
  confirm: 'RULE_CONFIRM',
}

/** One rule failure with a stable code the tool layer can report. */
export class RuleError extends Error {
  /**
   * @param {string} code - one of {@link CODES}.
   * @param {string} message - actionable, model-facing text.
   */
  constructor(code, message) {
    super(message)
    this.name = 'RuleError'
    this.code = code
  }
}

/**
 * The three layers, from the most general to the most specific.
 *
 * This order is the prompt order, and the precedence order read backwards: a rule
 * in a later layer replaces one with the same name from an earlier layer. The label
 * is what an index entry shows, and the rank is what settles a collision.
 */
export const LAYERS = [
  {
    scope: 'plugin',
    label: 'plugin',
    rank: 0,
    readOnly: true,
    description: 'Rules published inside the plugin package. Read-only at runtime.',
  },
  {
    scope: 'user',
    label: 'user',
    rank: 1,
    readOnly: false,
    description: 'Rules written through the tools; they apply to every session.',
  },
  {
    scope: 'project',
    label: 'project',
    rank: 2,
    readOnly: false,
    description: 'Rules written through the tools for one working directory.',
  },
]

/** The scopes a tool may write to. */
export const WRITABLE = LAYERS.filter(layer => !layer.readOnly).map(layer => layer.scope)

/**
 * Find one layer by its scope.
 * @param {string} scope - the layer's scope.
 * @returns {object | undefined} the layer.
 */
export function layerOf(scope) {
  return LAYERS.find(layer => layer.scope === scope)
}

/**
 * Test one candidate rule name.
 *
 * A name is the rule's identity: what the tools address, what the index shows,
 * and what its file is named after. It is free text, so that "memory-usage" can
 * be the name of the thing it governs.
 * @param {unknown} name - candidate name.
 * @returns {boolean} whether the name may name a rule.
 */
export function isValidName(name) {
  if (typeof name !== 'string') return false
  const flat = name.trim()
  if (flat.length === 0) return false
  if ([...flat].length > NAME_MAX_LENGTH) return false
  return !CONTROL.test(flat)
}

/**
 * Render one rule name as the file name that carries it.
 *
 * The name itself always survives intact — the index and the tools show exactly
 * what the author wrote. Only the path is escaped, and only for the characters
 * every path segment keeps out.
 * @param {string} name - the rule name.
 * @returns {string} a safe file-name stem, free of the suffix.
 */
export function fileNameFor(name) {
  const flat = String(name)
    .normalize('NFC')
    .replace(UNSAFE_IN_FILE_NAME, '-')
    .replace(/^[. ]+/u, '')
    .replace(/[. ]+$/u, '')
  const stem = [...flat].slice(0, NAME_MAX_LENGTH).join('').trim()
  const safe = stem.length === 0 ? 'rule' : stem
  return RESERVED_FILE_NAME.test(safe) ? safe + '_' : safe
}

/**
 * Render one failure as a single line safe for a log or a problem entry.
 * @param {unknown} error - thrown value.
 * @returns {string} its message.
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * The directory holding one layer's documents.
 * @param {{root: string, scope: string, projectId?: string}} input - rule root and layer.
 * @returns {string} the absolute directory.
 * @throws {RuleError} with code `noProject` for a project layer missing a project id, or `invalid` for an unknown scope.
 */
export function ruleDirectory({ root, scope, projectId }) {
  if (scope === 'pool') return join(root, 'pool')
  if (scope === 'plugin') return PACKAGE_DIR
  if (scope === 'user') return join(root, 'user')
  if (scope === 'project') {
    if (typeof projectId !== 'string' || projectId.length === 0) {
      throw new RuleError(CODES.noProject, 'this session has no working directory, so it has no project rule directory; use scope="user"')
    }
    return join(root, 'projects', projectId)
  }
  throw new RuleError(CODES.invalid, 'rule: unknown scope ' + String(scope))
}

/**
 * Normalise one subdirectory request into the segments below a layer directory.
 *
 * A folder decides where a rule file sits and nothing else: the rule name stays
 * the identity, unique across the layer, so two folders can never hold two rules
 * of the same name. What the request may say is therefore narrow on purpose — a
 * relative path within the scanned tree, no `..`, no absolute path, no hidden
 * segment (a dot folder is skipped by the scan, so a rule filed there would never
 * load), and no folder the platform cannot create.
 *
 * @param {unknown} value - the requested folder: `safety`, `team/safety`, or empty for the layer root.
 * @returns {string} the normalised folder with forward slashes, empty at the layer root.
 * @throws {RuleError} with code `invalid` when the folder leaves the tree or names what the platform refuses.
 */
export function normalizeDirectory(value) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') {
    throw new RuleError(CODES.invalid, '"directory" must be a string such as "safety" or "team/safety"')
  }
  const text = value.trim().replace(/\\/gu, '/')
  if (text.length === 0 || text === '/') return ''
  if (text.startsWith('/') || /^[A-Za-z]:/u.test(text)) {
    throw new RuleError(CODES.invalid, '"directory" is a folder below the layer directory, so it must be relative: ' + JSON.stringify(value))
  }
  const segments = text.split('/').filter(segment => segment.length > 0)
  if (segments.length > MAX_DEPTH) {
    throw new RuleError(CODES.invalid, '"directory" nests ' + segments.length + ' levels deep; keep it within ' + MAX_DEPTH + ' so the rule stays inside the scanned tree')
  }
  const kept = []
  for (const segment of segments) {
    const raw = segment.normalize('NFC')
    // Checked before the trailing dots are trimmed, which would eat both of them.
    if (raw === '.' || raw === '..') {
      throw new RuleError(CODES.invalid, '"directory" must not step out of the layer: ' + JSON.stringify(value))
    }
    const flat = raw.replace(/[. ]+$/u, '')
    if (flat.length === 0) {
      throw new RuleError(CODES.invalid, '"directory" has an unusable folder name ' + JSON.stringify(segment))
    }
    if (flat.startsWith('.')) {
      throw new RuleError(CODES.invalid, '"directory" must not start with "." (a dot folder is skipped by the rule scan, so a rule filed there would never apply): ' + JSON.stringify(flat))
    }
    if (UNSAFE_IN_SEGMENT.test(flat)) {
      throw new RuleError(CODES.invalid, '"directory" folder name ' + JSON.stringify(flat) + ' holds a character a folder name cannot: <>:"|?* and control characters')
    }
    if (RESERVED_FILE_NAME.test(flat)) {
      throw new RuleError(CODES.invalid, '"directory" folder name ' + JSON.stringify(flat) + ' is reserved by the platform')
    }
    if ([...flat].length > NAME_MAX_LENGTH) {
      throw new RuleError(CODES.invalid, '"directory" folder name ' + JSON.stringify(flat) + ' is longer than ' + NAME_MAX_LENGTH + ' characters')
    }
    kept.push(flat)
  }
  return kept.join('/')
}

/**
 * The folder one stored rule file sits in, relative to its layer directory.
 * @param {{root: string, scope: string, projectId?: string, path: string}} input - rule root, layer and the absolute file path.
 * @returns {string} the folder with forward slashes, empty at the layer root.
 */
export function directoryOf({ root, scope, projectId, path }) {
  const nested = relative(ruleDirectory({ root, scope, projectId }), dirname(path)).split(sep).join('/')
  return nested === '.' || nested === '' ? '' : nested
}

/**
 * The file one rule name is stored in.
 * @param {{root: string, scope: string, projectId?: string, name: string, directory?: string}} input - rule root, layer, name, and the folder to file it in.
 * @returns {string} the absolute file path.
 * @throws {RuleError} when the name or the folder is unusable, or the layer lacks a directory.
 */
export function rulePath({ root, scope, projectId, name, directory }) {
  if (!isValidName(name)) {
    throw new RuleError(CODES.invalid, 'unsafe rule name ' + JSON.stringify(name))
  }
  const folder = normalizeDirectory(directory)
  const segments = folder === '' ? [] : folder.split('/')
  return join(ruleDirectory({ root, scope, projectId }), ...segments, ruleFileName(name))
}

/**
 * Render one path relative to the rule root, with forward slashes.
 * @param {string} root - rule root.
 * @param {string} path - absolute path.
 * @returns {string} the relative path, suitable for model-facing output.
 */
export function relativePath(root, path) {
  return relative(root, path).split(sep).join('/')
}

/**
 * The rule files one directory holds, subdirectories included.
 *
 * Nesting is an organising convenience for whoever keeps the library by hand: a
 * `safety/` folder may hold the safety rules, and files may sit anywhere below
 * the layer directory. The path never changes what a rule *is* — the layer it is
 * found in decides ownership and precedence, its frontmatter decides its name —
 * so a nested file is read exactly like a flat one.
 *
 * The walk is bounded, skips hidden entries at every level and never follows a
 * symbolic link, so a link back up the tree cannot turn it into a loop. Each
 * directory is listed on every call: its own mtime proves unreliable as an "an
 * entry appeared" signal on some platforms, and one `readdir` per directory costs
 * less than a cache that can go stale.
 *
 * @param {string} dir - directory to list.
 * @param {number} [depth] - how many levels below the layer directory this call sits.
 * @param {{path: string, reason: string}[]} [problems] - collector for subdirectories that refuse the read.
 * @returns {string[]} the paths worth reading, relative to `dir`, ordered.
 * @throws {RuleError} with code `io` when the layer directory itself exists but refuses the read.
 */
function namesIn(dir, depth = 0, problems = []) {
  let dirents
  try {
    dirents = readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    // One unreadable folder costs its own rules, not the whole layer's.
    if (depth > 0) {
      problems.push({ path: dir, reason: 'cannot list subdirectory (' + messageOf(error) + ')' })
      return []
    }
    throw new RuleError(CODES.io, 'cannot list directory ' + dir + ': ' + messageOf(error))
  }
  const found = []
  for (const dirent of dirents) {
    if (dirent.name.startsWith('.')) continue
    if (dirent.isDirectory()) {
      if (depth >= MAX_DEPTH) continue
      for (const nested of namesIn(join(dir, dirent.name), depth + 1, problems)) {
        found.push(join(dirent.name, nested))
      }
      continue
    }
    if (dirent.isFile() && dirent.name.endsWith(SUFFIX)) found.push(dirent.name)
  }
  return found.sort()
}

/**
 * Read the rule documents in the given layers.
 *
 * The «fingerprint» identifies the state that produced the listing. It is built
 * from each file's own mtime and size, so a caller that wants only to know "has
 * anything changed" can ask with «content: false», pay one «stat» per file, and
 * skip the reads and the parsing. The prompt index is
 * refreshed that way; tool queries read the files every time.
 *
 * @param {{root: string, scopes: {scope: string, projectId?: string}[], content?: boolean}} input - rule root, layers, and whether to read the documents.
 * @returns {{files: object[], problems: {path: string, reason: string}[], fingerprint: string}} the documents (fields and body only when «content» is true), the files left out, and the state fingerprint.
 */
export function listRules({ root, scopes, content = true }) {
  const files = []
  const problems = []
  const frames = []

  for (const entry of scopes) {
    let dir
    let names
    try {
      dir = ruleDirectory({ root, scope: entry.scope, projectId: entry.projectId })
      names = namesIn(dir, 0, problems)
    } catch (error) {
      problems.push({ path: dir ?? root, reason: messageOf(error) })
      continue
    }

    for (const nestedName of names) {
      const path = join(dir, nestedName)
      let stat
      try {
        stat = statSync(path)
      } catch (error) {
        problems.push({ path, reason: 'cannot read file (' + messageOf(error) + ')' })
        continue
      }
      const frame = stat.mtimeMs + ':' + stat.size
      frames.push(path + '@' + frame)
      if (content !== true) {
        files.push({ path, scope: entry.scope, projectId: entry.projectId, frame, lang: languageIn(nestedName) })
        continue
      }
      try {
        const parsed = parse(readFileSync(path, 'utf8'))
        files.push({
          path,
          scope: entry.scope,
          projectId: entry.projectId,
          frame,
          lang: languageIn(nestedName),
          fields: parsed.fields,
          body: parsed.body,
        })
      } catch (error) {
        problems.push({ path, reason: messageOf(error) })
      }
    }
  }

  return {
    files,
    problems,
    fingerprint: [scopes.map(scope => scope.scope + ':' + (scope.projectId ?? '')).join(','), frames.join(';')].join('|'),
  }
}

/**
 * Write one complete document: declared fields in order, a blank line, then the
 * body. Frontmatter keys this module leaves unknown are carried through
 * after the ones it writes. The bytes are staged and renamed, so every reader
 * sees a whole file.
 * @param {string} path - absolute file path.
 * @param {object} rule - rule with the declared fields, its flags, and a body.
 * @param {Map<string, string | string[]>} [previous] - the fields already in the file.
 * @throws {RuleError} with code `io` when the write fails.
 */
export function writeRule(path, rule, previous) {
  const fields = new Map()
  for (const field of FIELDS) {
    const value = rule[field.key]
    // A flag is written only when it is on: a file that omits the key reads back as off,
    // and a key left out keeps the frontmatter to what the rule actually declares.
    if (field.type === 'boolean') {
      if (value === true) fields.set(field.key, 'true')
      continue
    }
    // A list is written as a block list, one item per line; an empty list leaves
    // the key out, which reads back as an empty value the same way an absent scalar does.
    if (Array.isArray(value)) {
      const items = value.filter(item => typeof item === 'string' && item.length > 0)
      if (items.length > 0) fields.set(field.key, items)
      continue
    }
    if (typeof value === 'string' && value.length > 0) fields.set(field.key, value)
  }
  if (previous !== undefined) {
    for (const [key, value] of previous) {
      if (FIELDS.some(field => field.key === key)) continue
      if (RETIRED_FIELDS.includes(key)) continue
      fields.set(key, value)
    }
  }
  const text = serialize(fields, rule.content)
  mkdirSync(dirname(path), { recursive: true })
  const staging = path + '.' + process.pid + '.' + Date.now().toString(36) + '.tmp'
  try {
    writeFileSync(staging, text, 'utf8')
    renameSync(staging, path)
  } catch (error) {
    try {
      rmSync(staging, { force: true })
    } catch {
      // The staging file is best-effort cleanup; the original error is the one that matters.
    }
    throw new RuleError(CODES.io, 'cannot write ' + path + ': ' + messageOf(error))
  }
}

/**
 * Move one document out of the pool into a writable layer.
 * @param {string} from - absolute source path.
 * @param {string} to - absolute destination path.
 * @throws {RuleError} with code `io` when the move fails; the source is left untouched.
 */
export function moveRule(from, to) {
  mkdirSync(dirname(to), { recursive: true })
  try {
    renameSync(from, to)
  } catch (error) {
    throw new RuleError(CODES.io, 'cannot publish ' + from + ' to ' + to + ': ' + messageOf(error))
  }
}

/**
 * Delete one document.
 * @param {string} path - absolute file path.
 * @returns {boolean} whether a file was removed.
 * @throws {RuleError} with code `io` when the file exists but refuses deletion.
 */
export function removeRule(path) {
  try {
    rmSync(path)
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw new RuleError(CODES.io, 'cannot remove ' + path + ': ' + messageOf(error))
  }
  return true
}
