/**
 * The task document store: one JSON file per task, read tolerantly and written
 * atomically.
 *
 * The directory is the index — there is no second list to keep in step, and a
 * listing is one `readdir` plus one read per task. A file this module cannot use
 * is reported in `problems` and left untouched: a task is the only record of a
 * promise, so a broken file is something to look at, never something to drop.
 *
 * A file holds exactly the known fields. Unknown keys are ignored on read and
 * absent from the next write; there is no format version, because the shape is
 * checked directly and an unusable shape is a problem rather than a migration.
 *
 * @module dsh-token-fish/task/store
 */

import { randomBytes } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Task files carry this suffix; everything before it is the task id. */
const SUFFIX = '.json'

/** `T-YYYYMMDD-xxxx`: a date-shaped prefix for ordering, and four random base-36 characters. */
const ID = /^T-\d{8}-[0-9a-z]{4}$/u

/** Characters no path segment may hold; a task id is also a file name. */
const UNSAFE = /[^A-Za-z0-9-]/u

/** Control characters, which no stored line may carry. */
const CONTROL = /[\u0000-\u001F\u007F]/u

/** What one task may hold, in characters where it applies. */
export const LIMITS = {
  title: 120,
  acceptance: 200,
  acceptanceCount: 5,
  statement: 200,
  next: 200,
  summary: 500,
  proof: 300,
}

/** Priorities, from the least to the most urgent. */
export const PRIORITIES = ['low', 'normal', 'high']

/** Stable failure codes the tool layer reports. */
export const CODES = {
  invalid: 'TASK_INVALID',
  notFound: 'TASK_NOT_FOUND',
  conflict: 'TASK_CONFLICT',
  io: 'TASK_IO',
}

/** One task failure with a stable code the tool layer can report. */
export class TaskError extends Error {
  /**
   * @param {string} code - one of {@link CODES}.
   * @param {string} message - actionable, model-facing text.
   */
  constructor(code, message) {
    super(message)
    this.name = 'TaskError'
    this.code = code
  }
}

/**
 * Render one failure as a single line safe for a log.
 * @param {unknown} error - thrown value.
 * @returns {string} its message.
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Collapse one value to the single line it is meant to be.
 * @param {unknown} value - the stored value.
 * @returns {string} the line, or an empty string when nothing usable was stored.
 */
function line(value) {
  return typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : ''
}

/**
 * Read one required stored line.
 * @param {unknown} value - the stored value.
 * @param {string} key - the field name, for the message.
 * @param {number} max - the longest accepted line.
 * @param {string} id - the task id, for the message.
 * @returns {string} the line.
 * @throws {TaskError} with code `invalid` when the field holds no usable text.
 */
function storedLine(value, key, max, id) {
  const text = line(value)
  if (text.length === 0) throw new TaskError(CODES.invalid, 'task ' + id + ' has no "' + key + '"')
  if ([...text].length > max) throw new TaskError(CODES.invalid, 'task ' + id + ' has a "' + key + '" longer than ' + max + ' characters')
  if (CONTROL.test(text)) throw new TaskError(CODES.invalid, 'task ' + id + ' has a "' + key + '" holding control characters')
  return text
}

/**
 * Read one optional stored line.
 * @param {unknown} value - the stored value.
 * @param {string} key - the field name, for the message.
 * @param {number} max - the longest accepted line.
 * @param {string} id - the task id, for the message.
 * @returns {string | undefined} the line, or undefined when nothing was stored.
 */
function optionalLine(value, key, max, id) {
  return value === undefined || value === null ? undefined : storedLine(value, key, max, id)
}

/**
 * Read one stored list of lines.
 * @param {unknown} value - the stored value.
 * @param {string} key - the field name, for the message.
 * @param {string} id - the task id, for the message.
 * @param {{min: number, max: number, item: number}} shape - the accepted length and item length.
 * @returns {string[]} the lines.
 * @throws {TaskError} with code `invalid` when the list is unusable.
 */
function storedList(value, key, id, shape) {
  if (!Array.isArray(value)) throw new TaskError(CODES.invalid, 'task ' + id + ' has no "' + key + '" list')
  if (value.length < shape.min) throw new TaskError(CODES.invalid, 'task ' + id + ' needs at least ' + shape.min + ' "' + key + '"')
  if (value.length > shape.max) throw new TaskError(CODES.invalid, 'task ' + id + ' holds more than ' + shape.max + ' "' + key + '"')
  return value.map((entry, index) => storedLine(entry, key + '[' + index + ']', shape.item, id))
}

/**
 * Read one stored timestamp.
 * @param {unknown} value - the stored value.
 * @param {string} key - the field name, for the message.
 * @param {string} id - the task id, for the message.
 * @returns {string} the timestamp in ISO form.
 * @throws {TaskError} with code `invalid` when the value is not a time.
 */
function storedTime(value, key, id) {
  const text = typeof value === 'string' ? value.trim() : ''
  const at = Date.parse(text)
  if (text.length === 0 || Number.isNaN(at)) throw new TaskError(CODES.invalid, 'task ' + id + ' has an unusable "' + key + '"')
  return new Date(at).toISOString()
}

/**
 * Test one candidate id.
 * @param {unknown} id - candidate id.
 * @returns {boolean} whether the id may name a task.
 */
export function isValidId(id) {
  return typeof id === 'string' && ID.test(id) && !UNSAFE.test(id)
}

/**
 * Allocate one task id for the day it is created.
 * @param {number} [at] - the creation time.
 * @returns {string} `T-YYYYMMDD-xxxx`, in local time so the label matches the day the user saw.
 */
export function newTaskId(at = Date.now()) {
  const when = new Date(at)
  const pad = value => String(value).padStart(2, '0')
  const stamp = String(when.getFullYear()) + pad(when.getMonth() + 1) + pad(when.getDate())
  const suffix = randomBytes(3).toString('hex').slice(0, 4)
  return 'T-' + stamp + '-' + suffix
}

/**
 * Project one parsed file onto the task this module holds.
 *
 * Every known field is read here and nothing else is: a key this module does not
 * know survives in the file until the next write and then disappears, which is
 * the deliberate alternative to carrying an unknown-key path that no reader uses.
 *
 * @param {unknown} raw - the parsed file.
 * @param {string} id - the task id the file name carries.
 * @returns {import('./model.js').Task} the task.
 * @throws {TaskError} with code `invalid` when the file does not hold a task.
 */
export function normalizeStored(raw, id) {
  if (raw === null || typeof raw !== 'object') throw new TaskError(CODES.invalid, 'task file ' + id + ' does not hold an object')
  const record = /** @type {Record<string, unknown>} */ (raw)
  if (record.id !== undefined && record.id !== id) {
    throw new TaskError(CODES.invalid, 'task file ' + id + ' carries the id ' + JSON.stringify(record.id) + '; the file name and the id must agree')
  }

  const projectId = optionalLine(record.projectId, 'projectId', 200, id)
  const task = {
    id,
    title: storedLine(record.title, 'title', LIMITS.title, id),
    acceptance: storedList(record.acceptance, 'acceptance', id, { min: 1, max: LIMITS.acceptanceCount, item: LIMITS.acceptance }),
    priority: PRIORITIES.includes(String(record.priority)) ? String(record.priority) : 'normal',
    doneAt: null,
    result: null,
    createdAt: storedTime(record.createdAt, 'createdAt', id),
  }
  // An absent field is absent, not present-and-undefined: a task read back must
  // compare equal to the one that was written.
  if (projectId !== undefined) task.projectId = projectId

  if (record.statement !== undefined && record.statement !== null) {
    const statement = /** @type {Record<string, unknown>} */ (record.statement)
    if (typeof statement !== 'object') throw new TaskError(CODES.invalid, 'task ' + id + ' has an unusable "statement"')
    task.statement = {
      current: storedLine(statement.current, 'statement.current', LIMITS.statement, id),
      ...(statement.next === undefined || statement.next === null
        ? {}
        : { next: storedLine(statement.next, 'statement.next', LIMITS.next, id) }),
      at: storedTime(statement.at, 'statement.at', id),
    }
  }

  if (record.doneAt !== undefined && record.doneAt !== null) {
    task.doneAt = storedTime(record.doneAt, 'doneAt', id)
    const result = /** @type {Record<string, unknown>} */ (record.result)
    if (result === null || typeof result !== 'object') {
      throw new TaskError(CODES.invalid, 'task ' + id + ' is done but holds no "result"')
    }
    const proof = storedList(result.proof, 'result.proof', id, { min: task.acceptance.length, max: task.acceptance.length, item: LIMITS.proof })
    task.result = { summary: storedLine(result.summary, 'result.summary', LIMITS.summary, id), proof }
  }

  return task
}

/**
 * Read the directory's file names and their cheap fingerprints.
 *
 * One `readdir` and one `stat` per file, no reads and no parsing: this is what
 * the prompt board pays on every model step, and `listTasks` pays the rest only
 * when this fingerprint moves.
 *
 * @param {string} dir - the task directory.
 * @returns {{fingerprint: string, items: {id: string, path: string}[], problems: {path: string, reason: string}[]}} the scan.
 * @throws {TaskError} with code `io` when the directory exists but cannot be read.
 */
export function scanTasks(dir) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    const code = /** @type {{code?: string}} */ (error).code
    if (code === 'ENOENT') return { fingerprint: 'absent', items: [], problems: [] }
    throw new TaskError(CODES.io, 'cannot list ' + dir + ': ' + messageOf(error))
  }

  const names = entries
    .filter(entry => entry.isFile() && entry.name.endsWith(SUFFIX) && !entry.name.startsWith('.'))
    .map(entry => entry.name)
    .sort()

  const items = []
  const problems = []
  const frames = []

  for (const name of names) {
    const path = join(dir, name)
    const id = name.slice(0, -SUFFIX.length)
    try {
      const stat = statSync(path)
      frames.push(name + '@' + stat.mtimeMs + ':' + stat.size)
      items.push({ id, path })
    } catch (error) {
      frames.push(name + '@unreadable')
      problems.push({ path, reason: 'cannot stat the file (' + messageOf(error) + ')' })
    }
  }

  return { fingerprint: names.length + '|' + frames.join(';'), items, problems }
}

/**
 * Read the directory's tasks, the files it could not use, and a fingerprint of
 * the state that produced them. A file whose shape this module cannot use is
 * reported and left exactly as it is: a task is the only record of a promise.
 *
 * @param {string} dir - the task directory.
 * @param {object} [scan] - a scan already taken, so a caller that just fingerprinted the directory does not list it twice.
 * @returns {{tasks: import('./model.js').Task[], problems: {path: string, reason: string}[], fingerprint: string}} the listing.
 * @throws {TaskError} with code `io` when the directory exists but cannot be read.
 */
export function listTasks(dir, scan) {
  const taken = scan ?? scanTasks(dir)
  const tasks = []
  const problems = [...taken.problems]
  for (const item of taken.items) {
    try {
      tasks.push(normalizeStored(JSON.parse(readFileSync(item.path, 'utf8')), item.id))
    } catch (error) {
      problems.push({ path: item.path, reason: messageOf(error) })
    }
  }
  return { tasks, problems, fingerprint: taken.fingerprint }
}

/**
 * Read one task from disk.
 * @param {string} dir - the task directory.
 * @param {string} id - the task id.
 * @returns {import('./model.js').Task | null} the task, or null when no file holds it.
 * @throws {TaskError} with code `invalid` for a malformed id or file, `io` when it cannot be read.
 */
export function readTask(dir, id) {
  if (!isValidId(id)) {
    throw new TaskError(CODES.invalid, 'task id ' + JSON.stringify(id) + ' is not a task id; expected T-YYYYMMDD-xxxx')
  }
  const path = join(dir, id + SUFFIX)
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    const code = /** @type {{code?: string}} */ (error).code
    if (code === 'ENOENT') return null
    throw new TaskError(CODES.io, 'cannot read ' + path + ': ' + messageOf(error))
  }
  let raw
  try {
    raw = JSON.parse(text)
  } catch (error) {
    throw new TaskError(CODES.invalid, path + ' is not valid JSON (' + messageOf(error) + '); repair or delete it, then retry')
  }
  return normalizeStored(raw, id)
}

/**
 * Render one task as the file holds it: the known fields, in a fixed order.
 * @param {import('./model.js').Task} task - the task.
 * @returns {object} the document to write.
 */
function documentOf(task) {
  const document = {
    id: task.id,
    title: task.title,
    acceptance: task.acceptance,
    priority: task.priority,
  }
  if (task.statement !== undefined) document.statement = task.statement
  document.doneAt = task.doneAt
  document.result = task.result
  if (task.projectId !== undefined) document.projectId = task.projectId
  document.createdAt = task.createdAt
  return document
}

/**
 * The file one task is stored in.
 * @param {string} dir - the task directory.
 * @param {string} id - the task id, which must already satisfy {@link isValidId}.
 * @returns {string} the absolute path.
 */
export function taskPath(dir, id) {
  return join(dir, id + SUFFIX)
}

/**
 * Write one task, staged then renamed so a partial file never lands.
 * @param {string} dir - the task directory.
 * @param {import('./model.js').Task} task - the task to store.
 * @returns {import('./model.js').Task} the task as written.
 * @throws {TaskError} with code `io` when the write fails.
 */
export function writeTask(dir, task) {
  if (!isValidId(task.id)) throw new TaskError(CODES.invalid, 'cannot write a task with the id ' + JSON.stringify(task.id))
  const path = join(dir, task.id + SUFFIX)
  const staging = path + '.' + process.pid + '.' + Date.now().toString(36) + '.tmp'
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(staging, JSON.stringify(documentOf(task), null, 2) + '\n', 'utf8')
    renameSync(staging, path)
  } catch (error) {
    try {
      rmSync(staging, { force: true })
    } catch {
      // The staging file is best-effort cleanup; the original error is the one that matters.
    }
    throw new TaskError(CODES.io, 'cannot write ' + path + ': ' + messageOf(error))
  }
  return task
}

/**
 * Delete one task file.
 * @param {string} dir - the task directory.
 * @param {string} id - the task id.
 * @returns {boolean} whether a file was removed.
 * @throws {TaskError} with code `io` when the file exists but cannot be removed.
 */
export function removeTask(dir, id) {
  if (!isValidId(id)) throw new TaskError(CODES.invalid, 'task id ' + JSON.stringify(id) + ' is not a task id; expected T-YYYYMMDD-xxxx')
  try {
    rmSync(join(dir, id + SUFFIX))
  } catch (error) {
    const code = /** @type {{code?: string}} */ (error).code
    if (code === 'ENOENT') return false
    throw new TaskError(CODES.io, 'cannot remove ' + join(dir, id + SUFFIX) + ': ' + messageOf(error))
  }
  return true
}
