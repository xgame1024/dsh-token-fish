/**
 * Auto-commit for the data directory.
 *
 * The plugin owns the repository: it initialises it on first mount and commits
 * the changes that land. Everything is plain git — the same
 * commands a person would type, run on the data root. Tool code lives in this
 * package, so a user gets the history without maintaining anything.
 *
 * The subject is what the writers said each change meant (see ./notes.js); a
 * change no writer explained still commits, described by its change counts.
 *
 * @module dsh-token-fish/user/repository
 */

import { execFile } from 'node:child_process'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

/** Strings whose presence in a changed file stops the whole batch. */
const SECRET_PATTERNS = ['-----BEGIN', 'sk-', 'token=', 'password=', 'api_key']

/** The ignore rules the repository needs; missing ones are appended. */
const GITIGNORE = ['*.log', '.tmp/', 'Thumbs.db', '.DS_Store']

/** Path lines one commit body shows before the rest is counted in one line. */
/**
 * Render one size limit for a warning line.
 * @param {number} kb - the limit in kilobytes.
 * @returns {string} the limit, in megabytes once it is large enough to read that way.
 */
function formatSize(kb) {
  return kb >= 1024 ? Math.round(kb / 1024) + ' MB' : kb + ' KB'
}

/** Consecutive failures before the backoff waits. */
const FAILURES_BEFORE_BACKOFF = 3

/** How long the backoff waits before the next attempt. */
const QUIET_MS = 60_000

const MAX_BUFFER = 8 * 1024 * 1024

/**
 * Run one git command against the repository.
 * @param {string} root - the repository root.
 * @param {string[]} args - git arguments.
 * @returns {Promise<string>} stdout.
 */
function runGit(root, args) {
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', root, ...args], { maxBuffer: MAX_BUFFER, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        error.message = (stderr || error.message).trim()
        reject(error)
        return
      }
      resolve(stdout)
    })
  })
}

/**
 * Read the working tree state as change entries.
 * @param {string} root - the repository root.
 * @returns {Promise<{code: string, path: string}[]>} one entry per changed path.
 */
async function changes(root) {
  const raw = await runGit(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
  const chunks = raw.split('\0').filter(chunk => chunk.length > 0)
  const entries = []
  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index]
    const code = chunk.slice(0, 2)
    const path = chunk.slice(3)
    if (code[0] === 'R' || code[0] === 'C') index += 1
    entries.push({ code, path })
  }
  return entries
}

/**
 * Name the top-level directory a path belongs to.
 * @param {string} path - repository-relative path.
 * @returns {string} the scope name.
 */
function scopeOf(path) {
  const cut = path.indexOf('/')
  return cut === -1 ? 'config' : path.slice(0, cut)
}

/**
 * Describe one change in one word.
 * @param {string} code - the two-letter porcelain status.
 * @returns {'新增' | '修改' | '删除'} the change kind.
 */
function kindOf(code) {
  if (code === '??' || code.includes('A')) return '新增'
  if (code.includes('D')) return '删除'
  return '修改'
}

/**
 * Summarize a group of entries as counts, in the order 新增 · 修改 · 删除.
 * @param {{code: string}[]} entries - the group.
 * @returns {string} the summary.
 */
function summarize(entries) {
  const counts = { 新增: 0, 修改: 0, 删除: 0 }
  for (const entry of entries) counts[kindOf(entry.code)] += 1
  return Object.entries(counts).filter(([, count]) => count > 0).map(([kind, count]) => kind + ' ' + count).join(' · ')
}

/**
 * Render one path relative to the repository root, with forward slashes.
 * @param {string} root - the repository root.
 * @param {string} path - an absolute path, which may sit outside the root.
 * @returns {string} the repository-relative path.
 */
function relativeOf(root, path) {
  return relative(root, path).split(sep).join('/')
}

/**
 * Test whether one note covers one changed path.
 *
 * A note may name a directory — publishing a skill bundle is a rename of a whole
 * folder — so the test walks segment boundaries rather than characters: a path
 * that merely starts the same way ("a.md" and "a.md.bak") does not match.
 * @param {string} notePath - the repository-relative path a note named.
 * @param {string} entryPath - the repository-relative path git reported.
 * @returns {boolean} whether the note describes this change.
 */
function covers(notePath, entryPath) {
  return entryPath === notePath
    || entryPath.startsWith(notePath + '/')
    || notePath.startsWith(entryPath + '/')
}

/**
 * The notes that explain one scope's batch.
 * @param {{text: string, paths: string[]}[]} notes - the notes taken for this run, paths already repository-relative.
 * @param {{path: string}[]} list - the changes of one scope.
 * @returns {string[]} the texts that named one of those paths.
 */
function textsFor(notes, list) {
  const texts = []
  for (const note of notes) {
    if (note.paths.some(notePath => list.some(entry => covers(notePath, entry.path)))) texts.push(note.text)
  }
  return texts
}

/**
 * Describe one scope's batch: what the writers said happened, or the change
 * counts when nothing was recorded.
 * @param {{code: string}[]} list - the changes of one scope.
 * @param {string[]} texts - the notes that named one of those paths.
 * @returns {string} the description, ready to follow `chore(scope): `.
 */
function describe(list, texts) {
  const unique = [...new Set(texts)]
  if (unique.length === 0) return summarize(list)
  return unique.join(' · ')
}

/**
 * Render one scope's paths as the commit body, saying so when there are more of
 * them than the body shows.
 * @param {{code: string, path: string}[]} list - the changes of one scope.
 * @returns {string} the body text.
 */
function bodyOf(list) {
  return list.map(entry => kindOf(entry.code) + ' ' + entry.path).join('\n')
}

/** Commits the changes of one data directory as they land. */
export class Repository {
  #root
  #logger
  #notes
  #maxFileKB
  #maxFiles
  #queue = []
  #draining = false
  #failures = 0
  #quietUntil = 0
  #ready = false

  /**
   * @param {{root: string, logger?: object, notes?: {take: () => {text: string, paths: string[]}[]}, maxFileKB: number, maxFiles: number}} options - the data directory, the commit settings, and the notes the writers recorded.
   */
  constructor({ root, logger, notes, maxFileKB, maxFiles }) {
    this.#root = root
    this.#logger = logger
    this.#notes = notes
    this.#maxFileKB = maxFileKB
    this.#maxFiles = maxFiles
  }


  /**
   * Prepare the repository: verify git, create the repository, complete the
   * ignore rules. A host without git leaves the schedule idle.
   * @returns {Promise<boolean>} whether snapshots can run.
   */
  async prepare() {
    try {
      await runGit(this.#root, ['--version'])
    } catch {
      this.#warn('git is unavailable, snapshots stay off')
      return false
    }
    if (existsSync(join(this.#root, '.git')) === false) await this.#create()
    await this.#configure()
    this.#writeIgnore()
    this.#ready = true
    return true
  }

  /**
   * Ask for a commit. Requests join a queue that one consumer drains, so a call
   * made while a run is in flight waits its turn instead of racing the index.
   * A reason already waiting keeps its single place: every run collects the whole
   * working tree, so two identical requests would repeat the same work.
   * @param {string} [reason] - why this run happened, for the log.
   */
  request(reason = 'change') {
    if (this.#ready === false) return
    if (this.#queue.includes(reason) === false) this.#queue.push(reason)
    if (this.#draining === false) void this.#drain()
  }

  /** Drain the queue, one run at a time. */
  async #drain() {
    this.#draining = true
    try {
      while (this.#queue.length > 0) {
        const reason = this.#queue.shift()
        if (Date.now() < this.#quietUntil) continue
        await this.#run(reason)
      }
    } finally {
      this.#draining = false
    }
  }

  /**
   * Commit the pending changes, one commit per top-level directory.
   * @param {string} reason - why this run happened, for the log.
   * @returns {Promise<void>}
   */
  async #run(reason) {
    try {
      const entries = await changes(this.#root)
      if (entries.length === 0) return
      if (entries.length > this.#maxFiles) {
        this.#warn('skipped ' + entries.length + ' paths: over maxFiles ' + this.#maxFiles)
        return
      }
      const blocked = []
      for (const entry of entries) {
        const verdict = this.#inspect(entry)
        if (verdict !== undefined) blocked.push(entry.path + ' (' + verdict + ')')
      }
      if (blocked.length > 0) {
        this.#warn('skipped the batch: ' + blocked.join(', '))
        return
      }
      const groups = new Map()
      for (const entry of entries) {
        const scope = scopeOf(entry.path)
        if (groups.has(scope) === false) groups.set(scope, [])
        groups.get(scope).push(entry)
      }
      // Taken once the batch is going to commit: a refused batch keeps its notes,
      // and its changes are still in the tree for the next run.
      const notes = (this.#notes?.take() ?? []).map(note => ({
        text: note.text,
        paths: note.paths.map(path => relativeOf(this.#root, path)),
      }))
      const shas = []
      for (const [scope, list] of groups) {
        await runGit(this.#root, ['add', '--', ...list.map(entry => entry.path)])
        try {
          await runGit(this.#root, [
            'commit', '-q',
            '-m', 'chore(' + scope + '): ' + describe(list, textsFor(notes, list)),
            '-m', bodyOf(list),
          ])
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (message.includes('nothing to commit')) continue
          throw error
        }
        shas.push((await runGit(this.#root, ['rev-parse', '--short', 'HEAD'])).trim())
      }
      await this.#tag()
      await this.#maintain()
      this.#failures = 0
      this.#logger?.info?.('token-fish: ' + shas.join(' ') + ' (' + reason + ')')
    } catch (error) {
      this.#failures += 1
      const detail = error instanceof Error ? error.message : String(error)
      this.#warn('snapshot failed (' + this.#failures + '): ' + detail.split('\n')[0])
      if (this.#failures >= FAILURES_BEFORE_BACKOFF) {
        this.#quietUntil = Date.now() + QUIET_MS
        this.#failures = 0
        this.#warn('snapshots pause for ' + QUIET_MS / 1_000 + ' s')
      }
    }
  }

  /** Create the repository, naming the branch main on every git version. */
  async #create() {
    try {
      await runGit(this.#root, ['init', '-q', '-b', 'main'])
    } catch {
      await runGit(this.#root, ['init', '-q'])
      await runGit(this.#root, ['symbolic-ref', 'HEAD', 'refs/heads/main'])
    }
  }

  /** Hold the settings the queue depends on, and supply an identity when the host has none. */
  async #configure() {
    await runGit(this.#root, ['config', 'core.autocrlf', 'false'])
    await runGit(this.#root, ['config', 'core.quotepath', 'false'])
    await runGit(this.#root, ['config', 'commit.gpgsign', 'false'])
    const email = (await runGit(this.#root, ['config', 'user.email']).catch(() => '')).trim()
    if (email.length === 0) {
      await runGit(this.#root, ['config', 'user.name', 'token-fish'])
      await runGit(this.#root, ['config', 'user.email', 'token-fish@localhost'])
    }
  }

  /** Add the ignore rules the repository needs, keeping the lines already there. */
  #writeIgnore() {
    const target = join(this.#root, '.gitignore')
    const existing = existsSync(target) ? readFileSync(target, 'utf8') : ''
    const present = existing.split(/\r?\n/).map(line => line.trim())
    const missing = GITIGNORE.filter(line => present.includes(line) === false)
    if (missing.length === 0) return
    const head = existing.length === 0 ? '' : existing.replace(/\n?$/, '\n')
    writeFileSync(target, head + missing.join('\n') + '\n')
    // The repository is a writer too, so it says what it wrote like any module.
    this.#notes?.record('补齐 .gitignore', target)
  }

  /**
   * Judge one changed path against the size and secret guards.
   * @param {{path: string}} entry - the change.
   * @returns {string | undefined} the refusal reason, or undefined when it passes.
   */
  #inspect(entry) {
    const target = join(this.#root, ...entry.path.split('/'))
    let size = 0
    try {
      size = statSync(target).size
    } catch {
      return undefined
    }
    if (size > this.#maxFileKB * 1024) return 'over ' + formatSize(this.#maxFileKB)
    if (size === 0) return undefined
    const buffer = readFileSync(target)
    if (buffer.includes(0)) return undefined
    const text = buffer.toString('utf8')
    for (const pattern of SECRET_PATTERNS) {
      if (text.includes(pattern)) return 'matches ' + pattern
    }
    return undefined
  }

  /** Mark the day with a tag, once per day. */
  async #tag() {
      const tag = 'snapshot/' + new Date().toISOString().slice(0, 10)
    try {
      await runGit(this.#root, ['rev-parse', '-q', '--verify', 'refs/tags/' + tag])
    } catch {
      await runGit(this.#root, ['tag', tag])
    }
  }

  /** Let git do its own housekeeping; --auto decides whether anything is due. */
  async #maintain() {
    await runGit(this.#root, ['gc', '--auto', '--quiet']).catch(() => '')
  }

  /**
   * Report a watcher failure through the plugin log.
   * @param {unknown} error - the failure.
   */
  report(error) {
    this.#warn('watcher: ' + (error instanceof Error ? error.message : String(error)))
  }

  /** @param {string} line - the line to log. */
  #warn(line) {
    this.#logger?.warn?.('token-fish: ' + line)
  }
}
