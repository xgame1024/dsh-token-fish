/**
 * What a task means, how the board renders it, and the service that serves both.
 *
 * The rule half is pure by design — no filesystem, no clock of its own. The time
 * comes in as a parameter so a test can pin it, and every refusal is a `TaskError`
 * with a code the tool layer reports unchanged. The rendering half turns a view
 * into text and touches no files. The service class wires both to the store and
 * to one agent scope.
 *
 * @module dsh-token-fish/task
 */

import { Service } from '@deepseek-ai/cordis'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { isSubagent, projectIdOf } from '../share/project.js'
import { CODES, LIMITS, PRIORITIES, TaskError, listTasks, newTaskId, readTask, removeTask, scanTasks, taskPath, writeTask } from './store.js'

// ---- what a task means (pure) ----
/**
 * @typedef {'low' | 'normal' | 'high'} TaskPriority
 * @typedef {{current: string, next?: string, at: string}} TaskStatement
 * @typedef {{summary: string, proof: string[]}} TaskResult
 * @typedef {{
 *   id: string,
 *   title: string,
 *   acceptance: string[],
 *   priority: TaskPriority,
 *   statement?: TaskStatement,
 *   doneAt: string | null,
 *   result: TaskResult | null,
 *   projectId?: string,
 *   createdAt: string,
 * }} Task
 */

/**
 * Read one line a caller supplied.
 * @param {unknown} value - the supplied value.
 * @param {string} key - the parameter name, for the message.
 * @param {number} max - the longest accepted line.
 * @returns {string} the line.
 * @throws {TaskError} with code `invalid` when the value is not usable.
 */
function requireLine(value, key, max) {
  if (value === undefined || value === null) throw new TaskError(CODES.invalid, '"' + key + '" cannot be empty')
  if (typeof value !== 'string') throw new TaskError(CODES.invalid, '"' + key + '" must be a string')
  const text = value.replace(/\s+/gu, ' ').trim()
  if (text.length === 0) throw new TaskError(CODES.invalid, '"' + key + '" cannot be empty')
  if ([...text].length > max) throw new TaskError(CODES.invalid, '"' + key + '" is longer than ' + max + ' characters')
  return text
}

/**
 * Read one list of lines a caller supplied.
 * @param {unknown} value - the supplied value.
 * @param {string} key - the parameter name, for the message.
 * @param {{min: number, max: number, item: number}} shape - the accepted length and item length.
 * @returns {string[]} the lines.
 * @throws {TaskError} with code `invalid` when the list is unusable.
 */
function requireList(value, key, shape) {
  const list = value === undefined || value === null ? [] : value
  if (!Array.isArray(list)) throw new TaskError(CODES.invalid, '"' + key + '" must be a list of strings')
  const plural = count => count + (count === 1 ? ' entry' : ' entries')
  if (shape.min === shape.max && list.length !== shape.min) {
    throw new TaskError(CODES.invalid, '"' + key + '" needs exactly ' + plural(shape.min) + ', one per acceptance criterion, in the same order')
  }
  if (list.length < shape.min) {
    const hint = key === 'acceptance' ? '; write the conditions that make this task done, or ask the user what they are' : ''
    throw new TaskError(CODES.invalid, '"' + key + '" needs at least ' + plural(shape.min) + hint)
  }
  if (list.length > shape.max) {
    throw new TaskError(CODES.invalid, '"' + key + '" holds more than ' + plural(shape.max) + '; split the task or keep the criteria per deliverable')
  }
  return list.map((entry, index) => {
    try {
      return requireLine(entry, key + '[' + index + ']', shape.item)
    } catch (error) {
      throw new TaskError(CODES.invalid, 'entry ' + (index + 1) + ' of "' + key + '": ' + /** @type {Error} */ (error).message)
    }
  })
}

/**
 * Read one priority a caller supplied.
 * @param {unknown} value - the supplied value.
 * @param {TaskPriority} fallback - the priority to use when none was supplied.
 * @returns {TaskPriority} the priority.
 * @throws {TaskError} with code `invalid` when the value is not a priority.
 */
function requirePriority(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  if (!PRIORITIES.includes(String(value))) {
    throw new TaskError(CODES.invalid, '"priority" must be one of ' + PRIORITIES.join(', '))
  }
  return /** @type {TaskPriority} */ (String(value))
}

/**
 * The status a task is in. There are two, and the second one is a timestamp.
 * @param {Task} task - the task.
 * @returns {'todo' | 'done'} the status.
 */
export function statusOf(task) {
  return task.doneAt === null ? 'todo' : 'done'
}

/**
 * Project one task onto the shape the board and the tools show.
 *
 * One shape, not two: the renderers, the tool schemas and the model-facing text
 * all read this, so a field can never be present in one place and missing in
 * another. Absent values are absent — a view never carries a null.
 * @param {Task} task - the stored task.
 * @returns {object} the view.
 */
export function viewOf(task) {
  const view = {
    id: task.id,
    title: task.title,
    acceptance: [...task.acceptance],
    priority: task.priority,
    done: task.doneAt !== null,
    createdAt: task.createdAt,
  }
  if (task.doneAt !== null) view.doneAt = task.doneAt
  if (task.statement !== undefined) view.statement = { ...task.statement }
  if (task.result !== null) view.result = { summary: task.result.summary, proof: [...task.result.proof] }
  if (task.projectId !== undefined) view.projectId = task.projectId
  return view
}

/**
 * How long a task has been on the board, in whole days.
 * @param {Task} task - the task.
 * @param {string} now - the current time.
 * @returns {number} the days since the task was created, never negative.
 */
export function ageInDays(task, now) {
  const since = Date.parse(task.createdAt)
  const at = Date.parse(now)
  if (Number.isNaN(since) || Number.isNaN(at)) return 0
  return Math.max(0, Math.floor((at - since) / 86_400_000))
}

/**
 * Build one task from a create call.
 * @param {object} input - the validated tool arguments.
 * @param {{id: string, projectId?: string, now: string}} context - the id to use, the project the caller works in, and the current time.
 * @returns {Task} the task, not yet stored.
 */
export function createTask(input, context) {
  const task = {
    id: context.id,
    title: requireLine(input?.title, 'title', LIMITS.title),
    acceptance: requireList(input?.acceptance, 'acceptance', { min: 1, max: LIMITS.acceptanceCount, item: LIMITS.acceptance }),
    priority: requirePriority(input?.priority, 'normal'),
    doneAt: null,
    result: null,
    createdAt: context.now,
  }
  if (context.projectId !== undefined) task.projectId = context.projectId
  return task
}

/**
 * Patch a stored task, refusing anything that would rewrite a finished record.
 * @param {Task} task - the stored task.
 * @param {object} input - the validated tool arguments; absent fields keep their value.
 * @param {string} now - the current time.
 * @returns {Task} the patched task.
 * @throws {TaskError} with code `invalid` when the input is unusable or the task is done.
 */
export function patchTask(task, input, now) {
  if (task.doneAt !== null) {
    throw new TaskError(CODES.invalid, 'task ' + task.id + ' is already done; a finished record cannot be rewritten — create a new task to extend the work')
  }
  const next = { ...task }
  if (input?.title !== undefined) next.title = requireLine(input.title, 'title', LIMITS.title)
  if (input?.acceptance !== undefined) {
    next.acceptance = requireList(input.acceptance, 'acceptance', { min: 1, max: LIMITS.acceptanceCount, item: LIMITS.acceptance })
  }
  if (input?.priority !== undefined) next.priority = requirePriority(input.priority, next.priority)

  const setsStatement = input?.statement !== undefined
  const setsNext = input?.nextStep !== undefined
  if (setsStatement || setsNext) {
    if (setsStatement && String(input.statement).trim().length === 0) {
      if (setsNext && String(input.nextStep).trim().length > 0) {
        throw new TaskError(CODES.invalid, 'clearing "statement" and setting "nextStep" in one call contradicts itself; clear the statement, or update it')
      }
      delete next.statement
      return next
    }
    const current = setsStatement
      ? requireLine(input.statement, 'statement', LIMITS.statement)
      : next.statement?.current
    if (current === undefined) {
      throw new TaskError(CODES.invalid, '"nextStep" needs a "statement" to belong to; supply both, or only the statement')
    }
    const statement = { current, at: now }
    const previousNext = next.statement?.next
    if (setsNext) {
      const text = String(input.nextStep).trim()
      if (text.length > 0) statement.next = requireLine(input.nextStep, 'nextStep', LIMITS.next)
    } else if (previousNext !== undefined) {
      statement.next = previousNext
    }
    next.statement = statement
  }
  return next
}

/**
 * Close a task: finish it against its acceptance criteria, or remove it.
 *
 * Numbering the proofs by position is the whole gate. It is cheap, it is
 * mechanical, and it turns "I forgot one criterion" into a refusal instead of an
 * explanation.
 *
 * @param {Task} task - the stored task.
 * @param {{action?: string, summary?: unknown, proof?: unknown}} input - the close arguments.
 * @param {string} now - the current time.
 * @returns {{removed: false, task: Task} | {removed: true}} the outcome.
 * @throws {TaskError} with code `invalid` when the close is not acceptable.
 */
export function closeTask(task, input, now) {
  const action = String(input?.action ?? '')
  if (action === 'delete') return { removed: true }
  if (action !== 'done') {
    throw new TaskError(CODES.invalid, '"action" must be "done" or "delete"')
  }
  if (task.doneAt !== null) {
    throw new TaskError(CODES.invalid, 'task ' + task.id + ' is already done (' + task.doneAt + ')')
  }

  const summary = requireLine(input?.summary, 'summary', LIMITS.summary)
  const proof = requireList(input?.proof, 'proof', { min: task.acceptance.length, max: task.acceptance.length, item: LIMITS.proof })

  for (const [index, criterion] of task.acceptance.entries()) {
    if (proof[index] === undefined) {
      throw new TaskError(CODES.invalid, 'criterion ' + (index + 1) + ' ("' + criterion + '") has no proof; "proof" needs one entry per criterion, in the same order')
    }
  }

  const closed = { ...task, doneAt: now, result: { summary, proof } }
  delete closed.statement
  return { removed: false, task: closed }
}

// ---- how a board renders it ----
/** Priority order used by the board: the most urgent first. */
const RANK = { high: 0, normal: 1, low: 2 }

/** Heading of the prompt block. */
const HEADING = '## 任务板'

/** What the reader is supposed to do with the block. */
const FOOTER = '详情用 task_list 带 id；结案用 task_close。'

/** How one status prints. */
const STATUS_LABEL = { todo: '未完成', done: '已完成' }

/**
 * Render the month and day of one timestamp.
 * @param {string} at - the timestamp.
 * @returns {string} `MM-DD`, or an empty string when the value is not a time.
 */
function dayOf(at) {
  const when = new Date(at)
  if (Number.isNaN(when.getTime())) return ''
  const pad = value => String(value).padStart(2, '0')
  return pad(when.getMonth() + 1) + '-' + pad(when.getDate())
}

/**
 * Order views the way the board shows them: the most urgent first, and the oldest
 * first within one priority.
 * @param {object[]} views - the views to order.
 * @returns {object[]} the ordered views.
 */
function boardOrder(views) {
  const rankOf = view => RANK[view.priority] ?? RANK.normal
  return [...views].sort((left, right) => {
    const byPriority = rankOf(left) - rankOf(right)
    if (byPriority !== 0) return byPriority
    const byAge = String(left.createdAt).localeCompare(String(right.createdAt))
    return byAge !== 0 ? byAge : String(left.id).localeCompare(String(right.id))
  })
}

/**
 * Render one view as the two lines the board may show.
 * @param {object} view - the view.
 * @param {string} now - the current time.
 * @returns {{head: string, statement: string | null}} the head line and the statement line.
 */
function linesOf(view, now) {
  const head = '- [' + view.priority + '] ' + view.id + ' ' + view.title
    + ' · 验收 ' + view.acceptance.length + ' 条'
    + ' · 已挂 ' + ageInDays(view, now) + ' 天'
  if (view.statement === undefined) return { head, statement: null }
  const parts = ['当前：' + view.statement.current]
  if (view.statement.next !== undefined) parts.push('下一步：' + view.statement.next)
  const day = dayOf(view.statement.at)
  return { head, statement: '    ' + parts.join('；') + (day.length === 0 ? '' : '（' + day + '）') }
}

/**
 * Render the prompt block for one library.
 * @param {object[]} views - every task, as views.
 * @param {{now: string}} options - the current time.
 * @returns {string} the block, or an empty string when there is nothing to say.
 */
export function renderBoard(views, options) {
  const now = options.now
  const open = boardOrder(views.filter(view => view.done !== true))
  const done = views.length - open.length
  if (open.length === 0 && done === 0) return ''

  const blocks = [HEADING, '未完成 ' + open.length + ' · 已完成 ' + done]
  const body = []
  for (const view of open) {
    const entry = linesOf(view, now)
    body.push(entry.head)
    if (entry.statement !== null) body.push(entry.statement)
  }
  if (body.length > 0) blocks.push(body.join('\n'))
  blocks.push(FOOTER)
  return blocks.join('\n')
}

/**
 * Render one task in full: what it asks for, how it is judged, and where it stands.
 * @param {object} view - the view.
 * @param {string} now - the current time.
 * @returns {string} the text.
 */
export function renderTask(view, now) {
  const blocks = [view.id + ' ' + view.title]
  const status = view.done === true ? 'done' : 'todo'
  const facts = ['状态：' + STATUS_LABEL[status], '优先级：' + view.priority, '已挂 ' + ageInDays(view, now) + ' 天']
  if (view.projectId !== undefined) facts.push('项目：' + view.projectId)
  blocks.push(facts.join(' · '))

  blocks.push('验收标准（' + view.acceptance.length + '）：\n'
    + view.acceptance.map((criterion, index) => '  ' + (index + 1) + '. ' + criterion).join('\n'))

  if (view.statement !== undefined) {
    const parts = ['当前：' + view.statement.current]
    if (view.statement.next !== undefined) parts.push('下一步：' + view.statement.next)
    blocks.push(parts.join('；') + '（' + dayOf(view.statement.at) + '）')
  }

  if (view.result !== undefined) {
    blocks.push('结果：' + view.result.summary + '\n完成于 ' + dayOf(view.doneAt))
    blocks.push('凭据：\n' + view.result.proof.map((entry, index) => '  ' + (index + 1) + '. ' + view.acceptance[index] + ' → ' + entry).join('\n'))
  }
  return blocks.join('\n\n')
}

/**
 * Render a page of tasks as the roster a list call returns.
 * @param {object[]} views - the views to show.
 * @param {{total: number, now: string, query?: string}} options - the total matching count, the current time, and the query when one was given.
 * @returns {string} the text.
 */
export function renderRoster(views, options) {
  const heading = views.length === options.total
    ? '任务（' + options.total + '）'
    : '任务（' + views.length + ' / ' + options.total + '）'
  if (views.length === 0) {
    return options.query === undefined || options.query.length === 0
      ? '没有匹配的任务'
      : '没有匹配「' + options.query + '」的任务'
  }
  const body = boardOrder(views).map(view => {
    const facts = [STATUS_LABEL[view.done === true ? 'done' : 'todo'], '验收 ' + view.acceptance.length + ' 条']
    if (view.done !== true) facts.push('已挂 ' + ageInDays(view, options.now) + ' 天')
    return '- ' + view.id + ' ' + view.title + ' · ' + facts.join(' · ')
  })
  return heading + ':\n' + body.join('\n')
}

// ---- the service that serves both ----
/** Name the service is registered under; also the `isolate` realm key, were this service isolated. */
export const SERVICE_NAME = 'fishTasks'

/** Render one failure as a single line safe for a log. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** The current time, in the one form the store accepts. */
function nowIso() {
  return new Date().toISOString()
}

/** Task management for one agent composition. */
export class TaskService extends Service {
  #directory
  /** @type {{warn?: (message: string) => void} | undefined} */
  #logger
  /** What each write meant, for the snapshot that follows it. */
  #notes
  /** Session id to the project its working directory names, learned once. */
  #projects = new Map()
  /** Agent scope key to session id, learned from `agent/created` and tool calls. */
  #scopes = new WeakMap()
  /** The last parsed library, reused while the directory fingerprint is unchanged. */
  #loaded
  /** Last board handed to each scope, returned when the library is momentarily unreadable. */
  #texts = new WeakMap()
  /** Signature of the problems last reported, so one broken file warns once. */
  #problemSignature = ''

  /**
   * Register the service.
   * @param {import('@deepseek-ai/cordis').Context} ctx - the row's context.
   * @param {{logger?: {warn?: (message: string) => void}, notes?: {record: (text: string, paths: string | string[]) => void}, directory: string}} options - logger, the notes channel a write records into, and the absolute task directory.
   */
  constructor(ctx, { logger, notes, directory } = {}) {
    super(ctx, SERVICE_NAME)
    this.#logger = logger
    this.#notes = notes
    this.#directory = directory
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

  /**
   * Learn which session one agent scope belongs to, so the prompt section can
   * resolve the project an assembly is working in.
   * @param {import('@deepseek-ai/dsh-agent').Agent} agent - the live agent.
   */
  remember(agent) {
    const session = agent?.session
    if (session === undefined || session === null) return
    this.register(session)
    const scope = agent?.ctx === undefined ? undefined : scopeOf(agent.ctx)
    if (scope !== undefined) this.#scopes.set(scope, String(session.id))
  }

  /**
   * Remember one session's project and whether it belongs to a subagent.
   * @param {{id: unknown, header?: {cwd?: string, origin?: string, delegationDepth?: number}}} session - the agent's session.
   */
  register(session) {
    const id = session?.id
    if (id === undefined || id === null) return
    const key = String(id)
    if (!this.#projects.has(key)) this.#projects.set(key, projectIdOf(session))
  }

  /**
   * Render the board for one assembly. Never throws: a failure in the library
   * would otherwise fail the model step, and the fallback is per scope.
   * @param {object} [scope] - the assembling scope key.
   * @returns {string} the board block, or this scope's last rendered block.
   */
  boardFor(scope) {
    try {
      const text = renderBoard(this.#load().tasks.map(viewOf), { now: nowIso() })
      if (scope !== undefined) this.#texts.set(scope, text)
      return text
    } catch (error) {
      this.#logger?.warn?.('token-fish: cannot read the task board: ' + messageOf(error))
    }
    return scope === undefined ? '' : this.#texts.get(scope) ?? ''
  }

  /**
   * List the tasks that match one filter.
   * @param {{status?: string, query?: string, projectId?: string, limit?: number}} [input] - the filter.
   * @param {object} [exec] - the tool run context, read for the caller's session.
   * @returns {{views: object[], total: number, problems: number}} the page, the total matching count, and how many files were unusable.
   */
  list(input, exec) {
    const loaded = this.#load()
    let rows = loaded.tasks
    if (input?.status === 'todo' || input?.status === 'done') {
      rows = rows.filter(task => statusOf(task) === input.status)
    }
    const project = this.#projectFilter(input?.projectId, exec)
    if (project !== null) rows = rows.filter(task => task.projectId === project)
    const query = typeof input?.query === 'string' ? input.query.trim().toLowerCase() : ''
    if (query.length > 0) {
      rows = rows.filter(task => (task.title + ' ' + task.acceptance.join(' ')).toLowerCase().includes(query))
    }
    const limit = this.#limitOf(input?.limit)
    return { views: (limit === undefined ? rows : rows.slice(0, limit)).map(viewOf), total: rows.length, problems: loaded.problems.length }
  }

  /**
   * Read one task from disk, so a hand edit is visible on the next call.
   * @param {string} id - the task id.
   * @returns {object} the view.
   * @throws {TaskError} when no task holds that id.
   */
  get(id) {
    return viewOf(this.#require(id))
  }

  /**
   * Create one task for the calling session.
   * @param {object} input - the create arguments.
   * @param {object} [exec] - the tool run context.
   * @returns {object} the view.
   */
  create(input, exec) {
    this.#assertWriter(exec)
    const session = exec?.agent?.session
    const task = createTask(input, {
      id: newTaskId(),
      projectId: session === undefined ? undefined : projectIdOf(session),
      now: nowIso(),
    })
    writeTask(this.#directory, task)
    this.#loaded = undefined
    this.#note('新增任务「' + task.title + '」', taskPath(this.#directory, task.id))
    return viewOf(task)
  }

  /**
   * Patch one task.
   * @param {string} id - the task id.
   * @param {object} input - the patch arguments; absent fields keep their value.
   * @param {object} [exec] - the tool run context.
   * @returns {object} the view.
   */
  update(id, input, exec) {
    this.#assertWriter(exec)
    const task = this.#require(id)
    const next = patchTask(task, input, nowIso())
    writeTask(this.#directory, next)
    this.#loaded = undefined
    this.#note('更新任务「' + next.title + '」', taskPath(this.#directory, next.id))
    return viewOf(next)
  }

  /**
   * Finish or remove one task.
   * @param {string} id - the task id.
   * @param {{action?: string, summary?: unknown, proof?: unknown}} input - the close arguments.
   * @param {object} [exec] - the tool run context.
   * @returns {{removed: boolean, view?: object}} the outcome.
   */
  close(id, input, exec) {
    this.#assertWriter(exec)
    const task = this.#require(id)
    const outcome = closeTask(task, input, nowIso())
    this.#loaded = undefined
    if (outcome.removed) {
      removeTask(this.#directory, id)
      this.#note('删除任务「' + task.title + '」', taskPath(this.#directory, id))
      return { removed: true }
    }
    writeTask(this.#directory, outcome.task)
    this.#note('完成任务「' + outcome.task.title + '」', taskPath(this.#directory, id))
    return { removed: false, view: viewOf(outcome.task) }
  }

  /**
   * The library this moment, parsed only when the directory fingerprint moved.
   * @returns {{tasks: import('./model.js').Task[], problems: {path: string, reason: string}[], fingerprint: string}} the listing.
   */
  #load() {
    const scan = scanTasks(this.#directory)
    if (this.#loaded !== undefined && this.#loaded.fingerprint === scan.fingerprint) return this.#loaded
    const listed = listTasks(this.#directory, scan)
    this.#report(listed.problems)
    this.#loaded = listed
    return listed
  }

  /**
   * Read one task or fail with the ids that do exist.
   * @param {string} id - the task id.
   * @returns {import('./model.js').Task} the task.
   */
  #require(id) {
    const task = readTask(this.#directory, id)
    if (task === null) throw new TaskError(CODES.notFound, 'no task holds the id ' + JSON.stringify(id) + '; task_list shows what exists')
    return task
  }

  /**
   * Resolve one project filter: an exact id, or `current` for the caller's own project.
   * @param {unknown} wanted - the supplied filter.
   * @param {object} [exec] - the tool run context.
   * @returns {string | null | undefined} the project to keep, null for all, or undefined when `current` cannot be resolved.
   */
  #projectFilter(wanted, exec) {
    if (wanted === undefined || wanted === null || wanted === '') return null
    if (wanted !== 'current') return String(wanted)
    const session = exec?.agent?.session
    if (session === undefined) return undefined
    this.register(session)
    return this.#projects.get(String(session.id)) ?? undefined
  }

  /**
   * Read one list limit, or reject it.
   *
   * There is no ceiling: a caller may ask for fewer because it wants fewer, and
   * omitting the limit lists everything.
   * @param {unknown} limit - the requested limit.
   * @returns {number | undefined} the effective limit, or undefined for all.
   * @throws {TaskError} with code `invalid` when the limit is not a positive whole number.
   */
  #limitOf(limit) {
    if (limit === undefined) return undefined
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1) {
      throw new TaskError(CODES.invalid, '"limit" must be a positive whole number')
    }
    return limit
  }

  /**
   * Refuse a write from a subagent: a delegated agent reports, it does not record.
   * @param {object} [exec] - the tool run context.
   * @throws {TaskError} with code `invalid` for a subagent session.
   */
  #assertWriter(exec) {
    const session = exec?.agent?.session
    if (session !== undefined && isSubagent(session)) {
      throw new TaskError(CODES.invalid, 'a subagent cannot change the task board; report what you found and let the delegating session record it')
    }
  }

  /**
   * Warn once about the files this library could not use.
   * @param {{path: string, reason: string}[]} problems - the unusable files.
   */
  #report(problems) {
    if (problems.length === 0) {
      this.#problemSignature = ''
      return
    }
    const signature = problems.map(problem => problem.path + '|' + problem.reason).join(';')
    if (signature === this.#problemSignature) return
    this.#problemSignature = signature
    for (const problem of problems) {
      this.#logger?.warn?.('token-fish: task file ' + problem.path + ' is unusable: ' + problem.reason)
    }
  }
}
