/**
 * Model-facing task tools: create, read, change, and close.
 *
 * Each tool states where its own boundary is — what to record, what to carry out
 * for the current task instead, and what the user has to confirm first — because
 * that is the text the model reads when it decides to call one.
 *
 * @module dsh-token-fish/task/tools
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { renderRoster, renderTask } from './service.js'

/** The acceptance criteria parameter, shared by the two tools that set it. */
const ACCEPTANCE = {
  type: 'array',
  items: { type: 'string' },
  description:
    '验收标准：什么算做完，1 到 5 条，每条要能被别人独立判断真假（指向文件、命令或可打开的结果）。'
    + '不要写「完善」「优化」这类无法判定的词；写不出验收标准说明还没想清楚，先问用户，不要建空任务。',
}

/** The priority parameter. */
const PRIORITY = {
  type: 'string',
  enum: ['low', 'normal', 'high'],
  description: '优先级，决定任务板上的排序；不传按 normal。',
}

/** One statement object as a tool returns it. */
const STATEMENT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    current: { type: 'string' },
    next: { type: 'string' },
    at: { type: 'string' },
  },
}

/** One result object as a tool returns it. */
const RESULT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    summary: { type: 'string' },
    proof: { type: 'array', items: { type: 'string' } },
  },
}

/** One task as a tool returns it. */
const TASK = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string' },
    title: { type: 'string' },
    acceptance: { type: 'array', items: { type: 'string' } },
    priority: { type: 'string' },
    done: { type: 'boolean' },
    doneAt: { type: 'string' },
    statement: STATEMENT,
    result: RESULT,
    projectId: { type: 'string' },
    createdAt: { type: 'string' },
  },
}

/** Declare one tool result shape. */
const output = properties => ({ type: 'object', additionalProperties: false, properties })

const ONE = output({ action: { type: 'string' }, task: TASK, now: { type: 'string' } })
const MANY = output({
  action: { type: 'string' },
  tasks: { type: 'array', items: TASK },
  total: { type: 'number' },
  skipped: { type: 'number' },
  now: { type: 'string' },
})
const GONE = output({ action: { type: 'string' }, id: { type: 'string' }, task: TASK, now: { type: 'string' } })

/**
 * Render one failure as a single line safe for a log.
 * @param {unknown} error - thrown value.
 * @returns {string} its message.
 */
function message(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Wrap one tool body with the failure log: every refusal is recorded, because a
 * repeated refusal is a signal about the tool description itself.
 * @param {string} name - the tool name.
 * @param {{warn?: (message: string) => void, info?: (message: string) => void} | undefined} logger - the logger.
 * @param {(args: object, exec: object) => object | Promise<object>} run - the tool body.
 * @returns {(args: object, exec: object) => Promise<object>} the guarded body.
 */
function guarded(name, logger, run) {
  return async (args, exec) => {
    try {
      return await run(args, exec)
    } catch (error) {
      logger?.info?.('token-fish: ' + name + ' failed: ' + message(error))
      throw error
    }
  }
}

/**
 * Register the task tools in the calling context's scope.
 * @param {import('@deepseek-ai/cordis').Context} ctx - context owning the tools registry.
 * @param {import('./service.js').TaskService} service - task source.
 * @param {{warn?: (message: string) => void, info?: (message: string) => void}} [logger] - logger for failed calls.
 * @returns {() => void} the registration disposer.
 */
export function registerTaskTools(ctx, service, logger) {
  const disposers = [
    ctx.tools.register(defineTool({
      name: 'task_create',
      description:
        '记录一条需要持续跟踪的任务。判据是"这件事以后还要回来看吗"，不是"看起来难不难"：'
        + '问答、一次就能做完且不用回看的请求，直接做，不要建任务。'
        + '任务只记目标、验收、状态和结果；执行步骤用 todo_write，定时用 schedule_*，后台运行用 job_*。'
        + '建之前先 task_list 看一眼，同一件事不要建两条。',
      parameters: {
        title: {
          type: 'string',
          required: true,
          description: '一句话：这件事是什么、用户最终要拿到什么。不超过 120 字。',
        },
        acceptance: { ...ACCEPTANCE, required: true },
        priority: PRIORITY,
      },
      output: { schema: ONE, render: (_args, value) => [{ type: 'text', text: renderTask(value.task, value.now) }] },
      execute: guarded('task_create', logger, (args, exec) => ({
        action: 'created',
        task: service.create(args, exec),
        now: new Date().toISOString(),
      })),
    })),
    ctx.tools.register(defineTool({
      name: 'task_list',
      description:
        '查看任务：不带 id 时列出任务（未完成在前，按优先级和创建时间排序）；带 id 时返回那一条的完整内容，'
        + '包括验收标准、当前陈述、已完成任务的结果与凭据。动手前、结案前都先读一遍。',
      parameters: {
        id: { type: 'string', description: '任务 id（T-YYYYMMDD-xxxx）；给出时返回这一条的全部内容。' },
        status: { type: 'string', enum: ['todo', 'done'], description: '只看未完成或只看已完成。' },
        query: { type: 'string', description: '在标题和验收标准里找这个词。' },
        projectId: { type: 'string', description: '只看某个项目；传 "current" 表示当前工作目录所属的项目。' },
        limit: { type: 'integer', description: '最多返回几条；省略则返回全部匹配。' },
      },
      output: {
        schema: MANY,
        render: (args, value) => [{
          type: 'text',
          text: [
            renderRoster(value.tasks, { total: value.total, now: value.now, query: args?.query }),
            value.skipped > 0 ? '另有 ' + value.skipped + ' 个任务文件读不出来，检查任务目录。' : '',
          ].filter(line => line.length > 0).join('\n\n'),
        }],
      },
      execute: guarded('task_list', logger, (args, exec) => {
        service.remember(exec?.agent)
        if (typeof args?.id === 'string' && args.id.length > 0) {
          return { action: 'read', tasks: [service.get(args.id)], total: 1, skipped: 0, now: new Date().toISOString() }
        }
        const listed = service.list(args, exec)
        return { action: 'listed', tasks: listed.views, total: listed.total, skipped: listed.problems, now: new Date().toISOString() }
      }),
    })),
    ctx.tools.register(defineTool({
      name: 'task_update',
      description:
        '改一条还没完成的任务：标题、验收标准、优先级，或者它的状态陈述。'
        + '状态陈述写的是"现在在哪、下一步做什么"，覆盖不追加，换阶段才更新——不要每一步都改。'
        + '已完成的任务不可修改；要扩展就建新任务。',
      parameters: {
        id: { type: 'string', required: true, description: '任务 id。' },
        title: { type: 'string', description: '新的标题；不传则保留。' },
        acceptance: { ...ACCEPTANCE, description: ACCEPTANCE.description + '整组替换：不传则保留。' },
        priority: PRIORITY,
        statement: {
          type: 'string',
          description: '当前在哪，一句话，写位置不写过程（"等用户确认检索方案"，不是"我读了三个文件"）。传空串即清除整段陈述。',
        },
        nextStep: {
          type: 'string',
          description: '下一步做什么，只有一步；要列三步以上，那属于 todo_write。传空串即清除。',
        },
      },
      output: { schema: ONE, render: (_args, value) => [{ type: 'text', text: renderTask(value.task, value.now) }] },
      execute: guarded('task_update', logger, (args, exec) => ({
        action: 'updated',
        task: service.update(args.id, args, exec),
        now: new Date().toISOString(),
      })),
    })),
    ctx.tools.register(defineTool({
      name: 'task_close',
      description:
        '结案：action="done" 表示做完，必须逐条给出凭据，凭据条数与验收标准条数一一对应；'
        + 'action="delete" 表示撤掉一条本来就不该存在的任务，只有用户明确不要了才用。'
        + '做不完、卡住、不想做的，留在板上并更新状态陈述——做不完只能表现为"还没完成"，不能表现为"从来没有过"。',
      parameters: {
        id: { type: 'string', required: true, description: '任务 id。' },
        action: { type: 'string', required: true, enum: ['done', 'delete'], description: 'done 结案并留凭据；delete 撤掉任务且不留痕。' },
        summary: { type: 'string', description: '实际做成了什么，一句话，不复述过程；action="done" 时必填。' },
        proof: {
          type: 'array',
          items: { type: 'string' },
          description:
            '凭据，与验收标准按位置一一对应，条数必须相等。每条指向现在还成立的东西：文件路径、命令结果、测试结果。'
            + '验证不了的那一条，明说验证不了，不要编。',
        },
      },
      output: {
        schema: GONE,
        render: (_args, value) => [{
          type: 'text',
          text: value.task === undefined
            ? '已撤掉任务 ' + value.id
            : '已结案 ' + value.task.id + '：' + value.task.result.summary,
        }],
      },
      execute: guarded('task_close', logger, (args, exec) => {
        const outcome = service.close(args.id, args, exec)
        if (outcome.removed) return { action: 'removed', id: args.id }
        return { action: 'done', task: outcome.view, now: new Date().toISOString() }
      }),
    })),
  ]
  return () => {
    for (const dispose of disposers) dispose()
  }
}
