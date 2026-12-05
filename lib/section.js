/**
 * The prompt section this preset contributes, and the scope bookkeeping that
 * lets it serve one session at a time.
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
 * Join the persona body and the self description into one section text.
 *
 * An empty persona contributes nothing, and the separator never ends up doubled.
 * @param {string} self - the self description block.
 * @param {string} persona - the persona body.
 * @returns {string} the section text.
 */
function compose(self, persona) {
  return [persona.trim(), self].filter(block => block.length > 0).join('\n\n')
}

/**
 * Register the prompt section for the mounting preset's scope.
 * @param {import('@deepseek-ai/cordis').Context} ctx - the row's context.
 * @param {import('./persona/service.js').PersonaService} persona - persona source.
 * @param {{root: string, packageDir: string, version: string}} identity - the data directory and this package's own path and version.
 * @returns {() => void} the registration disposer.
 */
export function installSection(ctx, persona, identity) {
  return ctx.effect(() => ctx.systemPrompt.section({
    name: 'deployment:persona-prefix',
    order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
    text: assembly => compose(
      describeSelf({ ...identity, persona: persona.describe(assembly.scope) }),
      persona.promptFor(assembly.scope),
    ),
    complete: true,
    // A persona body is literal: `{{...}}` inside it must not resolve.
    interpolate: false,
  }), 'token-fish.section()')
}

/**
 * Learn the session behind each agent scope, so the section can resolve the
 * session an assembly belongs to.
 * @param {import('@deepseek-ai/cordis').Context} ctx - the row's context.
 * @param {import('./persona/service.js').PersonaService} persona - persona source.
 * @returns {() => void} the listener disposer.
 */
export function installSessionScope(ctx, persona) {
  return ctx.effect(
    () => ctx.on('agent/created', ({ agent }) => {
      persona.remember(agent)
    }),
    'token-fish.session-scope()',
  )
}
