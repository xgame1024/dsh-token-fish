/**
 * The four model-facing learning tools: recall, check, use, submit.
 *
 * Each one states where its own boundary is — what to record, what to carry out
 * for the current task instead, and what the user has to agree to first — because
 * that is the text the model reads when it decides whether to call it. A card only
 * enters the ledger once the method has been used on a real task and helped; a
 * misfit is corrected or deleted outright.
 *
 * @module dsh-token-fish/learning/tools
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { ENFORCEMENT_KEYS } from '../rule/store.js'
import { EFFECTS } from './model.js'
import { TARGETS } from './router.js'

/** One card as a tool returns it. */
const CASE = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string' },
    title: { type: 'string' },
    conditions: { type: 'array', items: { type: 'string' } },
    symptoms: { type: 'array', items: { type: 'string' } },
    steps: { type: 'array', items: { type: 'string' } },
    target: { type: 'string' },
    uses: {
      type: 'object',
      additionalProperties: false,
      properties: {
        total: { type: 'number' },
        helped: { type: 'number' },
        noEffect: { type: 'number' },
        misfit: { type: 'number' },
      },
    },
    taskIds: { type: 'array', items: { type: 'string' } },
    projectId: { type: 'string' },
    score: { type: 'number' },
    excerpt: { type: 'string' },
    createdAt: { type: 'string' },
    updatedAt: { type: 'string' },
  },
}

/** One candidate. */
const CANDIDATE_ITEM = {
  type: 'object',
  additionalProperties: false,
  properties: {
    target: { type: 'string', required: true, enum: TARGETS, description: '交给哪个模块保存：knowledge、memory、rule 或 skill。' },
    title: { type: 'string', required: true, description: '候选条目的一句话标题。' },
    content: { type: 'string', required: true, description: '候选正文：方法、规则或流程本身。knowledge 用 Markdown，一个「## 」小节一个话题。' },
    tags: { type: 'array', items: { type: 'string' }, description: '检索别名；目标模块存标签时会用上。' },
    name: { type: 'string', description: '覆盖目标模块推导出的 id：规则名，或 kebab-case 的技能包名。' },
    triggers: { type: 'array', items: { type: 'string' }, description: '规则必填：触发条件，一行一条，命中任何一条就适用。技能不用填。' },
    enforcement: { type: 'string', enum: [...ENFORCEMENT_KEYS], description: '规则可选：约束等级，默认 must（强制）；approval 表示越界前必须先取得用户授权。' },
    whenToUse: { type: 'string', description: '技能可选：一句话说明什么时候加载它。规则不用填，规则用 triggers。' },
    description: { type: 'string', description: '技能必填：技能索引用来路由的一句话。' },
  },
}

/** One submission result. */
const SUBMIT_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    saved: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          target: { type: 'string' },
          title: { type: 'string' },
          path: { type: 'string' },
          similar: { type: 'number' },
        },
      },
    },
  },
}

/** The check's result shape. */
const CHECK_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    verdict: { type: 'string' },
    saved: { type: 'boolean' },
    observation: { type: 'string' },
    cleared: { type: 'boolean' },
    case: CASE,
    handoff: { type: 'array', items: { type: 'string' } },
  },
}

/** The recall's result shape. */
const RECALL_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    cases: { type: 'array', items: CASE },
    tasks: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          acceptance: { type: 'array', items: { type: 'string' } },
          priority: { type: 'string' },
          done: { type: 'boolean' },
          doneAt: { type: 'string' },
          projectId: { type: 'string' },
          createdAt: { type: 'string' },
          result: {
            type: 'object',
            additionalProperties: false,
            properties: {
              summary: { type: 'string' },
              proof: { type: 'array', items: { type: 'string' } },
            },
          },
          statement: {
            type: 'object',
            additionalProperties: false,
            properties: {
              current: { type: 'string' },
              next: { type: 'string' },
              at: { type: 'string' },
            },
          },
        },
      },
    },
    total: { type: 'number' },
    query: { type: 'string' },
    skipped: { type: 'number' },
  },
}

/** The reuse record's result shape. */
const USE_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    case: CASE,
    tally: {
      type: 'object',
      additionalProperties: false,
      properties: {
        helped: { type: 'number' },
        noEffect: { type: 'number' },
        total: { type: 'number' },
      },
    },
    advice: { type: 'array', items: { type: 'string' } },
    removed: { type: 'boolean' },
  },
}

/** Render one failure as a single line safe for a log. */
function message(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Wrap the tool body with the failure log: a disk problem is a warning, any other
 * refusal is ordinary information.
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
      const line = 'token-fish: ' + name + ' failed: ' + message(error)
      if (String(error?.code ?? '').endsWith('_IO')) logger?.warn?.(line)
      else logger?.info?.(line)
      throw error
    }
  }
}

/** Render one card as two or three lines. */
function caseLines(entry) {
  const lines = ['- ' + entry.id + ' [' + entry.target + '] ' + entry.title
    + '（用过 ' + entry.uses.total + ' 次，有效 ' + entry.uses.helped + '）']
  if (entry.conditions.length > 0) lines.push('    何时成立：' + entry.conditions.join('；'))
  if (entry.excerpt !== undefined) lines.push('    命中：' + entry.excerpt)
  return lines
}

/**
 * Render one recall.
 * @param {object} _args - the call arguments.
 * @param {object} value - the result.
 * @returns {object[]} the text blocks.
 */
function renderRecall(_args, value) {
  const lines = [value.total === 0
    ? '没有匹配的学习记录'
    : '学习记录（' + value.cases.length + ' / ' + value.total + '）']
  for (const entry of value.cases) lines.push(...caseLines(entry))
  if (value.tasks.length > 0) {
    lines.push('相关任务记录：')
    for (const task of value.tasks) {
      const result = task.result === undefined ? '' : '：' + task.result.summary
      lines.push('- ' + task.id + ' ' + task.title + (task.done === true ? '（已完成' + result + '）' : '（未完成）'))
    }
  }
  if (value.skipped > 0) lines.push('另有 ' + value.skipped + ' 个记录文件读不出来，检查学习目录。')
  if (value.total > 0) lines.push('用之前先核对该条的「何时成立」；用完用 learning_use 记效果。')
  return [{ type: 'text', text: lines.join('\n') }]
}

/**
 * Render one check.
 * @param {object} _args - the call arguments.
 * @param {object} value - the result.
 * @returns {object[]} the text blocks.
 */
function renderCheck(_args, value) {
  if (value.verdict === 'none') {
    return [{ type: 'text', text: '这次没有可记的内容：' + value.observation + '\n未复盘信号已清掉。' }]
  }
  const entry = value.case
  const lines = ['已记录 ' + entry.id + ' ' + entry.title]
  lines.push('归属 ' + entry.target + ' · 何时成立：' + entry.conditions.join('；') + ' · 用过 ' + entry.uses.total + ' 次（有效 ' + entry.uses.helped + '）')
  if (value.handoff.length > 0) {
    lines.push('目标模块已有相近条目：' + value.handoff.join('、') + '。优先补充或更新它们，别新建平行条目。')
  }
  lines.push('交接用 learning_submit 写进目标模块的 pool；发布要用户点头。')
  return [{ type: 'text', text: lines.join('\n') }]
}

/**
 * Render one reuse record.
 * @param {object} _args - the call arguments.
 * @param {object} value - the result.
 * @returns {object[]} the text blocks.
 */
function renderUse(_args, value) {
  const entry = value.case
  if (value.removed === true) {
    return [{ type: 'text', text: '已删除 ' + entry.id + ' ' + entry.title + '：这条已经失效。' }]
  }
  const lines = ['已记下复用：' + entry.id + ' ' + entry.title
    + '（有效 ' + value.tally.helped + ' · 没改善 ' + value.tally.noEffect + ' · 共 ' + value.tally.total + ' 次）']
  if (value.advice.length > 0) lines.push(value.advice.join('\n'))
  return [{ type: 'text', text: lines.join('\n') }]
}

/**
 * Render one submission.
 * @param {object} _args - the call arguments.
 * @param {object} value - the result.
 * @returns {object[]} the text blocks.
 */
function renderSubmit(_args, value) {
  if (value.saved.length === 0) return [{ type: 'text', text: '没有写入任何候选。' }]
  const lines = [value.saved.length + ' 条候选已写进对应模块的 pool，还没有生效：']
  for (const entry of value.saved) {
    const similar = typeof entry.similar === 'number' && entry.similar > 0
      ? '（与 ' + entry.similar + ' 条已有条目相近）'
      : ''
    lines.push('- ' + entry.target + ' · ' + entry.title + ' → ' + entry.path + similar)
  }
  lines.push('发布前先问用户：knowledge_publish、memory_publish、rule_publish 或 skill_publish。被拒绝也没关系，候选留在 pool 里。')
  return [{ type: 'text', text: lines.join('\n') }]
}

/** The one-line field every check shares. */
function lineParam(description) {
  return { type: 'string', description }
}

/** The list field every check shares. */
function listParam(description) {
  return { type: 'array', items: { type: 'string' }, description }
}

/**
 * Register the learning tools in the calling context's scope.
 * @param {import('@deepseek-ai/cordis').Context} ctx - context owning the tools registry.
 * @param {import('./service.js').LearningService} service - learning service.
 * @param {{warn?: (message: string) => void, info?: (message: string) => void}} [logger] - logger for failed calls.
 * @returns {() => void} the registration disposer.
 */
export function registerLearningTools(ctx, service, logger) {
  const disposers = [
    ctx.tools.register(defineTool({
      name: 'learning_recall',
      description:
        '查已记录的经验：按关键词、归属模块或复用效果，查已经沉淀下来的规则、方法和流程，以及相关任务记录。'
        + '同类任务开始前、遇到异常时、准备下结论前都可以查。'
        + '查到的条目按它的「何时成立」核对适用性，用完用 learning_use 记效果。'
        + '这是学习记录的检索；知识用 knowledge_search，记忆用 memory_search，规则用 rule_list。',
      parameters: {
        query: lineParam('要找的内容：方法名、场景、关键词都行。空查询按筛选条件浏览。'),
        target: { type: 'string', enum: TARGETS, description: '只看交给某个模块保存的记录。' },
        effect: { type: 'string', enum: EFFECTS, description: '按复用的实际效果过滤。' },
        onlyReusable: { type: 'boolean', description: '只要还能用的（有效次数多于不适用次数）。' },
        acrossProjects: { type: 'boolean', description: '跨项目检索。默认只看当前项目和通用经验。' },
        limit: { type: 'integer', description: '最多返回几条；省略则返回全部匹配。' },
      },
      output: { schema: RECALL_OUTPUT, render: renderRecall },
      execute: guarded('learning_recall', logger, (args, exec) => service.recall(args, exec)),
    })),
    ctx.tools.register(defineTool({
      name: 'learning_check',
      description:
        '把一次复盘沉淀成一条经验：只收经过实际验证、有明确适用范围、能在其它任务里复现的流程、约束、诊断方法或决策准则。'
        + '一次性巧合、未验证猜测、临时绕过、只对当前上下文成立的信息不要沉淀——它们只会污染后面的判断。失败任务复盘时提炼经过验证的正确方案，不要只记失败经过。'
        + '没有可沉淀的就用 verdict="none" 说明查过什么，同样算完成检查。'
        + '记方法本身（steps）、它被认出来的样子（symptoms）和「何时成立」（conditions）：不要记这次为什么值得学、发生了什么、代价多大。'
        + '已有条目要补充就用 caseId，并在 usedIn 里写这次用在哪。'
        + '这条记录交给哪个模块由 target 指定，正文交接用 learning_submit；本工具不写知识库、不发布任何内容。',
      parameters: {
        verdict: { type: 'string', enum: ['learning', 'none'], description: 'learning 记录一条；none 表示检查过但没什么值得留的。' },
        observation: lineParam('verdict="none" 时必填：查了什么、为什么没有可记的东西。'),
        caseId: lineParam('补充已有记录时给它的 id；不给则新建一条。'),
        title: lineParam('这条规则/方法/流程是什么，一句话。不超过 120 字。'),
        conditions: listParam('何时成立：什么情况下这条成立，1 条一句。'),
        symptoms: { ...listParam('必填：触发特征——让下一个人认出「这就是同一件事」的字面线索，报错原文、命令返回空、页面打不开的现象都算。最多 8 条。'), required: true },
        steps: { ...listParam('必填：怎么做——可复制执行的动作或命令，1 条一步，最多 12 条。'), required: true },
        target: { type: 'string', enum: TARGETS, description: '该交给哪个模块保存：knowledge（事实结论）、memory（人或项目背景）、rule（长期行为约束）、skill（可复用执行方法）。' },
        usedIn: lineParam('这次在哪个任务里用上了、起了什么作用，一句话。没真实用过就不要记。'),
        taskId: lineParam('这条经验用在哪条任务，可选。'),
      },
      output: { schema: CHECK_OUTPUT, render: renderCheck },
      execute: guarded('learning_check', logger, (args, exec) => service.check(args, exec)),
    })),
    ctx.tools.register(defineTool({
      name: 'learning_use',
      description:
        '记一次复用：用了哪条经验，在当前任务里有没有起作用。'
        + '用了就记，成与不成都要记——没效果和不适用的记录是判断这条去留的唯一依据。'
        + '这条不再适用（条件不对、做法已变）就用 discard: true 直接删掉，不要留在索引里骗人。',
      parameters: {
        caseId: { type: 'string', required: true, description: '用了哪条记录。' },
        effect: { type: 'string', enum: EFFECTS, description: 'helped 有改善；no-effect 用了没变化；misfit 条件不满足、这条不适用。' },
        discard: { type: 'boolean', description: '为 true 时直接删除这条记录（失效即删除），此时 effect 可省略。' },
        taskId: lineParam('在哪个任务里用的；不给则用本会话最近结案的任务。'),
        conditionsMet: { type: 'boolean', description: '这次是否满足它的成立条件。' },
        note: lineParam('一句话：实际发生了什么，差在哪。'),
      },
      output: { schema: USE_OUTPUT, render: renderUse },
      execute: guarded('learning_use', logger, (args, exec) => service.use(args, exec)),
    })),
    ctx.tools.register(defineTool({
      name: 'learning_submit',
      description:
        '交接一条学习成果：把它写进应该拥有它的那个模块的 pool —— knowledge、memory、rule 或 skill。'
        + '写进去不等于生效：发布是另一个动作，要用户同意后才做。'
        + '只交验证过、可复用、且现有条目里还没有的内容；动手前先检索目标模块，已有就补充或更新，不要新建平行条目。'
        + '人设不通过这里改。',
      parameters: {
        candidates: {
          type: 'array',
          required: true,
          description: '要留下什么；一个模块一条。',
          items: CANDIDATE_ITEM,
        },
      },
      output: { schema: SUBMIT_OUTPUT, render: renderSubmit },
      execute: guarded('learning_submit', logger, (args, exec) => service.submit(args, exec)),
    })),
  ]
  return () => {
    for (const dispose of disposers) dispose()
  }
}
