/**
 * What a prompt template may refer to, and what it may not.
 *
 * A region is an API: the four built-in ones are the plugin's own facts, and a
 * deployment may declare sources of its own to name more. A name outside that set
 * would otherwise sit in the prompt as literal braces for the rest of the
 * session, which is why the check runs where the prompt mounts rather than when a
 * model step happens to render it.
 *
 * `stability` is checked here too, and it is the reason this module exists at all:
 * a source that changes on its own — every step, without anyone editing anything —
 * reads like ordinary prompt text and quietly costs a full prompt every step it
 * changes. Refusing it at mount is the only place the cost can be refused without
 * a bill to discover it later.
 *
 * @module dsh-token-fish/prompting/check
 */

/** The regions a template may name without declaring anything. */
export const REGIONS = ['language', 'persona', 'rules.bodies', 'rules.index']

/** Region markers in a template body. */
const MARKER = /\{\{([A-Za-z0-9_.-]+)\}\}/gu

/**
 * Check one template against the regions it will be rendered with.
 * @param {{body: string, path: string}} template - the prompt template.
 * @param {{extra?: string[], stepOnly?: string[]}} [options] - the declared source names, and the ones whose content moves on its own.
 * @returns {string[]} one line per problem, empty when the template is sound.
 */
export function checkTemplate(template, options = {}) {
  const extra = options.extra ?? []
  const stepOnly = options.stepOnly ?? []
  const known = [...REGIONS, ...extra]
  const problems = []
  const counts = new Map()
  for (const match of String(template.body).matchAll(MARKER)) {
    counts.set(match[1], (counts.get(match[1]) ?? 0) + 1)
  }
  for (const [name, count] of counts) {
    if (known.includes(name) === false) {
      problems.push('unknown region {{' + name + '}}; available: ' + known.map(item => '{{' + item + '}}').join(', '))
      continue
    }
    if (stepOnly.includes(name)) {
      problems.push('{{' + name + '}} is declared with stability: step — it changes without anyone editing anything, so it would void the prompt prefix on every step it moves; drop it from the template')
      continue
    }
    // Twice is a duplicated block, not an intent: it would double the tokens of
    // something that is read on every step.
    if (count > 1) problems.push('region {{' + name + '}} appears ' + count + ' times')
  }
  const used = extra.filter(name => counts.has(name))
  const unused = extra.filter(name => counts.has(name) === false)
  return { problems, used, unused }
}

/**
 * Report the regions one template names, in the order they appear.
 * @param {{body: string}} template - the prompt template.
 * @returns {string[]} the names.
 */
export function regionsOf(template) {
  return [...new Set([...String(template.body).matchAll(MARKER)].map(match => match[1]))]
}
