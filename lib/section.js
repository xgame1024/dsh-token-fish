/**
 * The prompt section this preset contributes, and the scope bookkeeping that
 * lets it serve one session at a time.
 *
 * `prompts/<id>.md` is the section: what the agent is and where it writes comes
 * first, then the language it answers in, then who it is, then what constrains
 * it — in the order the template puts them, not in an order this module decides.
 * The persona body and the rule entries arrive as regions of that template, so a
 * deployment edits its prompt by editing the prompt (see
 * `share/prompt-library.js`, `rule/index-block.js`). A complete section is
 * restored as the whole system prompt, so everything that must reach the model
 * has to be part of it — a second prompt section would be dropped at assembly.
 *
 * The section carries no skill index, and nothing here reads the skill service:
 * the harness publishes the same catalog to every step as a skill-catalog
 * reminder, so a second copy only spent tokens on every request. A write made
 * through the fish tools still reaches the `skill` tool on the next step,
 * because the write invalidates the registry itself. A change made outside them —
 * a `SKILL.md` edited by hand, a bundle dropped into a layer directory, a
 * `git pull` — reaches it on the next process start, and a watcher over the
 * three layer directories is what would close that gap.
 *
 * The task board and the knowledge index are read on demand: the board through
 * the task tools, the library through `knowledge_search`. A cached prompt prefix
 * is reusable only while every token before it is unchanged, and those two move
 * between steps — one board update invalidated the entire prompt of the next
 * step, so a step that carries them pays for them again on every request. The
 * learning review travels for a different reason: it belongs to the end of a
 * turn rather than to a step, and arrives as a one-shot reminder (see
 * `reminder.js`).
 *
 * The section reuses the deployment slot's
 * own name, which shadows the deployment persona for this preset instead of
 * colliding with it, and its text is a function, so the persona and the rule
 * library are read again on the next model step, and registration happens once.
 *
 * Re-reading differs from rebuilding, though: a step whose inputs are unchanged
 * must see the *same* text, byte for byte. The rendered text is fingerprinted
 * before it is handed on, so an unchanged step returns the previous string
 * instance instead of a fresh equal copy, and a changed step names what moved —
 * the only way to tell which source moved the system prompt under an otherwise
 * stable cached prefix.
 *
 * @module dsh-token-fish/section
 */

import { checkTemplate, regionsOf } from './prompting/check.js'
import { DEFAULT_PROMPT } from './prompting/resolve.js'
import { normalizeResponseLanguage } from './share/i18n.js'
import { fieldOf, fillRegions, fillValues, readTemplate } from './share/prompt-library.js'

// A template's regions are an API, and the check lives with the prompt settings
// that declare the configurable ones.
export { REGIONS, checkTemplate } from './prompting/check.js'

/**
 * Report a template that injects rules but declares no entry format.
 *
 * Not fatal — a template may want bare bodies — but every rule body then renders
 * without the line naming it, which reads as an orphaned paragraph rather than as a
 * rule. Worth one line, once per template.
 * @param {{path: string, body: string, fields: Map<string, string | string[]>}} template - the template.
 * @param {{warn?: Function, warnOnce?: Function}} [logger] - where the line goes.
 * @returns {void}
 */
function warnEntryFormat(template, logger) {
  const regions = regionsOf(template)
  const injects = regions.includes('rules.bodies') || regions.includes('rules.index')
  if (injects === false) return
  if (fieldOf(template, 'rule.entry').length > 0) return
  const message = 'token-fish: ' + template.path + ' injects rules but declares no rule.entry, so entries render without their name line'
  if (typeof logger?.warnOnce === 'function') logger.warnOnce('entry|' + template.path, message)
  else logger?.warn?.(message)
}

/** A missing logger is silent, not an error: a prompt still has to render. */
function loggerless() {}

/**
 * Render one assembly's section from the prompt template.
 *
 * A template holds the whole skeleton and four regions hold what is rendered into
 * it: the answer-language line, the persona body, the rule bodies and the rule
 * index. A region a template does not name is content that prompt chose to leave
 * out — which is how one template serves a strict channel without an exclude
 * list, and why this module names no block of its own.
 *
 * Values are filled before regions, so a value that happens to contain braces is
 * never read as a region; a region's text is never scanned again, so a rule body
 * full of braces survives untouched.
 * The prompt itself is chosen here, from the model selection of the step being
 * assembled: this is the one place that knows both the selection and the file, so
 * it is the one place the choice can be made without caching it wrongly.
 * @param {{persona: object, rules: object, identity: {root: string, packageDir: string, version: string, language: string, responseLanguage?: string}, prompting?: object, selection?: {provider?: string, model?: string}, scope?: object}} input - the persona and rule services, this mount's identity, the prompt settings, the step's selection and the assembling scope.
 * @returns {string} the section text, empty when no template is found.
 */
export function describeSection({ persona, rules, identity, prompting, selection, scope }) {
  const resolved = prompting === undefined ? undefined : prompting.resolve(selection)
  const extra = prompting === undefined ? [] : prompting.sourceNames()
  const stepOnly = prompting === undefined ? [] : prompting.stepSourceNames()
  const wanted = resolved?.template ?? DEFAULT_PROMPT.template
  // Checked here and not only at mount: patch.yml is re-read on every step, so a
  // prompt that was sound at mount can stop being sound — a template that moved, or
  // a source that was re-marked `stability: step` — and the place to notice is the
  // step that would otherwise render it.
  //
  // A prompt that cannot be rendered falls back to the packaged template and not to
  // an empty string: the section is `complete`, so nothing else would fill in the
  // identity, the persona and the rules it drops. The packaged copy is the one
  // template guaranteed sound — it ships with no sources and no edits — which is why
  // the fallback reads it from the package rather than from the data root.
  let template = readTemplate({ id: wanted, root: identity.root })
  let problem = ''
  if (template === undefined) problem = 'is missing'
  else {
    const check = checkTemplate(template, { extra, stepOnly })
    if (check.problems.length > 0) problem = 'refused: ' + check.problems.join('; ')
  }
  if (problem.length > 0) {
    prompting?.warnOnce('prompt|' + wanted + '|' + problem,
      'token-fish: prompt template "' + wanted + '" ' + problem + ' — the packaged default is used instead')
    template = readTemplate({ id: DEFAULT_PROMPT.template, root: '' })
  }
  if (template === undefined) {
    prompting?.warnOnce('missing|packaged', 'token-fish: the packaged prompt template is missing; the system prompt stays empty')
    return ''
  }
  // Checked on every render, not only at mount: a prompt template can appear in the
  // data root after the mount, and the prompt that renders it is the one that would
  // otherwise show rule bodies with no line naming them.
  warnEntryFormat(template, { warnOnce: (key, message) => prompting?.warnOnce(key, message) ?? loggerless(message) });
  const parts = rules.blockFor(scope, resolved)
  const responseLanguage = resolved?.responseLanguage ?? identity.responseLanguage
  const values = {
    root: identity.root,
    packageDir: identity.packageDir,
    version: identity.version,
    label: labelOf(template, normalizeResponseLanguage(responseLanguage)),
    ...resolved?.values,
  }
  const regions = [
    { name: 'language', text: languageLine(template, responseLanguage) },
    { name: 'persona', text: persona.promptFor(scope, resolved?.persona).trim() },
    { name: 'rules.bodies', text: parts.bodies },
    { name: 'rules.index', text: parts.index },
  ]
  // Declared sources come last: they are the deployment's own text, and a name
  // they collide with would have been refused when the file was read.
  const stepSources = new Set(stepOnly)
  for (const source of prompting === undefined ? [] : prompting.sourceTexts(identity.root)) {
    // A step-level source may exist, but it may not ride the prompt: it moves
    // without anyone editing anything, and the prefix would be rebuilt on each move.
    if (stepSources.has(source.name)) continue
    regions.push(source)
  }
  return fillRegions(fillValues(template.body, values), regions)
}

/**
 * The model selection one assembly belongs to.
 *
 * The loop hands every assembly the step's own selection; a step that has not
 * chosen one yet falls back to the agent's route, which is what the first step of
 * a session runs on.
 * @param {object} [assembly] - the assembly context.
 * @returns {{provider?: string, model?: string}} the selection.
 */
export function selectionOf(assembly) {
  const selection = assembly?.modelSelection
  if (selection !== undefined && selection !== null && typeof selection.provider === 'string') {
    return { provider: selection.provider, model: selection.model }
  }
  const options = assembly?.agent?.options
  return { provider: options?.provider, model: options?.model }
}

/**
 * The name the answer language is shown under, in its own script.
 * @param {object} template - the prompt template.
 * @param {string} resolved - the resolved answer language.
 * @returns {string} the label, the language code itself when the template has none.
 */
function labelOf(template, resolved) {
  return fieldOf(template, 'label.' + resolved) || resolved
}

/**
 * The answer-language line the template declares.
 *
 * The sentence stays in the template rather than here: a prompt is text a model
 * has to follow, and its wording is a deployment decision. Only the language name
 * is ours, because that is the setting.
 * @param {object} template - the prompt template.
 * @param {string} responseLanguage - the configured answer language.
 * @returns {string} the line, empty when the template declares none.
 */
function languageLine(template, responseLanguage) {
  const resolved = normalizeResponseLanguage(responseLanguage)
  return fillValues(fieldOf(template, 'language'), { label: labelOf(template, resolved) })
}/**
 * Join one step's blocks into the section text.
 *
 * Every part is independently droppable: a template that renders nothing
 * contributes an empty string, and the separators stay single.
 *
 * The list is an array rather than positional parameters because the memo below
 * needs the blocks as data: it fingerprints them one by one and names the ones
 * that moved, which a fixed argument list expresses only by re-deciding the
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
 * rather than handing back text that differs.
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
 * string the previous step produced, so downstream code may treat an equal
 * copy as the same value. The fingerprints ride along so a rebuild can name the
 * blocks that moved — the evidence a cached prefix needs once it breaks.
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
     * Join one step's blocks, reusing the previous section while every block is equal.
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
 * Check every template this mount may render, before a model step does.
 *
 * A template is checked against the regions it will actually be given: the four
 * built-in ones plus whatever `patch.yml` declares. A declared prompt whose
 * template is missing is a problem here rather than an empty prompt later, and a
 * `stability: step` source in a template is refused with its reason, because the
 * alternative is a cost that only shows up on a bill.
 * @param {{prompting?: object, identity: {root: string}, logger?: object}} input - the prompt settings, this mount's identity and its logger.
 * @returns {string[]} one line per problem, empty when every template is sound.
 */
export function mountProblems({ prompting, identity, logger }) {
  const problems = []
  const extra = prompting === undefined ? [] : prompting.sourceNames()
  const stepOnly = prompting === undefined ? [] : prompting.stepSourceNames()
  const ids = [DEFAULT_PROMPT.template, ...(prompting?.config().prompts ?? []).map(prompt => prompt.template)]
  const seen = new Set()
  // Usage is collected across every template before it is judged: a source belongs
  // to the deployment, not to one prompt, and warning per template would report the
  // same unused name once for each prompt that legitimately does not need it.
  const used = new Set()
  for (const id of ids) {
    if (seen.has(id)) continue
    seen.add(id)
    const template = readTemplate({ id, root: identity.root })
    if (template === undefined) {
      // The packaged default is the last resort: when even that is absent there is
      // nothing to render, and a mount that starts anyway would serve an empty
      // system prompt with only a log line to explain it.
      problems.push('no prompt template found (expected prompts/' + id + '.md in the data root or the package)')
      continue
    }
    const check = checkTemplate(template, { extra, stepOnly })
    for (const problem of check.problems) problems.push(template.path + ': ' + problem)
    warnEntryFormat(template, logger);
    for (const name of extra) if (check.used.includes(name)) used.add(name)
  }
  for (const name of extra) if (used.has(name) === false) logger?.warn?.('token-fish: source "' + name + '" is declared but no template uses it')
  if (prompting !== undefined) problems.push(...prompting.validate(identity.root))
  return problems
}

/**
 * Register the prompt section for the mounting preset's scope.
 * @param {import('@deepseek-ai/cordis').Context} ctx - the row's context.
 * @param {import('./persona/service.js').PersonaService} persona - persona source.
 * @param {import('./rule/service.js').RuleService} rules - rule source.
 * @param {{root: string, packageDir: string, version: string, language: string}} identity - the data directory, this package's own path and version, and the prompt language.
 * @param {object} [prompting] - the deployment's prompt settings.
 * @returns {() => void} the registration disposer.
 */
export function installSection(ctx, persona, rules, identity, prompting) {
  return ctx.effect(() => {
    const problems = mountProblems({ prompting, identity, logger: ctx.logger })
    if (problems.length > 0) throw new Error('token-fish: ' + problems.join('; '))
    // One memo per registration: a rebuild names the blocks that moved, which is
    // the evidence a broken cached prefix needs to explain itself.
    const report = typeof ctx.logger?.debug === 'function'
      ? summary => ctx.logger.debug('token-fish: section rebuilt; changed=' + summary.changed.join(',')
        + ' (hits ' + summary.hits + ', misses ' + summary.misses + ')')
      : undefined
    const memo = createSectionMemo(report)
    return ctx.systemPrompt.section({
      name: 'deployment:persona-prefix',
      order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
      // One block: the template already decides where everything sits, so the
      // section has nothing of its own to order.
      text: assembly => {
        const selection = selectionOf(assembly)
        const resolved = prompting === undefined ? undefined : prompting.resolve(selection)
        const rendered = describeSection({ persona, rules, identity, prompting, selection, scope: assembly.scope })
        if (resolved !== undefined) prompting.checkBudget(resolved, rendered)
        return memo.compose([{ name: 'template', text: rendered }])
      },
      complete: true,
      // Persona prose, rule bodies, skill descriptions and task titles are
      // literal: `{{...}}` inside them stays as written.
      interpolate: false,
    })
  }, 'token-fish.section()')
}

/**
 * The mount point for the blocks that move between steps.
 *
 * The table holds zero entries today: the board and the knowledge index are read
 * — the board through the task tools, the library through `knowledge_search` —
 * on demand, so both stay out of the assembly. The table stays because it is the
 * one place a moving block belongs, and the reason is a measurement: the kernel's
 * RuntimeContextProjection compares the whole `sections` array in one
 * `deepEqualJson` call, so any section moving re-sends every section — the
 * deferred tool catalog in that same snapshot is reordered by each
 * `tool_search` / `tool_describe`, and one measured turn (71 steps) re-sent the
 * full snapshot 8 times. A block that earns its cost goes in as one
 * `{name, order, read}` entry, and every other line stays as it is.
 * @param {import('@deepseek-ai/cordis').Context} ctx - the row's context.
 * @returns {() => void} the registration disposer.
 */
export function installDynamicContext(ctx) {
  /** @type {{name: string, order: number, read: (scope: unknown) => string}[]} */
  const blocks = []
  return ctx.effect(() => {
    const disposers = blocks.map(block => ctx.systemPrompt.context({
      name: block.name,
      order: block.order,
      text: assembly => block.read(assembly.scope),
      // Persona prose, task titles and lesson text are literal: `{{...}}` inside
      // them stays as written.
      interpolate: false,
      // A block mounted here lives outside the prompt section, so suppressing
      // optional runtime context would hide it entirely; required keeps it in the
      // assembly wherever a deployment suppresses the optional ones.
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
 * @param {import('./task/service.js').TaskService} tasks - task source.
 * @param {import('./knowledge/service.js').KnowledgeService} knowledge - knowledge source.
 * @param {import('./learning/service.js').LearningService} learning - learning source.
 * @returns {() => void} the listener disposer.
 */
export function installSessionScope(ctx, persona, rules, tasks, knowledge, learning) {
  return ctx.effect(
    () => ctx.on('agent/created', ({ agent }) => {
      persona.remember(agent)
      rules.remember(agent)
      tasks.remember(agent)
      knowledge.remember(agent)
      learning.remember(agent)
    }),
    'token-fish.session-scope()',
  )
}
