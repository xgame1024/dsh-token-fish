/**
 * The prompt section this preset contributes, and the scope bookkeeping that
 * lets it serve one session at a time.
 *
 * The persona body, the self description, the rule index, the skill index, the
 * task board and the knowledge index travel as one section: a complete section is restored as the
 * whole system prompt, so everything that must reach the model has to be part of
 * it — a second prompt section would be dropped at assembly. The section reuses the deployment slot's
 * own name, which shadows the deployment persona for this preset instead of
 * colliding with it, and its text is a function, so the persona, the rule
 * library, the skill catalog and the board are read again on the next model step
 * without re-registering anything.
 *
 * @module dsh-token-fish/section
 */

/**
 * State which preset and package this agent runs, the persona it serves and the
 * directory it writes to. Read on every model step, so a persona switch or a
 * version bump shows up without the section being re-registered.
 *
 * Three lines, all affirmative: what this preset is, who it currently is, and
 * where its data lives. Anything that varies at runtime is read here, never
 * copied into the text.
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
 * Join the self description, the persona body, the three indexes, the board and
 * the learning block into one section text.
 *
 * Every part is independently droppable: an empty persona, an empty rule library,
 * an empty skill catalog, an empty board, an absent learning review or an empty
 * knowledge index contributes nothing, and the separators never end up doubled.
 * @param {string} self - the self description block.
 * @param {string} persona - the persona body.
 * @param {string} ruleIndex - the rule index block; empty when no rule applies.
 * @param {string} skillIndex - the skill index block; empty when no skill applies.
 * @param {string} board - the task board block; empty when no task exists.
 * @param {string} learning - the learning block; empty when nothing is owed and no stored lesson matches.
 * @param {string} knowledgeIndex - the knowledge index block; empty unless the library is configured to show one.
 * @returns {string} the section text.
 */
function compose(self, persona, ruleIndex, skillIndex, board, learning, knowledgeIndex) {
  return [persona.trim(), self, ruleIndex, skillIndex, board, learning, knowledgeIndex].filter(block => block.length > 0).join('\n\n')
}

/**
 * Register the prompt section for the mounting preset's scope.
 * @param {import('@deepseek-ai/cordis').Context} ctx - the row's context.
 * @param {import('./persona/service.js').PersonaService} persona - persona source.
 * @param {import('./rule/service.js').RuleService} rules - rule source.
 * @param {import('./skill/service.js').SkillService} skills - skill source.
 * @param {import('./task/service.js').TaskService} tasks - task source.
 * @param {import('./knowledge/service.js').KnowledgeService} knowledge - knowledge source.
 * @param {import('./learning/service.js').LearningService} learning - learning source.
 * @param {{root: string, packageDir: string, version: string}} identity - the data directory and this package's own path and version.
 * @returns {() => void} the registration disposer.
 */
export function installSection(ctx, persona, rules, skills, tasks, knowledge, learning, identity) {
  return ctx.effect(() => ctx.systemPrompt.section({
    name: 'deployment:persona-prefix',
    order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
    text: assembly => compose(
      describeSelf({ ...identity, persona: persona.describe(assembly.scope) }),
      persona.promptFor(assembly.scope),
      rules.promptFor(assembly.scope),
      skills.promptFor(assembly.scope),
      tasks.boardFor(assembly.scope),
      learning.promptFor(assembly.scope),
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
 * session an assembly belongs to. The listener lives in this preset's scope, and
 * agent events travel up the scope chain, so it only sees this preset's agents.
 * @param {import('@deepseek-ai/cordis').Context} ctx - the row's context.
 * @param {import('./persona/service.js').PersonaService} persona - persona source.
 * @param {import('./rule/service.js').RuleService} rules - rule source.
 * @param {import('./skill/service.js').SkillService} skills - skill source.
 * @param {import('./task/service.js').TaskService} tasks - task source.
 * @param {import('./knowledge/service.js').KnowledgeService} knowledge - knowledge source.
 * @param {import('./learning/service.js').LearningService} learning - learning source.
 * @returns {() => void} the listener disposer.
 */
export function installSessionScope(ctx, persona, rules, skills, tasks, knowledge, learning) {
  return ctx.effect(
    () => ctx.on('agent/created', ({ agent }) => {
      persona.remember(agent)
      rules.remember(agent)
      skills.remember(agent)
      tasks.remember(agent)
      knowledge.remember(agent)
      learning.remember(agent)
    }),
    'token-fish.session-scope()',
  )
}
