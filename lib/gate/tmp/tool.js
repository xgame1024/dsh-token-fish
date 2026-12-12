/**
 * The model-facing tmp report: what the tmp convention has accumulated, read when
 * someone asks for it.
 *
 * It lives in the tmp gate's own directory rather than one of its own, because
 * the two share one subject — what is on disk under the tmp root — and a second
 * home would let the list and the rules that fill it drift apart.
 *
 * The report used to ride the step context. Every step emitted the whole block
 * again as a runtime reminder whenever any byte of it changed, and its bytes
 * change on their own: a draft written anywhere under the tmp root moves a size, a
 * count and an mtime. Measured on one 27-turn session, those re-emissions were a
 * third of everything the model read — for a list that stayed unread until the task
 * was over. As a tool it spends bytes only at the moment they are worth spending.
 *
 * @module dsh-token-fish/gate/tmp/tool
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { resolve } from 'node:path'

import { inspectTmp, renderTmpReport } from './index.js'

/** The tool name. */
const TOOL_NAME = 'tmp_report'

/** What one report returns. */
const OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    directories: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string' },
          files: { type: 'number' },
          bytes: { type: 'number' },
          modified: { type: 'string' },
        },
      },
    },
    strays: { type: 'array', items: { type: 'string' } },
  },
}

/**
 * Turn one inspection into the text the model reads.
 * @param {unknown} _args - validated arguments, unused by this projection.
 * @param {{directories: object[], strays: string[]}} value - the inspection.
 * @returns {import('@deepseek-ai/dsh-llm').ContentBlock[]} model-facing content.
 */
function render(_args, value) {
  return [{ type: 'text', text: renderTmpReport(value) }]
}

/**
 * Register the tmp report tool in the calling context's scope.
 * @param {import('@deepseek-ai/cordis').Context} ctx - context owning the tools registry.
 * @param {object} tmp - the resolved tmp settings, for the directory name and the draft patterns.
 * @returns {() => void} the registration disposer.
 */
export function registerTmpReportTool(ctx, tmp) {
  return ctx.tools.register(defineTool({
    name: TOOL_NAME,
    description:
      '临时产物清单：列出临时区（默认工作区的 .fish/）下每个任务目录的文件数、体积和最后写入时间，'
      + '以及工作区根目录散落的草稿文件。这份清单不进每一步的上下文，只在调用时读取——'
      + '任务收尾要问用户是否清理时、要判断哪些目录还能删时、或怀疑有东西写到了临时区以外时调它。'
      + '它只列出磁盘上有什么，删除仍然要问用户，并按清单核对后再删。',
    parameters: {},
    output: { schema: OUTPUT, render },
    execute(_args, exec) {
      const cwd = exec?.agent?.session?.header?.cwd
      const root = typeof cwd === 'string' && cwd.trim() !== '' ? resolve(cwd) : resolve(process.cwd())
      return inspectTmp(root, tmp)
    },
  }))
}
