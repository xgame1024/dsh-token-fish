/**
 * The learning ledger on disk: one JSON file per case, one file per session's
 * unreviewed signals, both read tolerantly and written atomically.
 *
 * The directory is the index — a listing is one \`readdir\` plus one read per
 * file, so the directory alone keeps every entry in step. A file this module skips
 * as unusable is reported in \`problems\` and left where it is: a case is the only
 * record of something the agent learned, so a broken file is something to look at
 * and keep.
 *
 * Writing stages the bytes beside the target and renames them into place, so a
 * reader opens whole files only.
 *
 * @module dsh-token-fish/learning/store
 */

import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { LearningError, normalizeStored } from './model.js'

/** Directory holding the cases. */
export const CASE_DIRECTORY = 'cases'

/** Directory holding one session's unreviewed signals. */
export const PENDING_DIRECTORY = 'pending'

/** Case files carry this suffix; everything before it is the case id. */
const SUFFIX = '.json'

/** \`L-YYYYMMDD-xxxx\`: a date-shaped prefix for ordering, and four random base-36 characters. */
const ID = /^L-\d{8}-[0-9a-z]{4}$/u

/** Characters a path segment keeps out. */
const UNSAFE = /[^A-Za-z0-9-]/u

/** The directory cases live in. */
export function casesDirectory(directory) {
  return join(directory, CASE_DIRECTORY)
}

/** The directory pending signals live in. */
export function pendingDirectory(directory) {
  return join(directory, PENDING_DIRECTORY)
}

/**
 * The file holding one session's pending signals.
 * @param {string} directory - the learning directory.
 * @param {string} key - the pending key.
 * @returns {string} the absolute path.
 */
export function pendingPath(directory, key) {
  return join(pendingDirectory(directory), key + SUFFIX)
}

/**
 * Test one candidate id.
 * @param {unknown} id - candidate id.
 * @returns {boolean} whether the id may name a case.
 */
export function isValidCaseId(id) {
  return typeof id === 'string' && ID.test(id) && !UNSAFE.test(id)
}

/**
 * Allocate one case id for the day it is created.
 * @param {number} [at] - the creation time.
 * @returns {string} \`L-YYYYMMDD-xxxx\`, in local time so the label matches the day the user saw.
 */
export function newCaseId(at = Date.now()) {
  const when = new Date(at)
  const pad = value => String(value).padStart(2, '0')
  const stamp = String(when.getFullYear()) + pad(when.getMonth() + 1) + pad(when.getDate())
  const suffix = randomBytes(3).toString('hex').slice(0, 4)
  return 'L-' + stamp + '-' + suffix
}

/**
 * List the case files and fingerprint them in one pass.
 * @param {string} directory - the learning directory.
 * @returns {{files: {id: string, path: string}[], problems: {path: string, reason: string}[], fingerprint: string}} the usable files, the unusable ones, and the signature of the directory as it is now.
 */
export function scanCases(directory) {
  const root = casesDirectory(directory)
  const files = []
  const problems = []
  let names = []
  try {
    names = readdirSync(root)
  } catch (error) {
    if (/** @type {{code?: string}} */ (error).code === 'ENOENT') return { files, problems, fingerprint: 'missing' }
    throw new LearningError('LEARNING_IO', 'cannot read the learning directory ' + root + ': ' + /** @type {Error} */ (error).message)
  }
  const stamps = []
  for (const name of names.sort()) {
    if (!name.endsWith(SUFFIX)) continue
    const path = join(root, name)
    const id = name.slice(0, -SUFFIX.length)
    let stat
    try {
      stat = statSync(path)
    } catch (error) {
      problems.push({ path, reason: /** @type {Error} */ (error).message })
      continue
    }
    if (!stat.isFile()) continue
    stamps.push(id + ':' + stat.size + ':' + Math.trunc(stat.mtimeMs))
    if (!isValidCaseId(id)) {
      problems.push({ path, reason: 'the file name is not a case id' })
      continue
    }
    files.push({ id, path })
  }
  return { files, problems, fingerprint: stamps.join('|') }
}

/**
 * Read every case in the ledger.
 * @param {string} directory - the learning directory.
 * @param {{scan?: ReturnType<typeof scanCases>}} [options] - a scan already taken, so a caller can fingerprint once.
 * @returns {{cases: object[], problems: {path: string, reason: string}[], fingerprint: string}} the cases in file order, the unusable files, and the fingerprint they were read under.
 */
export function listCases(directory, options = {}) {
  const scanned = options.scan ?? scanCases(directory)
  const cases = []
  const problems = [...scanned.problems]
  for (const file of scanned.files) {
    try {
      cases.push(readCaseFile(file.path, file.id))
    } catch (error) {
      problems.push({ path: file.path, reason: error instanceof Error ? error.message : String(error) })
    }
  }
  return { cases, problems, fingerprint: scanned.fingerprint }
}

/**
 * Read one file into a record.
 * @param {string} path - the absolute path.
 * @param {string} id - the id the file name carries.
 * @returns {object} the record.
 * @throws {LearningError} when the file's content is short of a record.
 */
function readCaseFile(path, id) {
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    throw new LearningError('LEARNING_IO', 'cannot read ' + path + ': ' + /** @type {Error} */ (error).message)
  }
  let raw
  try {
    raw = JSON.parse(text)
  } catch (error) {
    throw new LearningError('LEARNING_IO', 'learning record ' + id + ' is not valid JSON: ' + /** @type {Error} */ (error).message)
  }
  return normalizeStored(raw, id)
}

/**
 * Read one case by id. A hand edit is visible on the next read, because the
 * read is the read.
 * @param {string} directory - the learning directory.
 * @param {string} id - the case id.
 * @returns {object | null} the record, or null when the lookup misses.
 * @throws {LearningError} when the id is unusable or the content is short of a record.
 */
export function readCase(directory, id) {
  if (!isValidCaseId(id)) throw new LearningError('LEARNING_INVALID', JSON.stringify(id) + ' is not a learning record id')
  const path = join(casesDirectory(directory), id + SUFFIX)
  try {
    statSync(path)
  } catch {
    return null
  }
  return readCaseFile(path, id)
}

/**
 * Write one complete record.
 * @param {string} directory - the learning directory.
 * @param {object} record - the record to store.
 * @returns {string} the path written.
 * @throws {LearningError} when the file refuses the write.
 */
export function writeCase(directory, record) {
  const root = casesDirectory(directory)
  const path = join(root, record.id + SUFFIX)
  const staging = path + '.' + process.pid + '.' + Date.now().toString(36) + '.tmp'
  try {
    mkdirSync(root, { recursive: true })
    writeFileSync(staging, JSON.stringify(record, undefined, 2) + '\n', 'utf8')
    renameSync(staging, path)
  } catch (error) {
    try {
      rmSync(staging, { force: true })
    } catch {
      // Best-effort cleanup; the write failure is the error that matters.
    }
    throw new LearningError('LEARNING_IO', 'cannot write ' + path + ': ' + /** @type {Error} */ (error).message)
  }
  return path
}

/**
 * Remove one card.
 * @param {string} directory - the learning directory.
 * @param {string} id - the case id.
 * @returns {boolean} whether a file was removed.
 * @throws {LearningError} when the id is unusable.
 */
export function removeCase(directory, id) {
  if (!isValidCaseId(id)) throw new LearningError('LEARNING_INVALID', JSON.stringify(id) + ' is not a learning record id')
  try {
    rmSync(join(casesDirectory(directory), id + SUFFIX), { force: true })
    return true
  } catch {
    return false
  }
}

/**
 * Derive the pending-file key of one session.
 *
 * The key is a digest: readers skip an empty signal file, and
 * a session id makes a poor file name. A digest also keeps two sessions whose ids
 * differ only in a trailing character from colliding in a case-insensitive
 * filesystem.
 * @param {unknown} sessionId - the session id.
 * @returns {string} the key, or an empty string for an absent session.
 */
export function pendingKeyOf(sessionId) {
  if (sessionId === undefined || sessionId === null) return ''
  const text = String(sessionId)
  if (text.length === 0) return ''
  return createHash('sha1').update(text).digest('hex').slice(0, 16)
}

/**
 * Read one session's pending signals.
 * @param {string} directory - the learning directory.
 * @param {string} key - the pending key.
 * @returns {{key: string, sessionId?: string, projectId?: string, failures: object[], taskIds: string[], userTurns: number, updatedAt: string} | null} the pending file, or null.
 */
export function readPending(directory, key) {
  if (typeof key !== 'string' || key.length === 0) return null
  const path = join(pendingDirectory(directory), key + SUFFIX)
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/**
 * Write one session's pending signals.
 * @param {string} directory - the learning directory.
 * @param {object} pending - the file to write; its \`key\` names it.
 * @returns {boolean} whether it was written.
 */
export function writePending(directory, pending) {
  if (typeof pending?.key !== 'string' || pending.key.length === 0) return false
  const root = pendingDirectory(directory)
  const path = join(root, pending.key + SUFFIX)
  const staging = path + '.' + process.pid + '.' + Date.now().toString(36) + '.tmp'
  try {
    mkdirSync(root, { recursive: true })
    writeFileSync(staging, JSON.stringify(pending, undefined, 2) + '\n', 'utf8')
    renameSync(staging, path)
    return true
  } catch {
    try {
      rmSync(staging, { force: true })
    } catch {
      // Best-effort cleanup.
    }
    return false
  }
}

/**
 * Remove one session's pending signals.
 * @param {string} directory - the learning directory.
 * @param {string} key - the pending key.
 * @returns {boolean} whether a file was removed.
 */
export function removePending(directory, key) {
  if (typeof key !== 'string' || key.length === 0) return false
  try {
    rmSync(join(pendingDirectory(directory), key + SUFFIX), { force: true })
    return true
  } catch {
    return false
  }
}

/**
 * List every session's pending signals.
 * @param {string} directory - the learning directory.
 * @returns {{items: object[], problems: number}} the pending files, newest first, and how many were unreadable.
 */
export function listPending(directory) {
  const root = pendingDirectory(directory)
  let names = []
  try {
    names = readdirSync(root)
  } catch {
    return { items: [], problems: 0 }
  }
  const items = []
  let problems = 0
  for (const name of names) {
    if (!name.endsWith(SUFFIX)) continue
    const pending = readPending(directory, name.slice(0, -SUFFIX.length))
    if (pending === null) {
      problems += 1
      continue
    }
    items.push(pending)
  }
  items.sort((left, right) => String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? '')))
  return { items, problems }
}
