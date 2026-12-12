import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { Config, FALLBACK_PERSONA, resolveOptions } from './config.js'
import { installGitGate, installTmpGate, registerTmpReportTool } from './gate/index.js'
import { installKnowledge } from './knowledge/index.js'
import { installLearning } from './learning/index.js'
import { installMemory } from './memory/index.js'
import { PersonaService } from './persona/service.js'
import { registerPersonaTool } from './persona/tools.js'
import { installTurnReminder } from './reminder.js'
import { installRules } from './rule/index.js'
import { installPrompting } from './prompting/index.js'
import { registerPromptTools } from './prompting/tools.js'
import { installDynamicContext, installSection, installSessionScope } from './section.js'
import { installSkills } from './skill/index.js'
import { installTasks } from './task/index.js'
import { installAutoCommit } from './user/index.js'
import { Notes } from './user/notes.js'

export const name = 'dsh-token-fish'

export const inject = ['systemPrompt']

export { Config }

/**
 * Read this package's own directory and version, so the prompt section can name
 * where the preset came from. A missing manifest costs the description line alone;
 * the mount proceeds.
 * @returns {{packageDir: string, version: string}} the identity fields.
 */
function packageIdentity() {
  const manifest = new URL('../package.json', import.meta.url)
  const packageDir = dirname(fileURLToPath(manifest))
  try {
    return { packageDir, version: String(JSON.parse(readFileSync(manifest, 'utf8')).version) }
  } catch {
    return { packageDir, version: 'unknown' }
  }
}

export function apply(ctx, config) {
  const options = resolveOptions(config)
  const identity = packageIdentity()
  // One channel from the writers to the snapshot: each module records what a
  // write meant as it makes it, and the repository turns the lines into subjects.
  const notes = new Notes()
  // The prompt settings are read before the services: the persona a step uses and
  // the shape its rules take both arrive from this file, per model step.
  const prompting = installPrompting(ctx, { root: options.root, logger: ctx.logger })
  const persona = new PersonaService(ctx, {
    logger: ctx.logger,
    defaultPersona: FALLBACK_PERSONA,
    root: options.root,
    notes,
  })
  const rules = installRules(ctx, { logger: ctx.logger, notes, rules: options.rules, promptsRoot: options.root })
  const skills = installSkills(ctx, { logger: ctx.logger, notes, skills: options.skills })
  const tasks = installTasks(ctx, { logger: ctx.logger, notes, tasks: options.tasks })
  const memory = installMemory(ctx, { logger: ctx.logger, notes, memory: options.memory })
  const knowledge = installKnowledge(ctx, { logger: ctx.logger, notes, knowledge: options.knowledge })
  const learning = installLearning(ctx, {
    logger: ctx.logger,
    notes,
    learning: options.learning,
    knowledge,
    memory,
    rules,
    skills,
    tasks,
  })
  // One voice at the end of a turn: the review, which also routes what it finds to
  // memory, knowledge, rules, skills or the board. The board itself is read through
  // the task tools.
  installTurnReminder(ctx, { learning, logger: ctx.logger })
  installAutoCommit(ctx, { logger: ctx.logger, notes, root: options.root, autocommit: options.autocommit })
  installGitGate(ctx, { logger: ctx.logger, gate: options.gate })
  installTmpGate(ctx, { logger: ctx.logger, tmp: options.tmp, dataRoot: options.root })
  installSessionScope(ctx, persona, rules, tasks, knowledge, learning)
  // The prompt states the language the agent answers in; that setting arrives
  // through `patch.yml`, so the section only needs where it reads and writes.
  installSection(ctx, persona, rules, {
    root: options.root,
    ...identity,
  }, prompting)
  // The blocks that move between steps stay out of the prompt head.
  installDynamicContext(ctx)
  ctx.inject(['tools'], child => child.effect(
    () => registerPersonaTool(child, persona, prompting),
    'token-fish.tools()',
  ))
  // The prompt settings are also a tool: a prompt is chosen from a file by a model
  // selection, which is two indirections away from anything a reader can see.
  ctx.inject(['tools'], child => child.effect(
    () => registerPromptTools(child, {
      prompting,
      persona,
      rules,
      identity: { root: options.root, packageDir: identity.packageDir, version: identity.version },
    }),
    'token-fish.promptTools()',
  ))
  // The tmp list is a tool rather than a block: it moves whenever a draft is
  // written — a size, a count, an mtime — so a step context re-emitted the whole
  // reminder for a list read only once the task ends.
  if (options.tmp.report !== false) {
    ctx.inject(['tools'], child => child.effect(
      () => registerTmpReportTool(child, options.tmp),
      'token-fish.tmpReport()',
    ))
  }
}
