/**
 * The persona library: the directory shipped inside this package and the user's
 * own directory under the configured data root.
 *
 * Both directories hold one Markdown file per persona: `<id>.md` for the file its
 * directory wins on a name collision, which is the only way a user can redefine a
 * persona that ships with the package; the package directory stays read-only.
 *
 * A hand-dropped or hand-edited file shows up on the very next call, before any
 * restart: every lookup is guarded by one `stat`, and the cached listing and
 * body are reused only while their `mtime` and size are unchanged.
 *
 * @module dsh-token-fish/persona/library
 */

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_LANGUAGE, LANGUAGES, normalizeLanguage } from '../share/i18n.js'

/** Personas shipped with this package; read-only. */
const BUILTIN_DIR = fileURLToPath(new URL('../../personas/', import.meta.url))

const SUFFIX = '.md'

/** Directory readings, reused while the directory's own mtime is unchanged. */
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
 * Read the persona files one directory holds, grouped by id.
 *
 * `<dir>/<id>.md` is the file its author wrote without a language;
 * `<dir>/<lang>/<id>.md` is a translation of it. The language is a folder rather than a
 * suffix, so the directory holds one plain listing of personas and the translations
 * stay in a folder of their own — and a rule library is read exactly the same way.
 *
 * The listing is cached against the directory mtimes, because it is read on every
 * model step: a file is opened only when a persona is resolved, and only the file the
 * language selects.
 * @param {string} dir - directory to list; a missing directory yields an empty map.
 * @returns {Map<string, {language: string | undefined, name: string}[]>} the files of each id.
 */
function filesIn(dir) {
  let entries
  let rootStat
  try {
    rootStat = statSync(dir)
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    listings.delete(dir)
    return new Map()
  }
  /** @type {Map<string, {language: string | undefined, name: string}[]>} */
  const files = new Map()
  const frames = [String(rootStat.mtimeMs)]
  const add = (name, language) => {
    const id = name.slice(0, -SUFFIX.length)
    if (!isValidId(id)) return
    const held = files.get(id)
    if (held === undefined) files.set(id, [{ language, name }])
    else held.push({ language, name })
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    if (entry.isFile()) {
      if (entry.name.endsWith(SUFFIX)) add(entry.name, undefined)
      continue
    }
    if (!entry.isDirectory()) continue
    const language = entry.name.toLowerCase()
    if (!LANGUAGES.includes(language)) continue
    let nested
    try {
      frames.push(language + String(statSync(join(dir, entry.name)).mtimeMs))
      nested = readdirSync(join(dir, entry.name), { withFileTypes: true })
    } catch {
      continue
    }
    for (const file of nested) {
      if (!file.isFile() || !file.name.endsWith(SUFFIX)) continue
      add(file.name, language)
    }
  }
  const frame = frames.join(":")
  const hit = listings.get(dir)
  if (hit !== undefined && hit.frame === frame) return hit.files
  listings.set(dir, { frame, files })
  return files
}

/**
 * Read the persona ids present in one directory.
 * @param {string} dir - directory to list; a missing directory yields an empty list.
 * @returns {string[]} valid ids, sorted, one per persona however many languages it has.
 */
function idsIn(dir) {
  return [...filesIn(dir).keys()].sort()
}

/**
 * Choose the file one language reads for one persona.
 *
 * The language asked for, then the untranslated file, then the default language,
 * then the first translation by name: a persona with a single translation and no
 * second copy still resolves instead of disappearing.
 * @param {{language: string | undefined, name: string}[]} files - the files of one id.
 * @param {string} [language] - the language the prompt is injected in.
 * @returns {{language: string | undefined, name: string} | undefined} the file to read.
 */
function pickFile(files, language) {
  const active = normalizeLanguage(language)
  const sorted = [...files].sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  return sorted.find(file => file.language === active)
    ?? sorted.find(file => file.language === undefined)
    ?? sorted.find(file => file.language === DEFAULT_LANGUAGE)
    ?? sorted[0]
}

/**
 * Read one persona file’s trimmed text.
 * @param {string} dir - directory to read from.
 * @param {string} id - persona id.
 * @param {string} [language] - the language the prompt is injected in.
 * @returns {string | undefined} the text, or undefined when the file is missing or empty.
 */
function textOf(dir, id, language) {
  const files = filesIn(dir).get(id)
  if (files === undefined) return undefined
  const file = pickFile(files, language)
  if (file === undefined) return undefined
  const path = file.language === undefined ? join(dir, file.name) : join(dir, file.language, file.name)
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
 * @param {string} fallback - name to use when the body lacks a heading.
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
 * Resolve one persona, preferring the user’s copy and the prompt language.
 * @param {string} root - this plugin’s data root.
 * @param {string} id - persona id.
 * @param {string} [language] - the language the prompt is injected in.
 * @returns {{id: string, name: string, builtin: boolean, text: string} | undefined} the persona, or undefined for an unknown id.
 */
export function readPersona(root, id, language) {
  if (!isValidId(id)) return undefined
  for (const source of sources(root)) {
    const text = textOf(source.dir, id, language)
    if (text !== undefined) return { id, name: titleOf(text, id), builtin: source.builtin, text }
  }
  return undefined
}

/**
 * List every persona both directories hold, one entry per id.
 * @param {string} root - this plugin’s data root.
 * @param {string} [language] - the language the prompt is injected in, which names each entry.
 * @returns {{id: string, name: string, builtin: boolean}[]} entries sorted by id.
 */
export function listPersonas(root, language) {
  const entries = new Map()
  for (const source of sources(root)) {
    for (const id of idsIn(source.dir)) {
      if (entries.has(id)) continue
      const text = textOf(source.dir, id, language)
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
