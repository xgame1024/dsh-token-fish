/**
 * The tmp gate: a draft that would land in the product tree, and any delete
 * inside the tmp directory, wait for the human instead of resting on the
 * model having read the convention.
 *
 * One listener on tools/pre-execute carries both rules. Each delegates first and
 * only turns a downstream allow into ask (or deny when configured), so a denial
 * from another policy stays a denial and the gate only ever narrows; an ask with
 * a missing answerer fails closed, which is the outcome the convention wants.
 *
 * The write rule is deliberately narrow: a call is held only when the
 * destination sits outside the tmp directory, the file name looks like a
 * draft, and every directory on the way lies outside a product tree.
 * fetch_users.ts under src/ is a source file; fetch_logs.bat in the workspace
 * root is the stray this rule exists for. Holding a source edit would train the
 * user to click through prompts, which is how a gate stops being one.
 *
 * The delete rule covers what only a copy elsewhere recovers: the tmp directory
 * sits outside git, so removing it loses content that a manual copy restores.
 *
 * The report stays outside the gate. It lists what is still on disk, because a
 * file that slipped past the gate (a run_code body writing through fs, for
 * instance) is then still in sight, and the question "delete this?" gets asked
 * while the answer is still cheap. It is read on request (see {@link inspectTmp})
 * and stays off the step context: a report that re-renders on its own costs more
 * bytes than it earns.
 *
 * @module dsh-token-fish/gate/tmp
 */

import { readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, normalize, resolve, sep } from 'node:path'

import { bare, fragmentsOf, skipWrappers, textsOf, tokensOf } from '../../share/shell.js'

/** Tools whose calls carry a destination the gate can read. */
export const DEFAULT_TMP_TOOLS = ['write', 'edit', 'multi_edit', 'pwsh', 'bash', 'terminal_send']

/** File names that mark a draft rather than a deliverable. */
export const DEFAULT_TMP_PATTERNS = [
  '.tmp-*', 'tmp*', '_tmp_*', '*.tmp', '*.bak', '*.orig', '*~',
  '*.patch', '*.diff', '*_probe', '*_probe.*', '*_test_out.*',
  'fetch_*', 'query_*', '*.log',
]

/** Directory names that mark a product tree: a draft-looking name below one is a source file. */
export const DEFAULT_PRODUCT_SEGMENTS = [
  'src', 'source', 'lib', 'libs', 'app', 'apps', 'pkg', 'packages', 'test', 'tests', 'spec',
  'docs', 'doc', 'assets', 'res', 'resources', 'config', 'configs', 'scripts', 'tools', 'tool',
  'editor', 'runtime', 'include', 'inc', 'public', 'static', 'templates', 'locale', 'locales',
  'openspec',
]

/** Programs that write a file. */
const WRITE_PROGRAMS = new Set([
  'out-file', 'set-content', 'add-content', 'ac', 'sc', 'tee-object', 'tee', 'export-csv',
  'export-clixml', 'new-item', 'ni', 'copy-item', 'copy', 'cp', 'move-item', 'move', 'mv',
  'xcopy', 'robocopy', 'install-file', 'touch', 'mkdir', 'md',
])

/** Programs that delete a file, whichever platform taught the caller the name. */
const DELETE_PROGRAMS = new Set([
  'rm', 'rmdir', 'del', 'erase', 'rd', 'remove-item', 'ri', 'rimraf', 'unlink', 'srm', 'clear-content',
])

/** Flags that name the destination of a write program. */
const PATH_FLAGS = new Set([
  '-path', '-literalpath', '-filepath', '-file-path', '-destination', '-outfile', '-out-file', '-target', '-output',
])

/** A shell redirection and the target it writes to. */
const REDIRECT = /(?:^|[\s;&|(])\d?>>?\s*("[^"]*"|'[^']*'|[^\s;&|)<>]+)/gu

/** A workspace-root file whose name marks a deliverable rather than a draft. */
const ROOT_DELIVERABLE = /\.(?:md|txt|ya?ml|json|toml|lock|ini|cfg)$/iu

/** How long one tmp report is reused, in milliseconds. */
const REPORT_TTL = 5000

/** Most files one directory walk counts. */
const WALK_LIMIT = 4000

/** The report cache, keyed by workspace root. */
const REPORT_CACHE = new Map()

/**
 * Turn one file-name glob into a matcher: a star is any run of characters but a
 * separator, a question mark is one character, everything else is literal.
 * @param {string} pattern - one configured glob.
 * @returns {RegExp} the matcher.
 */
function matcherOf(pattern) {
  let out = '^'
  for (const character of pattern) {
    if (character === '*') out += '[^\\/]*'
    else if (character === '?') out += '[^\\/]'
    else out += character.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  }
  return new RegExp(out + '$', 'iu')
}

/**
 * Lower-case and flatten one path, so two spellings of the same place compare
 * equal on the platform the call runs on.
 * @param {string} path - one absolute path.
 * @returns {string} the comparable form.
 */
function flatten(path) {
  const normalized = normalize(path)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

/**
 * Whether one path sits at or below another.
 * @param {string} child - a flattened candidate.
 * @param {string} parent - a flattened parent.
 * @returns {boolean} true when the candidate is inside the parent.
 */
function insidePath(child, parent) {
  if (typeof parent !== 'string' || parent === '') return false
  if (child === parent) return true
  return child.startsWith(parent.endsWith(sep) ? parent : parent + sep)
}

/**
 * Resolve one candidate destination to an absolute path.
 * @param {unknown} candidate - one raw string from a call.
 * @param {string} root - the workspace root.
 * @returns {string|undefined} the absolute path, or undefined for a string of another kind.
 */
function absoluteOf(candidate, root) {
  if (typeof candidate !== 'string') return undefined
  const text = candidate.trim().replace(/^["'`]+/, '').replace(/["'`]+$/, '')
  if (text === '' || text.length > 400) return undefined
  if (text.startsWith('-') || text.startsWith('$') || text.startsWith('%') || text.startsWith('&')) return undefined
  if (text.startsWith('~')) return undefined
  return isAbsolute(text) ? normalize(text) : resolve(root, text)
}

/**
 * The target of every redirection in one fragment.
 * @param {string} fragment - one shell fragment.
 * @returns {string[]} the destinations written to.
 */
function redirectTargets(fragment) {
  const out = []
  for (const match of fragment.matchAll(REDIRECT)) {
    const raw = bare(match[1])
    if (raw === '' || raw.startsWith('&')) continue
    out.push(raw)
  }
  return out
}

/**
 * The paths one write or delete program is pointed at.
 * @param {string[]} tokens - one fragment's tokens.
 * @param {'write'|'delete'} kind - which set of programs to recognise.
 * @returns {string[]} the paths the program names.
 */
function programTargets(tokens, kind) {
  const start = skipWrappers(tokens)
  if (start >= tokens.length) return []
  const program = tokens[start].toLowerCase()
  const programs = kind === 'write' ? WRITE_PROGRAMS : DELETE_PROGRAMS
  if (programs.has(program) === false) return []
  const out = []
  const args = tokens.slice(start + 1)
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]
    if (PATH_FLAGS.has(token.toLowerCase())) {
      const next = args[index + 1]
      if (next !== undefined) {
        out.push(next)
        index += 1
      }
      continue
    }
    if (token.startsWith('-')) continue
    if (/^\/[a-z]$/iu.test(token)) continue
    out.push(token)
  }
  return out
}

/**
 * The destinations one call writes to.
 * @param {string} tool - the lower-cased tool name.
 * @param {unknown} args - the call's arguments.
 * @returns {string[]} the candidate destinations.
 */
function destinationsOf(tool, args) {
  if (tool === 'write' || tool === 'edit' || tool === 'multi_edit' || tool === 'notebook_edit') {
    const out = []
    if (typeof args?.file_path === 'string') out.push(args.file_path)
    if (typeof args?.path === 'string') out.push(args.path)
    if (Array.isArray(args?.edits)) {
      for (const one of args.edits) if (typeof one?.file_path === 'string') out.push(one.file_path)
    }
    return out
  }
  const out = []
  for (const text of textsOf(args, [], 0)) {
    for (const fragment of fragmentsOf(text)) {
      for (const target of redirectTargets(fragment)) out.push(target)
      for (const target of programTargets(tokensOf(fragment), 'write')) out.push(target)
    }
  }
  return out
}

/**
 * The paths one call deletes.
 * @param {unknown} args - the call's arguments.
 * @returns {string[]} the candidate victims.
 */
function deletionsOf(args) {
  const out = []
  for (const text of textsOf(args, [], 0)) {
    for (const fragment of fragmentsOf(text)) {
      for (const target of programTargets(tokensOf(fragment), 'delete')) out.push(target)
    }
  }
  return out
}

/**
 * Compile the rule once per workspace root.
 * @param {{root: string, tools: string[], patterns: string[], productSegments: string[], mode: string}} tmp - the resolved options.
 * @param {string} root - the workspace root.
 * @param {string} [dataRoot] - this plugin's data directory, clear of the draft area.
 * @returns {object} the compiled rule.
 */
export function prepareTmp(tmp, root, dataRoot) {
  return {
    root,
    tmpRootFlat: flatten(resolve(root, tmp.root)),
    dataRootFlat: typeof dataRoot === 'string' && dataRoot !== '' ? flatten(dataRoot) : undefined,
    tempRootFlat: flatten(tmpdir()),
    tools: new Set(tmp.tools.map(entry => entry.toLowerCase())),
    matchers: tmp.patterns.map(matcherOf),
    productSegments: new Set(tmp.productSegments.map(entry => entry.toLowerCase())),
    mode: tmp.mode,
  }
}

/**
 * Judge one destination against the tmp convention.
 * @param {unknown} candidate - one raw destination.
 * @param {object} rule - the compiled rule.
 * @returns {string|undefined} the absolute path that needs a decision, if any.
 */
export function judgeCandidate(candidate, rule) {
  const absolute = absoluteOf(candidate, rule.root)
  if (absolute === undefined) return undefined
  const flat = flatten(absolute)
  if (insidePath(flat, rule.tmpRootFlat)) return undefined
  if (insidePath(flat, rule.dataRootFlat)) return undefined
  if (insidePath(flat, rule.tempRootFlat)) return undefined
  if (flat.includes(sep + 'node_modules' + sep)) return undefined
  if (flat.includes(sep + '.git' + sep) || flat.endsWith(sep + '.git')) return undefined
  const segments = flat.split(/[\\/]+/u).filter(segment => segment !== '')
  const base = segments[segments.length - 1]
  if (base === undefined) return undefined
  if (rule.matchers.some(match => match.test(base)) === false) return undefined
  const directories = segments.slice(0, -1)
  if (directories.some(directory => rule.productSegments.has(directory))) return undefined
  return absolute
}

/**
 * The first destination one call would write that needs a decision.
 * @param {string} name - the tool name.
 * @param {unknown} args - the parsed arguments.
 * @param {object} rule - the compiled rule.
 * @returns {{path: string, candidate: string}|undefined} the write found, if any.
 */
export function findTmpWrite(name, args, rule) {
  const tool = String(name ?? '').toLowerCase()
  if (rule.tools.has(tool) === false) return undefined
  for (const candidate of destinationsOf(tool, args)) {
    const hit = judgeCandidate(candidate, rule)
    if (hit !== undefined) return { path: hit, candidate: String(candidate).trim() }
  }
  return undefined
}

/**
 * The first delete inside the tmp directory that one call would run.
 * @param {string} name - the tool name.
 * @param {unknown} args - the parsed arguments.
 * @param {object} rule - the compiled rule.
 * @returns {{path: string, candidate: string}|undefined} the delete found, if any.
 */
export function findTmpDelete(name, args, rule) {
  const tool = String(name ?? '').toLowerCase()
  if (rule.tools.has(tool) === false) return undefined
  for (const candidate of deletionsOf(args)) {
    const absolute = absoluteOf(candidate, rule.root)
    if (absolute === undefined) continue
    if (insidePath(flatten(absolute), rule.tmpRootFlat) === false) continue
    return { path: absolute, candidate: String(candidate).trim() }
  }
  return undefined
}

/**
 * Build the decision for one held write.
 * @param {string} path - the absolute destination.
 * @param {object} rule - the compiled rule.
 * @returns {object} the decision the waterfall returns.
 */
function holdWrite(path, rule) {
  const where = '.fish/<任务>/（单号或 yyyymmdd + 简短英文）'
  const reason = 'this call writes ' + path + ', which is a temporary artefact outside the tmp directory; it belongs under ' + where
  if (rule.mode === 'deny') {
    return { kind: 'deny', reason: reason + ' — write it into .fish/<task>/scripts|logs|shots|tmp and call again' }
  }
  return {
    kind: 'ask',
    reason,
    displayReason: {
      en: 'Write ' + path + '? Temporary files belong under .fish/<task>/ (task number or yyyymmdd, then a short English slug). Approve to keep it where it is.',
      zh: '要写 ' + path + ' 吗？临时产物应该放在 .fish/<任务>/ 下（单号或 yyyymmdd + 简短英文）。同意就按原位置写。',
    },
  }
}

/**
 * Build the decision for one held delete.
 * @param {string} path - the absolute victim.
 * @returns {object} the decision the waterfall returns.
 */
function holdDelete(path) {
  return {
    kind: 'ask',
    reason: 'this call deletes ' + path + ', which is not in git and cannot be restored',
    displayReason: {
      en: 'Delete ' + path + '? Its content is not in git: once removed it cannot be checked out again. Read the list first, then decide.',
      zh: '要删除 ' + path + ' 吗？这些内容没有纳入 git，删掉就找不回来了。先看清单再决定。',
    },
  }
}

/**
 * Install the tmp gate on the mounting plugin.
 * @param {import('@deepseek-ai/cordis').Context} ctx - the plugin context.
 * @param {{logger?: object, dataRoot?: string, tmp: object}} options - the resolved options.
 * @returns {(() => void)|undefined} the disposer, or undefined when the gate is off.
 */
export function installTmpGate(ctx, options) {
  const { tmp, logger, dataRoot } = options
  if (tmp.enabled === false) return undefined
  const compiled = new Map()
  const ruleFor = root => {
    const cached = compiled.get(root)
    if (cached !== undefined) return cached
    const rule = prepareTmp(tmp, root, dataRoot)
    compiled.set(root, rule)
    return rule
  }
  return ctx.effect(() => ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = await next()
    // Delegated first: a denial from another policy is final and stays final.
    if (decision.kind !== 'allow') return decision
    const cwd = exec?.agent?.session?.header?.cwd
    const root = typeof cwd === 'string' && cwd.trim() !== '' ? resolve(cwd) : resolve(process.cwd())
    const rule = ruleFor(root)

    const write = findTmpWrite(exec.name, exec.arguments, rule)
    if (write !== undefined) {
      logger?.info?.('token-fish: tmp write held: ' + write.candidate)
      return holdWrite(write.path, rule)
    }
    if (tmp.guardDelete !== false) {
      const removing = findTmpDelete(exec.name, exec.arguments, rule)
      if (removing !== undefined) {
        logger?.info?.('token-fish: tmp delete held: ' + removing.candidate)
        return holdDelete(removing.path)
      }
    }
    return decision
  }), 'token-fish.tmpGate()')
}

/**
 * Read what the tmp convention has accumulated.
 *
 * Read on request alone. A step-context report is emitted again as
 * a whole runtime reminder the moment any byte of it moves, and its bytes move on
 * their own: one write anywhere under the tmp root changes a size, a count and an
 * mtime, and one file more rewrites a line. A session that produces drafts for a
 * living therefore re-emitted a fresh multi-kilobyte reminder every couple of
 * steps, and every copy stayed in the history for the rest of the session. On
 * request a report that stays unread costs zero bytes, and the one moment it earns
 * its bytes — deciding what to delete — is a moment the model reaches for a tool.
 *
 * @param {string} root - the workspace root.
 * @param {object} tmp - the resolved options.
 * @returns {{directories: {path: string, files: number, bytes: number, modified: string}[], strays: string[]}} the directories under the tmp root and the stray drafts at the workspace root.
 */
export function inspectTmp(root, tmp) {
  if (typeof root !== 'string' || root === '') return { directories: [], strays: [] }
  const cached = REPORT_CACHE.get(root)
  const now = Date.now()
  if (cached !== undefined && now - cached.at < REPORT_TTL) return cached.value
  const value = buildInspection(root, tmp)
  REPORT_CACHE.set(root, { at: now, value })
  return value
}

/**
 * Render one inspection for the model.
 *
 * An empty inspection still says so: a tool that answers with silence reads as a
 * failed call, and the question "is the tmp area clean?" deserves a yes.
 * @param {{directories: {path: string, files: number, bytes: number, modified: string}[], strays: string[]}} inspection - one inspection.
 * @returns {string} the report text.
 */
export function renderTmpReport(inspection) {
  const { directories, strays } = inspection
  if (directories.length === 0 && strays.length === 0) {
    return '临时产物巡检：临时区里没有待清理的目录，工作区根目录也没有散落的草稿。'
  }
  const out = ['## 临时产物巡检']
  for (const one of directories) {
    out.push('- ' + one.path + ' · ' + one.files + ' 文件 · ' + megabytes(one.bytes) + ' · ' + one.modified)
  }
  if (strays.length > 0) {
    out.push('- 根目录散落草稿：' + strays.join('、'))
    out.push('这些本该在 .fish/<任务>/ 下：搬进去，或者问用户是否删除。')
  }
  if (directories.length > 0) {
    out.push('收尾时问一句是否删除；删除前先干跑清单核对，逐条处理。')
  }
  return out.join('\n')
}

/**
 * Read the directories once and turn them into data.
 * @param {string} root - the workspace root.
 * @param {object} tmp - the resolved options.
 * @returns {{directories: {path: string, files: number, bytes: number, modified: string}[], strays: string[]}} the inspection.
 */
function buildInspection(root, tmp) {
  const tmpRoot = resolve(root, tmp.root)
  const matchers = tmp.patterns.map(matcherOf)
  const directories = []
  for (const entry of listOf(tmpRoot)) {
    if (entry.isDirectory() === false) continue
    const seen = measure(resolve(tmpRoot, entry.name))
    directories.push({
      path: tmp.root + '/' + entry.name,
      files: seen.files,
      bytes: seen.bytes,
      modified: stamp(seen.modified),
    })
  }
  const strays = []
  for (const entry of listOf(root)) {
    if (entry.isFile() === false) continue
    if (ROOT_DELIVERABLE.test(entry.name)) continue
    if (matchers.some(match => match.test(entry.name)) === false) continue
    strays.push(entry.name)
  }
  return { directories, strays }
}

/**
 * One directory's entries, or an empty list when it is absent or unreadable.
 * @param {string} directory - absolute path.
 * @returns {import('node:fs').Dirent[]} the entries.
 */
function listOf(directory) {
  try {
    return readdirSync(directory, { withFileTypes: true })
  } catch {
    return []
  }
}

/**
 * Count one directory tree, bounded so a huge tree stays inside one step.
 * @param {string} directory - absolute path.
 * @returns {{files: number, bytes: number, modified: number}} the totals and the newest write.
 */
function measure(directory) {
  const seen = { files: 0, bytes: 0, modified: 0 }
  const queue = [directory]
  while (queue.length > 0 && seen.files < WALK_LIMIT) {
    const current = queue.pop()
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = resolve(current, entry.name)
      if (entry.isDirectory()) {
        queue.push(full)
        continue
      }
      if (entry.isFile() === false) continue
      try {
        const stats = statSync(full)
        seen.files += 1
        seen.bytes += stats.size
        if (stats.mtimeMs > seen.modified) seen.modified = stats.mtimeMs
      } catch {
        // A file that vanished mid-walk is skipped.
      }
    }
  }
  return seen
}

/**
 * Render a byte count for a human.
 * @param {number} bytes - the size.
 * @returns {string} the rendered size.
 */
function megabytes(bytes) {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB'
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB'
}

/**
 * Render when one write happened, as a fixed local stamp.
 *
 * A relative age would move on its own between two steps that leave the tree as it
 * was, and every move re-emits the whole report as a fresh runtime reminder. A
 * stamp depends only on the mtime it describes, so an untouched tree renders the
 * same bytes at zero cost.
 * @param {number} at - the epoch milliseconds, or 0 for an empty tree.
 * @returns {string} the rendered stamp, or an em dash for an empty tree.
 */
function stamp(at) {
  if (at === 0) return '—'
  const when = new Date(at)
  const pad = (value) => String(value).padStart(2, '0')
  return pad(when.getMonth() + 1) + '-' + pad(when.getDate()) + ' ' + pad(when.getHours()) + ':' + pad(when.getMinutes())
}
