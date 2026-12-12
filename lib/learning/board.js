/**
 * How the learning mechanism reads in the system prompt: what this session left
 * unreviewed, and which stored method looks applicable to the request in hand.
 *
 * It is a reminder, kept clear of any task list. The block appears only when there
 * is something to say — a session whose signals and matching cards are both empty
 * leaves the prompt untouched, which is the common case.
 *
 * Rendering is pure and total: it returns a value for any shape, odd ones included,
 * because one odd file stays clear of the session's prompt. The block is whole —
 * the review line and the matching cards keep their full length.
 *
 * @module dsh-token-fish/learning/board
 */

/** Heading of the prompt block. */
const HEADING = '## 学习待办'

/** What a due review asks for. */
const REVIEW_LINE = '本次会话有没复盘的材料。交付完成后用 learning_check 过一遍：只沉淀经过实际验证、能跨任务复用的正确方案；一次性巧合、未验证猜测和临时绕过只当线索，不写成记录；没有可沉淀的就 verdict="none" 说明查过什么。'

/** Where the other tools are, so a reader reaches them from one block. */
const FOOTER = '按需：learning_recall 查已有记录，learning_use 记复用效果。'

/**
 * Group repeated failures by tool and code, so two of them read as one line.
 * @param {object[]} failures - the recorded failures.
 * @returns {{tool: string, code: string, count: number}[]} the groups.
 */
function failureGroups(failures) {
  const groups = new Map()
  for (const failure of failures) {
    const tool = typeof failure?.tool === 'string' && failure.tool.length > 0 ? failure.tool : '工具'
    const code = typeof failure?.code === 'string' && failure.code.length > 0 ? failure.code : ''
    const key = tool + '\u0000' + code
    const held = groups.get(key)
    if (held === undefined) groups.set(key, { tool, code, count: 1 })
    else held.count += 1
  }
  return [...groups.values()]
}

/**
 * Render one failure group as a tool, a count and a code.
 * @param {{tool: string, code: string, count: number}} group - the group.
 * @returns {string} the label.
 */
function failureLine(group) {
  return group.tool + (group.count > 1 ? '×' + group.count : '') + (group.code.length > 0 ? ' ' + group.code : '')
}

/**
 * Render one applicable card as a prompt line.
 *
 * The triggers come first because they are the part a reader can compare against
 * the task at a glance: the error text, the library that refused to load, the
 * command with empty output. A title describes the method, which is exactly what
 * the task comes to learn.
 * @param {object} match - the applicable card.
 * @returns {string} the line.
 */
function cardLine(match) {
  const title = typeof match.title === 'string' ? match.title : ''
  const parts = [match.id + ' ' + title]
  const symptoms = Array.isArray(match.symptoms) ? match.symptoms : []
  if (symptoms.length > 0) parts.push('（触发：' + symptoms.join('；') + '）')
  const conditions = Array.isArray(match.conditions) ? match.conditions : []
  if (conditions.length > 0) parts.push('（何时成立：' + conditions.join('；') + '）')
  return parts.join('')
}

/**
 * Compose the block at one detail level.
 * @param {object} input - the material.
 * @param {boolean} withMatches - whether the applicable-card lines are included.
 * @returns {string} the block.
 */
function compose(input, withMatches) {
  const blocks = [HEADING]
  const pending = input.pending
  // Only delivered work is worth a line here. A session that merely collected
  // failures keeps the review list empty, so the block stays away rather than
  // counting calls that failed: a failure only names the method for the reviewer.
  const taskIds = pending === null || pending === undefined || !Array.isArray(pending.taskIds)
    ? []
    : pending.taskIds
  if (taskIds.length > 0) {
    blocks.push('未复盘：任务结案 ' + taskIds.length + ' 条（' + taskIds.join('、') + '）。')
    blocks.push(REVIEW_LINE)
  }
  if (withMatches && Array.isArray(input.matches) && input.matches.length > 0) {
    blocks.push('本次请求可能适用：' + input.matches.map(cardLine)
      .join('；') + '。用之前核对条件，用完用 learning_use 记效果。')
  }
  const hasOthers = typeof input.others === 'number' && input.others > 0
  // A heading over an empty body stays out: failures alone leave this empty, so the
  // prompt stays untouched, and the review call waits for a turn that owes it.
  if (blocks.length === 1 && !hasOthers) return ''
  blocks.push(hasOthers
    ? '另有 ' + input.others + ' 个会话留有未复盘材料，用 learning_recall 查看。'
    : FOOTER)
  return blocks.join('\n')
}

/**
 * Render the learning block for one session.
 * @param {{pending?: object | null, others?: number, matches?: object[]}} input - this session's unreviewed material, how many other sessions hold some, and the applicable cards.
 * @returns {string} the block, or an empty string when every input is empty.
 */
export function renderLearningBlock(input = {}) {
  const hasPending = input.pending !== null && input.pending !== undefined
  const hasMatches = Array.isArray(input.matches) && input.matches.length > 0
  const hasOthers = typeof input.others === 'number' && input.others > 0
  if (!hasPending && !hasMatches && !hasOthers) return ''
  return compose({ pending: input.pending, others: input.others, matches: input.matches }, hasMatches)
}

/** Heading of the end-of-turn review reminder. */
const REMINDER_HEADING = '## 收尾提醒'

/**
 * Where one finding belongs, module by module.
 *
 * The review asks for more than a lesson now: it is the single prompt that keeps
 * every other module fed. Learning owns the judgement — it is the only step that
 * sees a finished turn in hand — so it names the owner of each finding where the
 * routing would otherwise stay implicit.
 *
 * What gets written is another matter: only a method that was used in a real task
 * and worked becomes a record. A failure, a guess, an intention to remember
 * something count as leads alone — they only tell the reviewer which method to
 * look at. What triggers the review and what it may write are two different gates.
 */
const ROUTING_LINES = [
  '交付已经发出，这一步只做收尾，不重写正文。只沉淀经过验证、能跨任务复用的正确方案：按主用途选唯一归属，其余模块只引用，不复制。',
  '- 稳定概念、架构关系、技术原理和背景事实 → learning_check target="knowledge"',
  '- 必须遵守的约束、决策优先级和禁止事项 → learning_check target="rule"',
  '- 可重复执行的操作流程、工具用法和检查清单 → learning_check target="skill"',
  '- 有持续参考价值的项目上下文、协作偏好和阶段性信息 → memory_remember；写入前先 memory_get 查重，已有就 memory_update',
  '- 任务进度或验收有变化 → task_update；做完该收口的用 task_close',
  '- 一次性巧合、未验证猜测、临时绕过、只对当前上下文成立的信息都不沉淀 → learning_check verdict="none"，observation 说明查过什么',
]

/**
 * Render the review reminder that is delivered once, at the end of a turn.
 *
 * A turn with an empty review list gets an empty reminder: absent a failed call, a
 * closed task and a correction, the block is empty, and the step runs unspent. The
 * facts come first because they are what makes the reminder credible, and the
 * instruction is written for a turn whose answer has already been said — restating
 * it would show the user the same text twice.
 *
 * A failure belongs in the facts line even though the ledger keeps it as context
 * alone: it is what makes the reviewer ask "which method did I end up using, and
 * did it work". Triggering on it and recording it are separate gates.
 *
 * The board stays out of this text: the turn read it when it started, and a
 * second copy at the end only re-sent titles the model had already acted on.
 * @param {{failures?: object[], taskIds?: string[], followUps?: number}} input - this turn's signals.
 * @returns {string} the reminder, or an empty string for a turn with an empty list.
 */
export function renderLearningReminder(input = {}) {
  const failures = Array.isArray(input.failures) ? input.failures : []
  const taskIds = Array.isArray(input.taskIds) ? input.taskIds : []
  const followUps = typeof input.followUps === 'number' ? input.followUps : 0
  if (failures.length === 0 && taskIds.length === 0) return ''
  const facts = []
  const groups = failureGroups(failures)
  if (groups.length > 0) {
    facts.push('工具失败 ' + failures.length + ' 次（' + groups.map(failureLine).join('、') + '）')
  }
  if (taskIds.length > 0) facts.push('任务结案 ' + taskIds.length + ' 条（' + taskIds.join('、') + '）')
  if (followUps > 0) facts.push('失败后用户又说了 ' + followUps + ' 次，可能有纠正')
  return [
    REMINDER_HEADING,
    '本轮有可沉淀的材料：' + facts.join('；') + '。',
    ...ROUTING_LINES,
    '同一步里如果还要给候选回复，几件事一起做完即可。',
  ].join('\n')
}
