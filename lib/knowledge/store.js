/**
 * The knowledge document store: which directory a document lives in, how it is
 * read, and how a complete document is written without a partial file landing.
 *
 * Location is the only state a knowledge document has:
 * - `pool/<id>.md` is the pool — captured, not part of the library yet;
 * - `global/<id>.md` is published knowledge that holds for every project;
 * - `projects/<projectId>/<id>.md` is published knowledge for one working tree.
 *
 * The file name is the id, and the directory is the scope; neither is written
 * into the document, so the two can never disagree. The frontmatter holds a
 * title, tags and two timestamps, and any other key a hand-edited file carries
 * survives the next write instead of being dropped.
 *
 * @module dsh-token-fish/knowledge/store
 */

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, join, relative, sep } from 'node:path'
import { parse } from '../share/frontmatter.js'
import { writeDocument as writeMarkdown } from '../share/markdown.js'

/** The fields this module owns, in the order they are written. */
export const FIELDS = ['title', 'tags', 'created', 'updated']

/**
 * The directory holding one area's documents.
 * @param {{root: string, area: string, projectId?: string}} input - knowledge root and area.
 * @returns {string} the absolute directory.
 * @throws when a project area has no project id or the area is unknown.
 */
export function areaDirectory({ root, area, projectId }) {
  if (area === 'pool') return join(root, 'pool')
  if (area === 'global') return join(root, 'global')
  if (area === 'project') {
    if (typeof projectId !== 'string' || projectId.length === 0) {
      throw new Error('knowledge: the project area needs a project id')
    }
    return join(root, 'projects', projectId)
  }
  throw new Error('knowledge: unknown area ' + String(area))
}

/**
 * The file one document id is stored in.
 * @param {{root: string, area: string, projectId?: string, id: string}} input - knowledge root, area and id.
 * @returns {string} the absolute file path.
 * @throws when the id could escape its directory.
 */
export function documentPath({ root, area, projectId, id }) {
  if (typeof id !== 'string' || id.length === 0 || basename(id) !== id) {
    throw new Error('knowledge: unsafe knowledge id ' + JSON.stringify(id))
  }
  return join(areaDirectory({ root, area, projectId }), id + '.md')
}

/**
 * Render one path relative to the knowledge root, with forward slashes.
 * @param {string} root - knowledge root.
 * @param {string} path - absolute path.
 * @returns {string} the relative path, suitable for model-facing output.
 */
export function relativePath(root, path) {
  return relative(root, path).split(sep).join('/')
}

/**
 * Read every Markdown document in the given areas.
 * @param {{root: string, areas: {area: string, projectId?: string}[]}} input - knowledge root and areas.
 * @returns {{files: object[], problems: {path: string, reason: string}[]}} parsed files and read or parse failures.
 */
export function listDocuments({ root, areas }) {
  const files = []
  const problems = []

  for (const entry of areas) {
    let dir
    try {
      dir = areaDirectory({ root, area: entry.area, projectId: entry.projectId })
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
          id: name.slice(0, -'.md'.length),
          area: entry.area,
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
 * Write one complete document: the owned fields, then any field this module does
 * not know, a blank line, then the body.
 * @param {string} path - absolute file path.
 * @param {object} doc - document with title, tags, created, updated, body and extra.
 * @throws when the directory or file cannot be written.
 */
export function writeDocument(path, doc) {
  const fields = [
    ['title', doc.title],
    ['tags', doc.tags],
    ['created', doc.created],
    ['updated', doc.updated],
  ]
  for (const pair of doc.extra ?? []) {
    if (FIELDS.includes(pair[0])) continue
    fields.push(pair)
  }
  writeMarkdown(path, fields, doc.body)
}

/**
 * Move one document to another path, creating the directory it lands in.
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
 * @throws when the file exists but cannot be deleted.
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

/** Render one failure as a single line safe for a log or a problem entry. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
