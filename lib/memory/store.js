/**
 * The memory document store: where files live, how they are read, and how a
 * complete document is written back so a reader only ever sees a whole file.
 *
 * Paths express ownership rather than identity:
 * - `memory/pool/<id>.md` is a candidate, waiting for a decision;
 * - `memory/user/<id>.md` is user memory;
 * - `memory/projects/<projectId>/<id>.md` is project memory.
 *
 * The frontmatter holds identity and content metadata only. Scope and project
 * are derived from the directory a file is found in. The `key: value` subset
 * itself is the shared one every Markdown store in this plugin reads; memory
 * only decides which five fields it writes, and in what order.
 *
 * @module dsh-token-fish/memory/store
 */

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, join, relative, sep } from 'node:path'
import { parse } from '../share/frontmatter.js'
import { writeDocument as writeMarkdown } from '../share/markdown.js'

/** Render one failure as a single line safe for a log or a problem entry. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * The directory holding one scope's documents.
 * @param {{root: string, scope: string, projectId?: string}} input - memory root and scope.
 * @returns {string} the absolute directory.
 * @throws when a project scope supplies an empty project id, or the scope is unknown.
 */
function scopeDirectory({ root, scope, projectId }) {
  if (scope === 'pool') return join(root, 'pool')
  if (scope === 'user') return join(root, 'user')
  if (scope === 'project') {
    if (typeof projectId !== 'string' || projectId.length === 0) {
      throw new Error('memory: project scope needs a project id')
    }
    return join(root, 'projects', projectId)
  }
  throw new Error('memory: unknown scope ' + String(scope))
}

/**
 * The file a new document with one id is stored in.
 * @param {{root: string, scope: string, projectId?: string, id: string}} input - memory root, scope, and id.
 * @returns {string} the absolute file path.
 * @throws when the id could escape its directory.
 */
export function documentPath({ root, scope, projectId, id }) {
  if (typeof id !== 'string' || id.length === 0 || basename(id) !== id) {
    throw new Error('memory: unsafe memory id ' + JSON.stringify(id))
  }
  return join(scopeDirectory({ root, scope, projectId }), id + '.md')
}

/**
 * Render one path relative to the memory root, with forward slashes.
 * @param {string} root - memory root.
 * @param {string} path - absolute path.
 * @returns {string} the relative path, suitable for model-facing output.
 */
export function relativePath(root, path) {
  return relative(root, path).split(sep).join('/')
}

/**
 * Read every Markdown document in the given scopes.
 * @param {{root: string, scopes: {scope: string, projectId?: string}[]}} input - memory root and scopes.
 * @returns {{files: object[], problems: {path: string, reason: string}[]}} parsed files and read or parse failures.
 */
export function listDocuments({ root, scopes }) {
  const files = []
  const problems = []

  for (const entry of scopes) {
    let dir
    try {
      dir = scopeDirectory({ root, scope: entry.scope, projectId: entry.projectId })
    } catch (error) {
      problems.push({ path: root, reason: messageOf(error) })
      continue
    }

    let dirents
    try {
      dirents = readdirSync(dir, { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT') continue
      problems.push({ path: dir, reason: 'cannot list directory (' + messageOf(error) + ')' })
      continue
    }

    const names = dirents
      .filter(dirent => dirent.isFile() && dirent.name.endsWith('.md') && !dirent.name.startsWith('.'))
      .map(dirent => dirent.name)
      .sort()

    for (const name of names) {
      const path = join(dir, name)
      let stat
      try {
        stat = statSync(path)
      } catch (error) {
        problems.push({ path, reason: 'cannot read file (' + messageOf(error) + ')' })
        continue
      }

      let text
      try {
        text = readFileSync(path, 'utf8')
      } catch (error) {
        problems.push({ path, reason: 'cannot read file (' + messageOf(error) + ')' })
        continue
      }

      try {
        const parsed = parse(text)
        files.push({
          path,
          scope: entry.scope,
          projectId: entry.projectId,
          data: Object.fromEntries(parsed.fields),
          body: parsed.body,
          mtime: stat.mtimeMs,
        })
      } catch (error) {
        problems.push({ path, reason: messageOf(error) })
      }
    }
  }

  return { files, problems }
}

/**
 * Write one complete document: canonical frontmatter, a blank line, then the
 * body.
 *
 * The five fields and their order belong to memory alone; the staged write that
 * keeps a reader from seeing a half file is shared with the other Markdown
 * modules of this plugin.
 * @param {string} path - absolute file path.
 * @param {object} doc - document with id, title, created, updated, tags, and body.
 * @throws when the directory or file refuses the write.
 */
export function writeDocument(path, doc) {
  writeMarkdown(path, [
    ['id', doc.id],
    ['title', doc.title],
    ['created', doc.created],
    ['updated', doc.updated],
    ['tags', doc.tags],
  ], doc.body)
}

/**
 * Move one document into another scope directory.
 * @param {string} from - absolute source path.
 * @param {string} to - absolute destination path.
 * @throws when the move fails; the source is left untouched.
 */
export function moveDocument(from, to) {
  mkdirSync(dirname(to), { recursive: true })
  renameSync(from, to)
}

/**
 * Delete one document.
 * @param {string} path - absolute file path.
 * @returns {boolean} whether a file was removed.
 * @throws when the file exists and the filesystem refuses the delete.
 */
export function removeDocument(path) {
  try {
    rmSync(path)
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}
