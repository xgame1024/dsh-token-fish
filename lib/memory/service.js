/**
 * Long-term memory for one agent composition: ownership, admission, retrieval
 * and lifecycle over the Markdown document store.
 *
 * Ownership: a session's user memory is always visible; its project memory is
 * visible only for the directory the session was created in. A memory id is
 * unique within that visible set rather than globally, so each project may keep
 * its own overview.
 *
 * The pool is a third directory rather than a scope: a candidate waits there,
 * outside every recall path, until `publish` renames it into the user or project
 * scope the user chose. It exists because the assistant sometimes believes
 * something is worth keeping before anyone has said so.
 *
 * Admission is deliberately small: an id that is safe as a file name and unique
 * in the visible set, a title and body with content, and tags that are strings.
 * A version, a status and a content policy all stay out; updates are last write
 * wins.
 *
 * @module dsh-token-fish/memory/service
 */

import { existsSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { Service } from '@deepseek-ai/cordis'
import { isSubagent, projectIdOf } from '../share/project.js'
import { slugOrTimestamp } from '../share/slug.js'
import { firstMatchingLine, flattenParagraph, normalizeText, tokenize } from '../share/search.js'
import { documentPath, listDocuments, moveDocument, relativePath, removeDocument, writeDocument } from './store.js'

/** How many query tokens are scored. */
const TOKEN_LIMIT = 32

/** Safe memory ids: lowercase, separator-free, at most 64 characters. */
const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/u

/** One memory failure with a stable code the tool layer can report. */
class MemoryError extends Error {
  /**
   * @param {string} code - stable error code such as `MEMORY_NOT_FOUND`.
   * @param {string} message - actionable, model-facing text.
   */
  constructor(code, message) {
    super(message)
    this.name = 'MemoryError'
    this.code = code
  }
}

/** Render one failure as a single line. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Read the session a call runs in.
 * @param {import('@deepseek-ai/dsh-tools').ToolRunContext} [exec] - execution context.
 * @returns {{id?: unknown, header?: {cwd?: string, origin?: string, delegationDepth?: number}} | undefined} the caller's session.
 */
function sessionOf(exec) {
  return exec?.agent?.session
}

/** Refuse a write from a subagent. */
function assertWritable(session) {
  if (isSubagent(session)) {
    throw new MemoryError('MEMORY_READ_ONLY', 'subagents can read memory but not write it; ask the main assistant to record this')
  }
}

/**
 * Validate one memory id.
 * @param {unknown} value - candidate id.
 * @returns {string} the id.
 * @throws {MemoryError} when the id is unsafe or reserved.
 */
function requireId(value) {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    throw new MemoryError('MEMORY_INVALID', 'memory id "' + String(value) + '" is invalid; use lowercase letters, digits, ".", "_" or "-"')
  }
  return value
}

/** Validate one title. */
function requireTitle(value) {
  if (typeof value !== 'string') throw new MemoryError('MEMORY_INVALID', 'memory title must be a string')
  const title = value.trim()
  if (title.length === 0) throw new MemoryError('MEMORY_INVALID', 'memory title must not be empty')
  if (title.includes('\n') || title.includes('\r')) throw new MemoryError('MEMORY_INVALID', 'memory title must be one line')
  return title
}

/** Validate one Markdown body. */
function requireBody(value) {
  if (typeof value !== 'string') throw new MemoryError('MEMORY_INVALID', 'memory content must be a string')
  const body = value.trim()
  if (body.length === 0) throw new MemoryError('MEMORY_INVALID', 'memory content must not be empty')
  return body
}

/** Normalize an optional tag list. */
function normalizeTags(value) {
  if (value === undefined || value === null || value === '') return []
  if (!Array.isArray(value)) throw new MemoryError('MEMORY_INVALID', 'memory tags must be a list of strings')
  const tags = []
  for (const item of value) {
    if (typeof item !== 'string') throw new MemoryError('MEMORY_INVALID', 'memory tags must be a list of strings')
    const tag = item.trim()
    if (tag.length === 0) continue
    if (tag.includes('\n') || tag.includes('\r')) throw new MemoryError('MEMORY_INVALID', 'memory tags must be one line')
    if (!tags.includes(tag)) tags.push(tag)
  }
  return tags
}

/** Normalize one timestamp, falling back to the file mtime. */
function isoOr(value, fallback) {
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString()
  }
  return new Date(fallback).toISOString()
}

/**
 * Validate an optional scope value.
 * @param {unknown} value - caller value.
 * @param {{required?: boolean, allowPool?: boolean}} [options] - whether the scope must be present, and whether the pool may be read.
 * @returns {string | undefined} the scope.
 * @throws {MemoryError} when the value falls outside the scopes this call may use.
 */
function scopeOf(value, { required = false, allowPool = false } = {}) {
  if (value === undefined && !required) return undefined
  if (value === 'user' || value === 'project') return value
  if (allowPool && value === 'pool') return value
  throw new MemoryError(
    'MEMORY_INVALID',
    allowPool ? 'memory scope must be "user", "project" or "pool"' : 'memory scope must be "user" or "project"',
  )
}

/**
 * Validate an optional result limit.
 *
 * The ceiling always sits above: a caller may ask for fewer, and an omitted
 * limit returns every match.
 * @param {unknown} value - the requested limit.
 * @returns {number} the effective limit, Infinity for all matches.
 */
function limitOf(value) {
  if (value === undefined) return Infinity
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new MemoryError('MEMORY_INVALID', 'memory limit must be a positive number')
  }
  return Math.floor(value)
}

/** Whether two normalized tag lists are equal. */
function sameTags(left, right) {
  return left.length === right.length && left.every((tag, index) => tag === right[index])
}

/** Build the query-aware snippet shown for one search hit. */
function snippet(doc, tokens, phrase) {
  const line = firstMatchingLine(doc.body, tokens, phrase)
  if (line !== undefined) return line
  const matchedTags = doc.tags.filter((tag) => {
    const normalized = normalizeText(tag)
    return tokens.some(token => normalized.includes(token))
      || (phrase.length > 0 && normalized.includes(phrase))
  })
  if (matchedTags.length > 0) return 'tags: ' + matchedTags.join(', ')
  return summarize(doc)
}

/** Derive a short summary from one document body. */
function summarize(doc) {
  return flattenParagraph(doc.body, doc.title)
}

/** One write result. */
function summaryOfWrite(doc) {
  return {
    id: doc.id,
    title: doc.title,
    scope: doc.scope,
    project: doc.project,
    updated: doc.updated,
    path: doc.relativePath,
  }
}

/** One list result. */
function summaryOfList(doc) {
  return {
    id: doc.id,
    title: doc.title,
    scope: doc.scope,
    project: doc.project,
    updated: doc.updated,
  }
}

/** One search result. */
function summaryOfSearch(doc, tokens, phrase) {
  return {
    id: doc.id,
    title: doc.title,
    scope: doc.scope,
    project: doc.project,
    summary: snippet(doc, tokens, phrase),
    updated: doc.updated,
  }
}

/** Order candidates by title/tag evidence, distinct hits, recency, then id. */
function compareCandidates(left, right) {
  if (right.priority !== left.priority) return right.priority - left.priority
  if (right.hits !== left.hits) return right.hits - left.hits
  if (left.doc.scope !== right.doc.scope) return left.doc.scope === 'project' ? -1 : 1
  if (left.doc.updated !== right.doc.updated) return left.doc.updated < right.doc.updated ? 1 : -1
  return left.doc.id < right.doc.id ? -1 : left.doc.id > right.doc.id ? 1 : 0
}

/** Render one problem as a model-facing line. */
function formatProblem(problem) {
  return problem.path + ': ' + problem.reason
}

/** Build the missing-document message, including a hint when files were skipped. */
function notFound(id, skipped) {
  const suffix = skipped > 0 ? ' (' + skipped + ' memory files could not be read; run memory_list to inspect)' : ''
  return "memory \"" + id + "\" not found in this session's memory scope; use memory_search to find an id" + suffix
}

/** Build the duplicate-id message. */
function conflictMessage(id, paths) {
  return 'memory id "' + id + '" is ambiguous: ' + paths.join(', ') + '; rename or delete one file'
}

/** Name the service is registered under. */
export const SERVICE_NAME = 'fishMemory'

/** Long-term memory for one agent composition. */
export class MemoryService extends Service {
  #root
  #logger
  /** What each write meant, for the snapshot that follows it. */
  #notes
  #problemSignature = ''

  /**
   * @param {import('@deepseek-ai/cordis').Context} ctx - the row's context.
   * @param {{root: string, logger?: {warn?: (message: string) => void}, notes?: {record: (text: string, paths: string | string[]) => void}}} options - absolute memory root, optional logger, and the notes channel a write records into.
   */
  constructor(ctx, { logger, root, notes } = {}) {
    super(ctx, SERVICE_NAME)
    if (typeof root !== 'string' || root.length === 0) throw new Error('memory: root is required')
    if (!isAbsolute(root)) throw new Error('memory: root must be an absolute path')
    this.#root = root
    this.#logger = logger
    this.#notes = notes
  }

  /**
   * Create one memory document.
   * @param {object} input - scope, id, title, content, and optional tags.
   * @param {object} [exec] - the tool run context, read for the caller's session.
   * @returns {object} the saved document summary.
   */
  create(input = {}, exec) {
    const session = sessionOf(exec)
    assertWritable(session)
    const scope = scopeOf(input.scope, { required: true })
    const projectId = scope === 'project' ? this.#projectIdForWrite(session) : undefined
    const id = requireId(input.id)
    const title = requireTitle(input.title)
    const body = requireBody(input.content)
    const tags = normalizeTags(input.tags)

    const loaded = this.#load(session, undefined)
    if (loaded.conflicts.has(id)) {
      throw new MemoryError('MEMORY_ID_CONFLICT', conflictMessage(id, loaded.conflicts.get(id)))
    }
    if (loaded.docs.has(id)) {
      const existing = loaded.docs.get(id)
      throw new MemoryError('MEMORY_EXISTS', 'memory "' + id + '" already exists at ' + existing.relativePath + '; use memory_update to change it')
    }

    const path = documentPath({ root: this.#root, scope, projectId, id })
    if (existsSync(path)) {
      throw new MemoryError('MEMORY_PATH_EXISTS', 'cannot create memory "' + id + '": ' + relativePath(this.#root, path) + ' already exists but is not a valid memory file; fix or remove it first')
    }

    const now = new Date().toISOString()
    const doc = {
      id,
      title,
      created: now,
      updated: now,
      tags,
      body,
      path,
      relativePath: relativePath(this.#root, path),
      scope,
      project: projectId ?? '',
    }
    this.#write(doc)
    this.#note('新增「' + doc.title + '」', path)
    return summaryOfWrite(doc)
  }

  /**
   * Search memory in the visible scope.
   * @param {object} input - query, optional scope and limit.
   * @param {object} [exec] - the tool run context, read for the caller's session.
   * @returns {object} summaries, totals, skipped count and problems.
   */
  search(input = {}, exec) {
    const session = sessionOf(exec)
    const query = typeof input.query === 'string' ? input.query.trim() : ''
    if (query.length === 0) throw new MemoryError('MEMORY_INVALID', 'memory_search needs a non-empty query')
    const scope = scopeOf(input.scope, { allowPool: true })
    const limit = limitOf(input.limit)
    const loaded = this.#load(session, scope)
    const tokens = tokenize(query).slice(0, TOKEN_LIMIT)
    if (tokens.length === 0) {
      return { memories: [], total: 0, returned: 0, skipped: loaded.skipped, problems: loaded.problems.map(formatProblem) }
    }
    const phrase = normalizeText(query)
    const candidates = []
    for (const doc of loaded.docs.values()) {
      const title = normalizeText(doc.title)
      const tags = normalizeText(doc.tags.join(' '))
      const body = normalizeText(doc.body)
      let hits = 0
      let priority = 0
      for (const token of tokens) {
        const inTitle = title.includes(token)
        const inTags = tags.includes(token)
        const inBody = body.includes(token)
        if (inTitle || inTags || inBody) hits += 1
        if (inTitle || inTags) priority = 2
        else if (inBody && priority === 0) priority = 1
      }
      if (phrase.length > 0 && (title.includes(phrase) || tags.includes(phrase) || body.includes(phrase))) {
        if (hits === 0) hits = 1
        if (title.includes(phrase) || tags.includes(phrase)) priority = 2
        else if (priority === 0) priority = 1
      }
      if (hits > 0) candidates.push({ doc, hits, priority })
    }
    candidates.sort(compareCandidates)
    const page = candidates.slice(0, limit)
    return {
      memories: page.map(entry => summaryOfSearch(entry.doc, tokens, phrase)),
      total: candidates.length,
      returned: page.length,
      skipped: loaded.skipped,
      problems: loaded.problems.map(formatProblem),
    }
  }

  /**
   * Read one memory document by id.
   * @param {string} id - memory id.
   * @param {{scope?: unknown}} [input] - an explicit scope; `pool` reads a candidate.
   * @param {object} [exec] - the tool run context, read for the caller's session.
   * @returns {object} the full document.
   */
  get(id, input = {}, exec) {
    const doc = this.#find(id, sessionOf(exec), scopeOf(input.scope, { allowPool: true }))
    return {
      id: doc.id,
      title: doc.title,
      scope: doc.scope,
      project: doc.project,
      created: doc.created,
      updated: doc.updated,
      tags: doc.tags,
      content: doc.body,
      path: doc.relativePath,
    }
  }

  /**
   * List memory documents in the visible scope, newest first.
   * @param {object} input - optional scope and limit.
   * @param {object} [exec] - the tool run context, read for the caller's session.
   * @returns {object} summaries, totals, skipped count and problems.
   */
  list(input = {}, exec) {
    const session = sessionOf(exec)
    const scope = scopeOf(input.scope, { allowPool: true })
    const limit = limitOf(input.limit)
    const loaded = this.#load(session, scope)
    const docs = [...loaded.docs.values()].sort((left, right) => {
      if (left.updated !== right.updated) return left.updated < right.updated ? 1 : -1
      return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
    })
    const page = docs.slice(0, limit)
    return {
      memories: page.map(summaryOfList),
      total: docs.length,
      returned: page.length,
      skipped: loaded.skipped,
      problems: loaded.problems.map(formatProblem),
    }
  }

  /**
   * Change one memory document. Omitted fields keep their current value.
   * @param {string} id - memory id.
   * @param {object} input - optional content, title and tags.
   * @param {object} [exec] - the tool run context, read for the caller's session.
   * @returns {object} the saved document summary.
   */
  update(id, input = {}, exec) {
    const session = sessionOf(exec)
    assertWritable(session)
    const loaded = this.#load(session, scopeOf(input.scope, { allowPool: true }))
    const doc = this.#findIn(loaded, id)
    const hasContent = input.content !== undefined
    const hasTitle = input.title !== undefined
    const hasTags = input.tags !== undefined
    if (!hasContent && !hasTitle && !hasTags) {
      throw new MemoryError('MEMORY_INVALID', 'memory_update needs at least one of content, title or tags')
    }
    const next = { ...doc }
    if (hasContent) next.body = requireBody(input.content)
    if (hasTitle) next.title = requireTitle(input.title)
    if (hasTags) next.tags = normalizeTags(input.tags)
    if (next.body === doc.body && next.title === doc.title && sameTags(next.tags, doc.tags)) {
      throw new MemoryError('MEMORY_INVALID', 'memory_update changed nothing')
    }
    next.updated = new Date().toISOString()
    this.#write(next)
    this.#note('更新「' + next.title + '」', next.path)
    return summaryOfWrite(next)
  }

  /**
   * Delete one memory document.
   * @param {string} id - memory id.
   * @param {object} [exec] - the tool run context, read for the caller's session.
   * @returns {object} what was removed and the history caveat.
   */
  forget(id, input = {}, exec) {
    const session = sessionOf(exec)
    assertWritable(session)
    const loaded = this.#load(session, scopeOf(input.scope, { allowPool: true }))
    const doc = this.#findIn(loaded, id)
    try {
      removeDocument(doc.path)
    } catch (error) {
      throw new MemoryError('MEMORY_IO', 'cannot delete ' + doc.relativePath + ': ' + messageOf(error))
    }
    this.#note('删除「' + doc.title + '」', doc.path)
    return {
      id: doc.id,
      title: doc.title,
      removed: true,
      note: 'Session history and earlier context snapshots are not modified.',
    }
  }

  /**
   * Write one candidate into the pool.
   *
   * A candidate is memory the assistant believes is worth keeping before any
   * instruction asks for it. It sits in `pool/` — outside every recall path —
   * until the user publishes it; publishing renames it into one of the two scopes.
   * @param {{title: unknown, content: unknown, tags?: unknown, id?: unknown}} input - the candidate.
   * @param {object} [exec] - the tool run context, read for the caller's session.
   * @returns {object} the saved candidate summary.
   * @throws {MemoryError} when the candidate is unusable or the id is taken.
   */
  createCandidate(input = {}, exec) {
    assertWritable(sessionOf(exec))
    const title = requireTitle(input.title)
    const body = requireBody(input.content)
    const tags = normalizeTags(input.tags)
    const loaded = this.#load(sessionOf(exec), 'pool')
    const id = this.#candidateId(input.id, title, loaded)
    const path = documentPath({ root: this.#root, scope: 'pool', id })
    const now = new Date().toISOString()
    const doc = {
      id,
      title,
      created: now,
      updated: now,
      tags,
      body,
      path,
      relativePath: relativePath(this.#root, path),
      scope: 'pool',
      project: '',
    }
    this.#write(doc)
    this.#note('新增候选「' + doc.title + '」', path)
    return summaryOfWrite(doc)
  }

  /**
   * Publish one pooled candidate into user or project memory.
   * @param {string} id - candidate id.
   * @param {{scope?: unknown, confirm?: unknown}} [input] - the destination scope and the user's confirmation.
   * @param {object} [exec] - the tool run context, read for the caller's session.
   * @returns {object} the published document summary.
   * @throws {MemoryError} when the candidate is missing, the target exists, or the move fails.
   */
  publish(id, input = {}, exec) {
    const session = sessionOf(exec)
    assertWritable(session)
    if (input.confirm !== true) {
      throw new MemoryError('MEMORY_CONFIRM', 'memory_publish needs confirm: true, and the user must have agreed to keep this candidate')
    }
    const scope = scopeOf(input.scope, { required: true })
    const projectId = scope === 'project' ? this.#projectIdForWrite(session) : undefined
    const doc = this.#findIn(this.#load(session, 'pool'), id)
    const target = documentPath({ root: this.#root, scope, projectId, id: doc.id })
    if (existsSync(target)) {
      throw new MemoryError('MEMORY_EXISTS', 'memory "' + doc.id + '" already exists at ' + relativePath(this.#root, target) + '; use memory_update to change it instead of publishing over it')
    }
    try {
      moveDocument(doc.path, target)
    } catch (error) {
      throw new MemoryError('MEMORY_IO', 'cannot publish ' + doc.relativePath + ': ' + messageOf(error))
    }
    this.#note('发布「' + doc.title + '」到' + (scope === 'project' ? '项目' : '用户'), [doc.path, target])
    return summaryOfWrite({
      ...doc,
      scope,
      project: projectId ?? '',
      path: target,
      relativePath: relativePath(this.#root, target),
    })
  }

  /** Derive the id for one candidate, numbering a repeat title. */
  #candidateId(value, title, loaded) {
    if (value !== undefined) {
      const id = requireId(value)
      if (loaded.docs.has(id)) {
        throw new MemoryError('MEMORY_EXISTS', 'memory candidate "' + id + '" is already in the pool; publish or delete it first')
      }
      return id
    }
    const stem = slugOrTimestamp(title)
    if (!loaded.docs.has(stem)) return stem
    for (let index = 2; index <= 9; index += 1) {
      const candidate = stem + '-' + index
      if (!loaded.docs.has(candidate)) return candidate
    }
    throw new MemoryError('MEMORY_EXISTS', 'too many candidates named like "' + stem + '"; pass an explicit id')
  }

  /** Resolve the project id required by a project-scope write. */
  #projectIdForWrite(session) {
    const projectId = projectIdOf(session)
    if (projectId === undefined) {
      throw new MemoryError('MEMORY_PROJECT_REQUIRED', 'project memory needs a project directory; this session has no cwd')
    }
    return projectId
  }

  /** Find one document by id in the visible scope. */
  #find(id, session, scope) {
    const loaded = this.#load(session, scope)
    return this.#findIn(loaded, id)
  }

  /** Find one document by id in an already loaded scope. */
  #findIn(loaded, id) {
    const value = requireId(id)
    if (loaded.conflicts.has(value)) {
      throw new MemoryError('MEMORY_ID_CONFLICT', conflictMessage(value, loaded.conflicts.get(value)))
    }
    const doc = loaded.docs.get(value)
    if (doc === undefined) throw new MemoryError('MEMORY_NOT_FOUND', notFound(value, loaded.skipped))
    return doc
  }

  /** The directories visible to one session for the requested scope. */
  #scopesFor(session, scope) {
    const projectId = projectIdOf(session)
    if (scope === 'pool') return [{ scope: 'pool', projectId: undefined }]
    if (scope === 'user') return [{ scope: 'user', projectId: undefined }]
    if (scope === 'project') {
      if (projectId === undefined) {
        throw new MemoryError('MEMORY_PROJECT_REQUIRED', 'project memory needs a project directory; this session has no cwd')
      }
      return [{ scope: 'project', projectId }]
    }
    const scopes = [{ scope: 'user', projectId: undefined }]
    if (projectId !== undefined) scopes.push({ scope: 'project', projectId })
    return scopes
  }

  /** Load every document visible to one session, with problems and duplicates. */
  #load(session, scope) {
    const scopes = this.#scopesFor(session, scope)
    const listed = listDocuments({ root: this.#root, scopes })
    const docs = new Map()
    const conflicts = new Map()
    const skipped = new Set(listed.problems.map(problem => problem.path))
    const problems = listed.problems.map(problem => ({
      path: relativePath(this.#root, problem.path),
      reason: problem.reason,
    }))

    for (const entry of listed.files) {
      const relative = relativePath(this.#root, entry.path)
      try {
        const doc = this.#toDoc(entry)
        if (docs.has(doc.id)) {
          const first = docs.get(doc.id)
          docs.delete(doc.id)
          const paths = conflicts.get(doc.id) ?? [first.relativePath]
          paths.push(relative)
          conflicts.set(doc.id, paths)
          skipped.add(first.path)
          skipped.add(entry.path)
          problems.push({ path: relative, reason: 'duplicate id "' + doc.id + '" (also ' + first.relativePath + ')' })
          continue
        }
        if (conflicts.has(doc.id)) {
          conflicts.get(doc.id).push(relative)
          skipped.add(entry.path)
          problems.push({ path: relative, reason: 'duplicate id "' + doc.id + '"' })
          continue
        }
        docs.set(doc.id, doc)
      } catch (error) {
        skipped.add(entry.path)
        problems.push({ path: relative, reason: messageOf(error) })
      }
    }

    this.#logProblems(problems)
    return { docs, conflicts, skipped: skipped.size, problems }
  }

  /** Validate one parsed file into a document. */
  #toDoc(entry) {
    const data = entry.data ?? {}
    const id = requireId(data.id)
    const title = requireTitle(data.title)
    const body = requireBody(entry.body)
    const tags = normalizeTags(data.tags)
    const created = isoOr(data.created, entry.mtime)
    const updated = isoOr(data.updated, entry.mtime)
    return {
      id,
      title,
      created,
      updated,
      tags,
      body,
      path: entry.path,
      relativePath: relativePath(this.#root, entry.path),
      scope: entry.scope,
      project: entry.projectId ?? '',
    }
  }

  /**
   * Tell the snapshot what this write meant.
   * @param {string} text - one short line, such as `发布「部署约定」到项目`.
   * @param {string | string[]} paths - the absolute paths the write touched.
   * @returns {void}
   */
  #note(text, paths) {
    this.#notes?.record(text, paths)
  }

  /** Write one document, wrapping filesystem failures. */
  #write(doc) {
    try {
      writeDocument(doc.path, doc)
    } catch (error) {
      throw new MemoryError('MEMORY_IO', 'cannot write ' + doc.relativePath + ': ' + messageOf(error))
    }
  }

  /** Warn once per distinct problem signature. */
  #logProblems(problems) {
    if (problems.length === 0) {
      this.#problemSignature = ''
      return
    }
    const signature = problems.map(problem => problem.path + ':' + problem.reason).join('|')
    if (signature === this.#problemSignature) return
    this.#problemSignature = signature
    const sample = problems.map(problem => problem.path + ' (' + problem.reason + ')').join('; ')
    this.#logger?.warn?.('token-fish: ' + problems.length + ' memory file(s) skipped: ' + sample)
  }
}
