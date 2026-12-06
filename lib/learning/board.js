/**
 * How the learning mechanism reads in the system prompt: what this session left
 * unreviewed, and which stored method looks applicable to the request in hand.
 *
 * It is a nudge, not a task list. The block appears only when there is something
 * to say — no pending signals and no matching card means the mechanism costs the
 * prompt nothing, which is the common case.
 *
 * Rendering is pure and total: it never throws over a shape it dislikes, because
 * one odd file must not cost the session its prompt. The block is whole — no length
 * budget trims the review line or the matching cards.
 *
 * @module dsh-token-fish/learning/board
 */

/** Heading of the prompt block. */
const HEADING = '## 学习待办'

/** What a due review asks for. */
const REVIEW_LINE = '本次会话有没复盘的材料。交付完成后用 learning_check 过一遍：手上已经有「用过并起作用」的规则、方法或流程就记一条，没有就 verdict="none" 说明查过什么。'

/** Where the other tools are, so the block does not have to be read twice. */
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
 * the task without opening anything: the error text, the library that would not
 * load, the command that printed nothing. A title describes the method, which is
 * exactly what the task does not yet know.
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
  if (pending !== null && pending !== undefined) {
    const facts = []
    const groups = failureGroups(Array.isArray(pending.failures) ? pending.failures : [])
    if (groups.length > 0) {
      const total = groups.reduce((sum, group) => sum + group.count, 0)
      facts.push('工具失败 ' + total + ' 次（' + groups.map(failureLine).join('、') + '）')
    }
    if (Array.isArray(pending.taskIds) && pending.taskIds.length > 0) {
      facts.push('任务结案 ' + pending.taskIds.length + ' 条（' + pending.taskIds.join('、') + '）')
    }
    if (typeof pending.followUps === 'number' && pending.followUps > 0) {
      facts.push('失败后用户又说了 ' + pending.followUps + ' 次，可能有纠正')
    }
    if (facts.length > 0) blocks.push('未复盘：' + facts.join('；') + '。')
    blocks.push(REVIEW_LINE)
  }
  if (withMatches && Array.isArray(input.matches) && input.matches.length > 0) {
    blocks.push('本次请求可能适用：' + input.matches.map(cardLine)
      .join('；') + '。用之前核对条件，用完用 learning_use 记效果。')
  }
  blocks.push(typeof input.others === 'number' && input.others > 0
    ? '另有 ' + input.others + ' 个会话留有未复盘材料，用 learning_recall 查看。'
    : FOOTER)
  return blocks.join('\n')
}

/**
 * Render the learning block for one session.
 * @param {{pending?: object | null, others?: number, matches?: object[]}} input - this session's unreviewed material, how many other sessions hold some, and the applicable cards.
 * @returns {string} the block, or an empty string when there is nothing to say.
 */
export function renderLearningBlock(input = {}) {
  const hasPending = input.pending !== null && input.pending !== undefined
  const hasMatches = Array.isArray(input.matches) && input.matches.length > 0
  const hasOthers = typeof input.others === 'number' && input.others > 0
  if (!hasPending && !hasMatches && !hasOthers) return ''
  return compose({ pending: input.pending, others: input.others, matches: input.matches }, hasMatches)
}
