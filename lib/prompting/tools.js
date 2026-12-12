/**
 * The two questions a deployment cannot answer from its own files: which prompt a
 * model step is served, and what that prompt actually says once everything is filled
 * in. Editing is not here — reading the packaged template, writing the deployment's
 * own copy and creating `patch.yml` are operations the agent already has, and the
 * procedure belongs in the `fish-prompt` skill rather than in a third tool.
 *
 * All three are tool calls rather than prompt text, because each answers a
 * question that only appears when something is wrong. `prompt_which` exists
 * because the choice is two indirections away from anything a reader can see — a
 * file, a model selection, and a match between them — so without it "why does this
 * session read differently" has no answer short of adding logging.
 *
 * @module dsh-token-fish/prompting/tools
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { join } from 'node:path'

import { checkTemplate } from './check.js'
import { describeSection } from '../section.js'
import { readTemplate } from '../share/prompt-library.js'
import { describeSelection } from './resolve.js'

/** Text output shape shared by the three tools. */
const OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: { text: { type: 'string' } },
}

/**
 * Turn one report into model-facing content.
 * @param {unknown} _args - unused.
 * @param {{text: string}} value - the report.
 * @returns {import('@deepseek-ai/dsh-llm').ContentBlock[]} the content.
 */
function render(_args, value) {
  return [{ type: 'text', text: value.text }]
}

/**
 * Format a byte count the way the reports show it.
 * @param {number} bytes - the size.
 * @returns {string} the size, grouped by thousands.
 */
export function formatBytes(bytes) {
  return String(bytes).replace(/\B(?=(\d{3})+(?!\d))/gu, '_')
}

/**
 * The selection one tool call should answer for.
 *
 * A caller that names a provider asks about that route; otherwise the agent's own
 * default route answers, which is what a fresh session step runs on.
 * @param {{provider?: string, model?: string}} args - the validated arguments.
 * @param {object} exec - the execution handle.
 * @returns {{provider?: string, model?: string}} the selection.
 */
export function selectionFor(args, exec) {
  if (typeof args?.provider === 'string' && args.provider.trim().length > 0) {
    return { provider: args.provider.trim(), model: typeof args.model === 'string' && args.model.trim().length > 0 ? args.model.trim() : undefined }
  }
  const options = exec?.agent?.options
  return { provider: options?.provider, model: options?.model }
}

/**
 * Report which prompt one step is served, and everything behind that answer.
 * @param {{provider?: string, model?: string}} args - the validated arguments.
 * @param {object} exec - the execution handle.
 * @param {{prompting: object, rules: object, identity: object}} services - the sources of the report.
 * @returns {{text: string}} the report.
 */
export function whichReport(args, exec, { prompting, rules, identity }) {
  const selection = selectionFor(args, exec)
  const read = prompting.read()
  const resolved = prompting.resolve(selection)
  const template = readTemplate({ id: resolved.template, root: identity.root })
  const parts = rules.blockForAgent(exec?.agent, resolved)
  const counts = parts.counts ?? { body: 0, index: 0, off: 0 }
  const lines = [
    'selection : ' + describeSelection(selection),
    'patch     : ' + read.path + (read.present ? '' : '  (absent — packaged defaults are in force)'),
    'prompt    : ' + resolved.id + '   ' + (template === undefined ? '(- no template found)' : '<- ' + template.path),
    'persona   : ' + (resolved.persona === undefined ? '(deployment default)' : resolved.persona),
    'rules     : body ' + counts.body + ' . index ' + counts.index + ' . off ' + counts.off
      + '   (' + formatBytes(Buffer.byteLength(parts.bodies, 'utf8')) + ' B bodies, '
      + formatBytes(Buffer.byteLength(parts.index, 'utf8')) + ' B index)',
    'budget    : ' + (typeof resolved.budget === 'number' ? formatBytes(resolved.budget) + ' B' : 'none'),
    'values    : ' + (Object.keys(resolved.values ?? {}).length === 0 ? 'built-ins only' : Object.keys(resolved.values).join(', ')),
  ]
  if (template !== undefined) {
    const check = checkTemplate(template, { extra: prompting.sourceNames(), stepOnly: prompting.stepSourceNames() })
    const known = ['language', 'persona', 'rules.bodies', 'rules.index', ...prompting.sourceNames()].map(name => '{{' + name + '}}').join(', ')
    lines.push('regions   : ' + (check.problems.length === 0 ? 'sound (' + known + ')' : check.problems.join('; ')))
    if (check.unused.length > 0) lines.push('unused    : ' + check.unused.join(', ') + '  (declared, not named by this template)')
  }
  const declared = prompting.sources()
  if (declared.length > 0) {
    const texts = prompting.sourceTexts(identity.root)
    lines.push('sources   : ' + declared.map(source => {
      const text = texts.find(item => item.name === source.name)?.text ?? ''
      const size = Buffer.byteLength(text, 'utf8')
      return source.name + ' (' + source.kind + ', ' + source.stability + (source.budget !== undefined && size >= source.budget ? ', cut' : '') + ', ' + formatBytes(size) + ' B)'
    }).join(' · '))
  }
  for (const other of resolved.alsoMatched ?? []) lines.push('outranked : ' + other.id + ' (priority ' + other.priority + ')')
  for (const problem of read.problems) lines.push('problem   : ' + problem)
  return { text: lines.join('\n') }
}

/**
 * Report the template one step is served, as written or as rendered.
 * @param {{rendered?: boolean, provider?: string, model?: string}} args - the validated arguments.
 * @param {object} exec - the execution handle.
 * @param {{prompting: object, persona: object, rules: object, identity: object}} services - the sources of the report.
 * @returns {{text: string}} the report.
 */
export function showReport(args, exec, { prompting, persona, rules, identity }) {
  const selection = selectionFor(args, exec)
  const resolved = prompting.resolve(selection)
  const template = readTemplate({ id: resolved.template, root: identity.root })
  if (template === undefined) {
    return { text: 'prompt "' + resolved.id + '": no template found under ' + join(identity.root, 'prompts') }
  }
  if (args?.rendered === true) {
    const text = describeSection({ persona, rules, identity, prompting, selection, scope: undefined })
    return { text: 'prompt "' + resolved.id + '" rendered from ' + template.path + ' for ' + describeSelection(selection) + ':\n\n' + text }
  }
  return { text: 'prompt "' + resolved.id + '" - ' + template.path + '\n\n' + template.body }
}

/**
 * Register the prompt tools in the calling context's scope.
 * @param {import('@deepseek-ai/cordis').Context} ctx - context owning the tools registry.
 * @param {{prompting: object, persona: object, rules: object, identity: object}} services - the settings and the services a report reads.
 * @returns {() => void} the registration disposer.
 */
export function registerPromptTools(ctx, services) {
  const disposers = [
    ctx.tools.register(defineTool({
      name: 'prompt_which',
      description:
        '报告当前这一模型步用的是哪一份提示词：命中的选择器、模板文件路径、人设、规则各形态的条数与字节、预算，以及被跳过的提示词。'
        + '怀疑「同一份配置为什么这次读起来不一样」、改完 patch.yml 想确认生效没有、或要判断某条规则是否被降级成索引时调它。'
        + '传 provider/model 可以询问另一条路由会用到哪一份。',
      parameters: {
        provider: { type: 'string', description: '要询问的路由；省略则用当前 agent 的默认路由' },
        model: { type: 'string', description: '要询问的模型 id' },
      },
      output: { schema: OUTPUT, render },
      execute(args, exec) {
        return whichReport(args ?? {}, exec, services)
      },
    })),
    ctx.tools.register(defineTool({
      name: 'prompt_show',
      description:
        '打印当前生效的提示词模板：默认给出模板原文与文件路径，rendered=true 时给出填好人设与规则的完整正文。'
        + '要核对实际注入内容、排查某个区为什么没出现、或动手改模板前看骨架时调它。',
      parameters: {
        rendered: { type: 'boolean', description: 'true 则输出渲染后的完整正文' },
        provider: { type: 'string', description: '要询问的路由' },
        model: { type: 'string', description: '要询问的模型 id' },
      },
      output: { schema: OUTPUT, render },
      execute(args, exec) {
        return showReport(args ?? {}, exec, services)
      },
    })),
  ]
  return () => {
    for (const dispose of disposers) dispose()
  }
}
