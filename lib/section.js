/**
 * The prompt section this preset contributes, and the scope bookkeeping that
 * lets it serve one session at a time.
 *
 * The persona body, the self description, the rule index and the skill index
 * travel as one section: a complete section is restored as the whole system
 * prompt, so everything that must reach the model has to be part of it — a
 * second prompt section would be dropped at assembly.
 *
 * The task board, the learning review and the knowledge index deliberately do
 * *not* travel here. A cached prompt prefix is reusable only while every token
 * before it is unchanged, and those three move between steps — one board update
 * invalidated the entire prompt of the next step. They ride the runtime-context
 * channel instead (see {@link installDynamicContext}): one durable
 * `<system-reminder>` at the end of the history, emitted only when its value
 * changed, leaving the prefix byte-stable. The section reuses the deployment slot's
 * own name, which shadows the deployment persona for this preset instead of
 * colliding with it, and its text is a function, so the persona, the rule
 * library and the skill catalog are read again on the next model step without
 * re-registering anything.
 *
 * Re-reading is not the same as rebuilding, though: a step whose inputs are
 * unchanged must see the *same* text, byte for byte. The blocks are fingerprinted
 * before they are joined, so an unchanged step returns the previous string
 * instance instead of a fresh equal copy, and a changed step names the blocks it
 * rebuilt — the only way to tell which of the seven sources moved the system
 * prompt under an otherwise stable cached prefix.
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
 * Join one step's blocks into the section text.
 *
 * Every part is independently droppable: an empty persona, an empty rule library,
 * an empty skill catalog, an empty board, an absent learning review or an empty
 * knowledge index contributes nothing, and the separators never end up doubled.
 *
 * The list is an array rather than positional parameters because the memo below
 * needs the blocks as data: it fingerprints them one by one and names the ones
 * that moved, which a fixed argument list cannot express without re-deciding the
 * order in two places.
 * @param {string[]} blocks - the blocks in the order the prompt shows them.
 * @returns {string} the section text.
 */
function compose(blocks) {
  return blocks.map(block => block.trim()).filter(block => block.length > 0).join('\n\n')
}

/**
 * FNV-1a fingerprint of one block.
 *
 * Cheap by design: fingerprinting the blocks costs one linear pass over text this
 * step already produced, while rebuilding costs a join over the same bytes plus
 * the allocations it makes. The hash only has to separate "unchanged" from
 * "changed"; the reuse also compares the candidate text, so a collision rebuilds
 * instead of handing back text that does not match.
 * @param {string} text - the block text.
 * @returns {number} a 32-bit unsigned fingerprint.
 */
export function fingerprintOf(text) {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

/**
 * Memoize the composed section across model steps.
 *
 * A step costs a full request either way; what this saves is the rebuild itself
 * and, more importantly, the identity churn: an unchanged step hands back the very
 * string the previous step produced, so nothing downstream has to treat an equal
 * copy as a change. The fingerprints ride along so a rebuild can name the blocks
 * that moved — the missing evidence when a cached prefix breaks.
 * @param {(summary: {changed: string[], hits: number, misses: number}) => void} [report] - called after each rebuild with the blocks that forced it.
 * @returns {{compose: (blocks: {name: string, text: string}[]) => string, stats: () => {hits: number, misses: number}}} the memo.
 */
export function createSectionMemo(report) {
  let lastKeys = []
  let lastParts = []
  let lastText = ''
  let hits = 0
  let misses = 0
  return {
    /**
     * Join one step's blocks, reusing the previous section when nothing moved.
     * @param {{name: string, text: string}[]} blocks - the blocks in prompt order.
     * @returns {string} the section text, unchanged by identity while it is unchanged by value.
     */
    compose(blocks) {
      const texts = blocks.map(block => block.text)
      const keys = texts.map(fingerprintOf)
      const unchanged = lastKeys.length === keys.length
        && keys.every((key, index) => key === lastKeys[index])
        && texts.every((text, index) => text === lastParts[index])
      if (unchanged) {
        hits += 1
        return lastText
      }
      const changed = lastKeys.length === 0
        ? blocks.map(block => block.name)
        : blocks.filter((block, index) => keys[index] !== lastKeys[index]).map(block => block.name)
      misses += 1
      lastKeys = keys
      lastParts = texts
      lastText = compose(texts)
      report?.({ changed, hits, misses })
      return lastText
    },
    /** @returns {{hits: number, misses: number}} how many steps reused the section and how many rebuilt it. */
    stats() {
      return { hits, misses }
    },
  }
}

/**
 * Register the prompt section for the mounting preset's scope.
 * @param {import('@deepseek-ai/cordis').Context} ctx - the row's context.
 * @param {import('./persona/service.js').PersonaService} persona - persona source.
 * @param {import('./rule/service.js').RuleService} rules - rule source.
 * @param {import('./skill/service.js').SkillService} skills - skill source.
 * @param {{root: string, packageDir: string, version: string}} identity - the data directory and this package's own path and version.
 * @returns {() => void} the registration disposer.
 */
export function installSection(ctx, persona, rules, skills, identity) {
  return ctx.effect(() => {
    // One memo per registration: a rebuild names the blocks that moved, which is
    // the evidence a broken cached prefix never leaves behind on its own.
    const report = typeof ctx.logger?.debug === 'function'
      ? summary => ctx.logger.debug('token-fish: section rebuilt; changed=' + summary.changed.join(',')
        + ' (hits ' + summary.hits + ', misses ' + summary.misses + ')')
      : undefined
    const memo = createSectionMemo(report)
    return ctx.systemPrompt.section({
      name: 'deployment:persona-prefix',
      order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
      text: assembly => memo.compose([
        { name: 'persona', text: persona.promptFor(assembly.scope) },
        { name: 'self', text: describeSelf({ ...identity, persona: persona.describe(assembly.scope) }) },
        { name: 'rules', text: rules.promptFor(assembly.scope) },
        { name: 'skills', text: skills.promptFor(assembly.scope) },
      ]),
      complete: true,
      // Persona prose, rule bodies, skill descriptions and task titles are
      // literal: `{{...}}` inside them must not resolve.
      interpolate: false,
    })
  }, 'token-fish.section()')
}

/**
 * Register the blocks that move between steps as runtime context.
 *
 * The order mirrors how much they matter for the next action: the board first,
 * then what learning owes, then what the library holds. Each provider is read
 * again on assembly and on admission refresh, and the loop commits a snapshot
 * only when the value differs from the retained one — so a step that changes
 * nothing costs nothing, and a step that changes something appends one reminder
 * at the end of the history instead of rewriting the prompt head.
 * @param {import('@deepseek-ai/cordis').Context} ctx - the row's context.
 * @param {import('./task/service.js').TaskService} tasks - task source.
 * @param {import('./learning/service.js').LearningService} learning - learning source.
 * @param {import('./knowledge/service.js').KnowledgeService} knowledge - knowledge source.
 * @returns {() => void} the registration disposer.
 */
export function installDynamicContext(ctx, tasks, learning, knowledge) {
  const blocks = [
    { name: 'token-fish:tasks', order: 200, read: scope => tasks.boardFor(scope) },
    { name: 'token-fish:learning', order: 300, read: scope => learning.promptFor(scope) },
    { name: 'token-fish:knowledge', order: 400, read: scope => knowledge.promptFor(scope) },
  ]
  return ctx.effect(() => {
    const disposers = blocks.map(block => ctx.systemPrompt.context({
      name: block.name,
      order: block.order,
      text: assembly => block.read(assembly.scope),
      // Task titles, lesson prose and knowledge headings are literal: `{{...}}`
      // inside them must not resolve.
      interpolate: false,
      // These three no longer have a system-prompt copy, so suppressing optional
      // runtime context would hide the board and the library entirely. Required
      // keeps them in the assembly wherever a deployment suppresses the optional
      // ones.
      required: true,
    }))
    return () => {
      for (const dispose of disposers) dispose()
    }
  }, 'token-fish.context()')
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
