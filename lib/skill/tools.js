/**
 * The one model-facing skill tool: what is waiting in the pool, and the call that
 * moves one candidate into a real layer.
 *
 * It is a single tool with two shapes because the pair always happens together —
 * a listing a day later, then one publication — and a second tool would cost a
 * schema in every request while saving one field at the call site.
 *
 * @module dsh-token-fish/skill/tools
 */

import { defineTool } from '@deepseek-ai/dsh-tools'

/** One pooled candidate. */
const CANDIDATE = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string' },
    description: { type: 'string' },
    whenToUse: { type: 'string' },
    path: { type: 'string' },
  },
}

/** One published skill. */
const PUBLISHED = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string' },
    description: { type: 'string' },
    scope: { type: 'string' },
    path: { type: 'string' },
    loadable: { type: 'string' },
  },
}

/** Either a listing or one publication. */
const OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    skill: PUBLISHED,
    candidates: { type: 'array', items: CANDIDATE },
  },
}

/** Render one result. */
function render(args, value) {
  if (Array.isArray(value.candidates)) {
    if (value.candidates.length === 0) return [{ type: 'text', text: 'No skill candidates in the pool.' }]
    const lines = [value.candidates.length + ' skill candidate' + (value.candidates.length === 1 ? '' : 's') + ' waiting in the pool:']
    for (const candidate of value.candidates) {
      lines.push('- ' + candidate.name + ' — ' + candidate.description)
      if (typeof candidate.whenToUse === 'string' && candidate.whenToUse.length > 0) lines.push('  何时适用：' + candidate.whenToUse)
    }
    lines.push('Ask the user before publishing one; a refusal is fine, the candidate can stay in the pool.')
    return [{ type: 'text', text: lines.join('\n') }]
  }
  const skill = value.skill
  const where = skill.scope === 'project' ? 'the project layer' : 'the user layer'
  // Every layer is provider-served, so a published skill is loadable on the next
  // model step whatever its scope; the field stays for the tool's own record.
  return [{ type: 'text', text: 'published skill "' + skill.name + '" to ' + where + ', loadable now (' + skill.path + ')' }]
}

/**
 * Render one failure as a single line safe for a log.
 * @param {unknown} error - thrown value.
 * @returns {string} its message.
 */
function message(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Wrap the tool body with the failure log: a disk problem is a warning, any other
 * refusal is ordinary information.
 * @param {string} name - the tool name.
 * @param {{warn?: (message: string) => void, info?: (message: string) => void} | undefined} logger - the logger.
 * @param {(args: object, exec: object) => object} run - the tool body.
 * @returns {(args: object, exec: object) => Promise<object>} the guarded body.
 */
function guarded(name, logger, run) {
  return async (args, exec) => {
    try {
      return await run(args, exec)
    } catch (error) {
      const line = 'token-fish: ' + name + ' failed: ' + message(error)
      if (error?.code === 'SKILL_IO') logger?.warn?.(line)
      else logger?.info?.(line)
      throw error
    }
  }
}

/**
 * Register the skill tool in the calling context's scope.
 * @param {import('@deepseek-ai/cordis').Context} ctx - context owning the tools registry.
 * @param {import('./service.js').SkillService} service - skill source.
 * @param {{warn?: (message: string) => void, info?: (message: string) => void}} [logger] - logger for failed calls.
 * @returns {() => void} the registration disposer.
 */
export function registerSkillTools(ctx, service, logger) {
  return ctx.tools.register(defineTool({
    name: 'skill_publish',
    description:
      'List the skill candidates waiting in the pool, or publish one of them into the user or project layer once the user agrees. ' +
      'Called without a name it only lists: use that when the user asks what was learned or what is still waiting. ' +
      'A published skill is loadable on the next model step, whichever layer it went to. ' +
      'Ask the user first, then pass confirm: true. Publishing over an existing skill name is refused.',
    parameters: {
      name: {
        type: 'string',
        description: 'Candidate name to publish; omit to list the pool instead.',
      },
      scope: {
        type: 'string',
        enum: ['user', 'project'],
        description: 'Layer to publish into: user applies to every working tree, project to this one. Defaults to user.',
      },
      confirm: {
        type: 'boolean',
        description: 'Must be true when publishing, and only after the user agreed to keep this skill.',
      },
    },
    output: { schema: OUTPUT, render },
    execute: guarded('skill_publish', logger, (args, exec) => {
      const session = exec?.agent?.session
      if (typeof args.name !== 'string' || args.name.trim().length === 0) {
        return {
          candidates: service.poolLevel().map(skill => ({
            name: skill.name,
            description: skill.description,
            ...skill.whenToUse === undefined ? {} : { whenToUse: skill.whenToUse },
            path: skill.path,
          })),
        }
      }
      const skill = service.publish(args.name, args, session)
      return {
        skill: {
          name: skill.name,
          description: skill.description,
          scope: skill.scope,
          path: skill.path,
          loadable: skill.loadable,
        },
      }
    }),
  }))
}
