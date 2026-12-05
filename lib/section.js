/**
 * The prompt section this preset contributes, and the scope bookkeeping that
 * lets it serve one session at a time.
 *
 * The persona body, the self description, the rule index, the skill index, the
 * task board and the knowledge index travel as one section: a complete section is restored as the
 * whole system prompt, so everything that must reach the model has to be part of
 * it — a second prompt section would be dropped at assembly. Its text is a
 * function, so a persona switch or a board change is read again on the next model
 * step without re-registering anything.
 *
 * @module dsh-token-fish/section
 */

/**
 * State which preset and package this agent runs, the persona it serves and the
 * directory it writes to. Read on every model step, so a persona switch or a
 * version bump shows up without the section being re-registered.
 * @param {{root: string, packageDir: string, version: string, persona: {id: string, name: string} | undefined}} input - the data directory, this package's own path and version, and the effective persona.
 * @returns {string} the self description block.
 */
function describeSelf({ root, packageDir, version, persona }) {
  const lines = [`你是 token-fish 预设，插件包 dsh-token-fish@${version}，安装于 ${packageDir}。`]
  if (persona !== undefined) lines.push(`当前人设：${persona.name}（${persona.id}）。`)
  lines.push(`你的数据目录是 ${root}。`)
  return lines.join('\n')
}

/**
 * Join the self description, the persona body, the two indexes and the board
 * into one section text.
 *
 * Every part is independently droppable: an empty persona, an empty rule
 * library, an empty skill catalog or an empty board contributes nothing, and the
 * separators never end up doubled.
 * @param {string} self - the self description block.
 * @param {string} persona - the persona body.
 * @param {string} ruleIndex - the rule index block; empty when no rule applies.
 * @param {string} skillIndex - the skill index block; empty when no skill applies.
 * @param {string} board - the task board block; empty when no task exists.
 * @param {string} knowledgeIndex - the knowledge index block; empty when the library holds nothing.
 * @returns {string} the section text.
 */
function compose(self, persona, ruleIndex, skillIndex, board, knowledgeIndex) {
  return [persona.trim(), self, ruleIndex, skillIndex, board, knowledgeIndex].filter(block => block.length > 0).join('\n\n')
}

/**
 * Register the prompt section for the mounting preset's scope.
 * @param {import('@deepseek-ai/cordis').Context} ctx - the row's context.
 * @param {import('./persona/service.js').PersonaService} persona - persona source.
 * @param {import('./rule/service.js').RuleService} rules - rule source.
 * @param {import('./skill/service.js').SkillService} skills - skill source.
 * @param {import('./task/service.js').TaskService} tasks - task source.
 * @param {import('./knowledge/service.js').KnowledgeService} knowledge - knowledge source.
 * @param {{root: string, packageDir: string, version: string}} identity - the data directory and this package's own path and version.
 * @returns {() => void} the registration disposer.
 */
export function installSection(ctx, persona, rules, skills, tasks, knowledge, identity) {
  return ctx.effect(() => ctx.systemPrompt.section({
    name: 'deployment:persona-prefix',
    order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
    text: assembly => compose(
      describeSelf({ ...identity, persona: persona.describe(assembly.scope) }),
      persona.promptFor(assembly.scope),
      rules.promptFor(assembly.scope),
      skills.promptFor(assembly.scope),
      tasks.boardFor(assembly.scope),
      knowledge.promptFor(assembly.scope),
    ),
    complete: true,
    // Persona prose, rule bodies, skill descriptions and task titles are
    // literal: `{{...}}` inside them must not resolve.
    interpolate: false,
  }), 'token-fish.section()')
}

/**
 * Learn the session behind each agent scope, so the section can resolve the
 * session an assembly belongs to.
 * @param {import('@deepseek-ai/cordis').Context} ctx - the row's context.
 * @param {import('./persona/service.js').PersonaService} persona - persona source.
 * @param {import('./rule/service.js').RuleService} rules - rule source.
 * @param {import('./skill/service.js').SkillService} skills - skill source.
 * @param {import('./task/service.js').TaskService} tasks - task source.
 * @param {import('./knowledge/service.js').KnowledgeService} knowledge - knowledge source.
 * @returns {() => void} the listener disposer.
 */
export function installSessionScope(ctx, persona, rules, skills, tasks, knowledge) {
  return ctx.effect(
    () => ctx.on('agent/created', ({ agent }) => {
      persona.remember(agent)
      rules.remember(agent)
      skills.remember(agent)
      tasks.remember(agent)
      knowledge.remember(agent)
    }),
    'token-fish.session-scope()',
  )
}
