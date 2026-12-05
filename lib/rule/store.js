/**
 * The rule document store: where rule files live, how they are read, and how a
 * complete document is written back without a partial file ever landing.
 *
 * Paths are ownership, not identity:
 * - `<root>/user/<name>.md` is user memory;
 * - `<root>/projects/<projectId>/<name>.md` is project memory;
 * - the plugin layer is the package's own `rules/` directory, read-only.
 *
 * A file carries the declared fields in its frontmatter; scope and project are
 * derived from the directory it is found in, never from its contents. Reading
 * reports what it could not read instead of deciding what a problem means.
 *
 * @module dsh-token-fish/rule/store
 */

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse, serialize } from '../share/frontmatter.js'

/** Longest accepted rule name, in code points. */
const NAME_MAX_LENGTH = 120

/** Control characters, which no name may carry: they break logs and file names alike. */
const CONTROL = /[\u0000-\u001F\u007F]/u

/** Characters no path segment may hold on any platform this module runs on. */
const UNSAFE_IN_FILE_NAME = /[<>:"/\\|?*\u0000-\u001F]/gu

/** Stems Windows refuses even though they are legal file names elsewhere. */
const RESERVED_FILE_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/iu

/** Rule files carry this suffix; everything before it is the name's file form. */
const SUFFIX = '.md'

/** Rules published inside this package; read-only at runtime. */
const PACKAGE_DIR = fileURLToPath(new URL('../../rules/', import.meta.url))

/**
 * The fields one rule carries beyond its name, in the order they are written.
 *
 * An `indexed` field reaches the prompt: the first one labels the entry, the rest
 * follow as `label：value` lines, and a `required` field must hold a value. A
 * `boolean` field is a flag: it is written as `true` when it is on, left out when
 * it is off, and it never adds a line to the index entry itself.
 */
export const FIELDS = [
  {
    key: 'name',
    required: true,
    indexed: true,
    description: 'The rule subject: one short noun phrase such as「注释规范」or「任务规范」. It is the entry line of the prompt index and the name of the rule file; the detail belongs in content.',
  },
  {
    key: 'whenToUse',
    required: true,
    indexed: true,
    promptLabel: '何时适用',
    description: 'When the rule applies, in one sentence.',
  },
  {
    key: 'injectAll',
    type: 'boolean',
    description:
      'Optional, off by default. Set it to true to put the rule body itself into the system prompt on every step, instead of only its index entry. ' +
      'Use it for a rule that must be read word for word; the body then travels in the prompt on every step, and a rule already in the prompt needs no rule_get.',
  },
]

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
    label: '插件',
    rank: 0,
    readOnly: true,
    description: 'Rules published inside the plugin package. Read-only at runtime.',
  },
  {
    scope: 'user',
    label: '用户',
    rank: 1,
    readOnly: false,
    description: 'Rules written through the tools; they apply to every session.',
  },
  {
    scope: 'project',
    label: '项目',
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
 * and what its file is named after. It is free text rather than an identifier,
 * so that「注释规范」can be the name of the thing it governs.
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
 * The name itself is never rewritten — the index and the tools always show what
 * the author wrote. Only the path is escaped, and only for the characters no
 * path segment may hold.
 * @param {string} name - the rule name.
 * @returns {string} a safe file-name stem, without the suffix.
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
 * @throws {RuleError} with code `noProject` for a project layer without a project id, or `invalid` for an unknown scope.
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
 * The file one rule name is stored in.
 * @param {{root: string, scope: string, projectId?: string, name: string}} input - rule root, layer and name.
 * @returns {string} the absolute file path.
 * @throws {RuleError} when the name cannot name a file, or the layer has no directory.
 */
export function rulePath({ root, scope, projectId, name }) {
  if (!isValidName(name)) {
    throw new RuleError(CODES.invalid, 'unsafe rule name ' + JSON.stringify(name))
  }
  return join(ruleDirectory({ root, scope, projectId }), fileNameFor(name) + SUFFIX)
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
 * The rule file names one directory holds.
 *
 * The directory is listed on every call: a directory's own mtime is not a reliable
 * "an entry appeared" signal on every platform, and one `readdir» per layer is not
 * worth a cache that can go stale.
 * @param {string} dir - directory to list.
 * @returns {string[]} the names worth reading, ordered.
 * @throws {RuleError} with code `io» when the directory exists but cannot be read.
 */
function namesIn(dir) {
  let dirents
  try {
    dirents = readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw new RuleError(CODES.io, 'cannot list directory ' + dir + ': ' + messageOf(error))
  }
  return dirents
    .filter(dirent => dirent.isFile() && dirent.name.endsWith(SUFFIX) && !dirent.name.startsWith('.'))
    .map(dirent => dirent.name)
    .sort()
}

/**
 * Read the rule documents in the given layers.
 *
 * The «fingerprint» identifies the state that produced the listing. It is built
 * from each file's own mtime and size — not from its parsed content — so a caller
 * that only wants to know "has anything changed" can ask with «content: false»
 * and pay one «stat» per file, no reads and no parsing. The prompt index is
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
      names = namesIn(dir)
    } catch (error) {
      problems.push({ path: dir ?? root, reason: messageOf(error) })
      continue
    }

    for (const fileName of names) {
      const path = join(dir, fileName)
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
        files.push({ path, scope: entry.scope, projectId: entry.projectId, frame })
        continue
      }
      try {
        const parsed = parse(readFileSync(path, 'utf8'))
        files.push({
          path,
          scope: entry.scope,
          projectId: entry.projectId,
          frame,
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
 * body. Frontmatter keys this module does not know about are carried through
 * after the ones it writes. The bytes are staged and renamed, so a reader never
 * sees a half file.
 * @param {string} path - absolute file path.
 * @param {object} rule - rule with the declared fields, its flags, and a body.
 * @param {Map<string, string | string[]>} [previous] - the fields already in the file.
 * @throws {RuleError} with code `io` when the write fails.
 */
export function writeRule(path, rule, previous) {
  const fields = new Map()
  for (const field of FIELDS) {
    const value = rule[field.key]
    // A flag is written only when it is on: a file that does not carry the key reads back as off,
    // and a key left out keeps the frontmatter to what the rule actually declares.
    if (field.type === 'boolean') {
      if (value === true) fields.set(field.key, 'true')
      continue
    }
    if (typeof value === 'string' && value.length > 0) fields.set(field.key, value)
  }
  if (previous !== undefined) {
    for (const [key, value] of previous) {
      if (FIELDS.some(field => field.key === key)) continue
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
 * @throws {RuleError} with code `io` when the file exists but cannot be deleted.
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
