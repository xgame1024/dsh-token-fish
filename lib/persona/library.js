/**
 * The persona library: the directory shipped inside this package and the user's
 * own directory under the configured data root.
 *
 * Both directories hold one Markdown file per persona, named `<id>.md`. The user
 * directory wins on a name collision, which is the only way a user can redefine a
 * persona that ships with the package; the package directory is never written.
 *
 * A hand-dropped or hand-edited file is visible to the next call, not just the
 * next restart: every lookup is guarded by one `stat`, and the cached listing and
 * body are reused only while their `mtime` and size are unchanged.
 *
 * @module dsh-token-fish/persona/library
 */

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Personas shipped with this package; read-only. */
const BUILTIN_DIR = fileURLToPath(new URL('../../personas/', import.meta.url))

const SUFFIX = '.md'

/** Directory listings, reused while the directory's own mtime is unchanged. */
const listings = new Map()

/** Persona bodies, reused while the file's mtime and size are unchanged. */
const bodies = new Map()

/** Drop both caches after this module changes a file. */
function invalidate() {
  listings.clear()
  bodies.clear()
}

/**
 * Test one candidate id against the path-safe pattern — a persona id doubles as
 * a file name, so the shape is fixed and narrow.
 * @param {unknown} id - candidate persona id.
 * @returns {boolean} whether the id may name a persona file.
 */
export function isValidId(id) {
  return typeof id === 'string' && /^[a-z0-9][a-z0-9._-]*$/u.test(id)
}

/**
 * The directory holding the user's own persona files.
 * @param {string} root - this plugin's data root.
 * @returns {string} the persona directory inside it.
 */
export function userDir(root) {
  return join(root, 'personas')
}

/**
 * The file holding one persona in the user directory.
 * @param {string} root - this plugin's data root.
 * @param {string} id - the persona id.
 * @returns {string} the absolute path.
 */
export function personaFile(root, id) {
  return join(userDir(root), id + SUFFIX)
}

/**
 * Persona sources in precedence order: the user directory shadows the package one.
 * @returns {{dir: string, builtin: boolean}[]} directories to resolve an id against.
 */
function sources(root) {
  return [{ dir: userDir(root), builtin: false }, { dir: BUILTIN_DIR, builtin: true }]
}

/**
 * Read the persona ids present in one directory.
 * @param {string} dir - directory to list; a missing directory yields none.
 * @returns {string[]} valid ids, sorted.
 */
function idsIn(dir) {
  let stat
  try {
    stat = statSync(dir)
  } catch {
    listings.delete(dir)
    return []
  }
  const frame = String(stat.mtimeMs)
  const hit = listings.get(dir)
  if (hit?.frame === frame) return hit.ids
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    listings.delete(dir)
    return []
  }
  const ids = entries
    .filter(entry => entry.isFile() && entry.name.endsWith(SUFFIX))
    .map(entry => entry.name.slice(0, -SUFFIX.length))
    .filter(isValidId)
    .sort()
  listings.set(dir, { frame, ids })
  return ids
}

/**
 * Read one persona file's trimmed text.
 * @param {string} dir - directory to read from.
 * @param {string} id - persona id.
 * @returns {string | undefined} the text, or undefined when the file is missing or empty.
 */
function textOf(dir, id) {
  if (!idsIn(dir).includes(id)) return undefined
  const path = join(dir, id + SUFFIX)
  let stat
  try {
    stat = statSync(path)
  } catch {
    bodies.delete(path)
    return undefined
  }
  const frame = `${stat.mtimeMs}:${stat.size}`
  const hit = bodies.get(path)
  if (hit?.frame === frame) return hit.text
  let text
  try {
    text = readFileSync(path, 'utf8').trim()
  } catch {
    bodies.delete(path)
    return undefined
  }
  const value = text.length === 0 ? undefined : text
  bodies.set(path, { frame, text: value })
  return value
}

/**
 * Read a persona's display name from its first Markdown heading.
 * @param {string} text - persona body.
 * @param {string} fallback - name to use when no heading exists.
 * @returns {string} the display name.
 */
function titleOf(text, fallback) {
  for (const line of text.split('\n')) {
    const heading = /^#\s+(.+?)\s*$/u.exec(line.trim())
    if (heading !== null) return heading[1]
  }
  return fallback
}

/**
 * Resolve one persona, preferring the user's copy.
 * @param {string} id - persona id.
 * @returns {{id: string, name: string, builtin: boolean, text: string} | undefined} the persona, or undefined when no file holds it.
 */
export function readPersona(root, id) {
  if (!isValidId(id)) return undefined
  for (const source of sources(root)) {
    const text = textOf(source.dir, id)
    if (text !== undefined) return { id, name: titleOf(text, id), builtin: source.builtin, text }
  }
  return undefined
}

/**
 * List every persona both directories hold, one entry per id.
 * @returns {{id: string, name: string, builtin: boolean}[]} entries sorted by id.
 */
export function listPersonas(root) {
  const entries = new Map()
  for (const source of sources(root)) {
    for (const id of idsIn(source.dir)) {
      if (entries.has(id)) continue
      const text = textOf(source.dir, id)
      if (text === undefined) continue
      entries.set(id, { id, name: titleOf(text, id), builtin: source.builtin })
    }
  }
  return [...entries.values()].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
}

/**
 * Write one persona into the user directory, replacing that file atomically.
 * @param {string} id - persona id; must already satisfy {@link isValidId}.
 * @param {string} text - persona body.
 * @returns {{id: string, name: string, builtin: boolean, text: string}} the persona as stored.
 */
export function writePersona(root, id, text) {
  const dir = userDir(root)
  mkdirSync(dir, { recursive: true })
  const target = join(dir, id + SUFFIX)
  const staging = `${target}.${process.pid}.tmp`
  writeFileSync(staging, `${text.trim()}\n`, 'utf8')
  renameSync(staging, target)
  invalidate()
  return readPersona(root, id)
}

/**
 * Delete one persona file from the user directory.
 * @param {string} id - persona id.
 * @returns {boolean} whether a file was removed.
 */
export function removeUserPersona(root, id) {
  try {
    rmSync(join(userDir(root), id + SUFFIX))
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
  invalidate()
  return true
}
