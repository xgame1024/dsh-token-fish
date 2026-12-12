/**
 * How a set of rules reads in the system prompt: one entry per rule, the plugin
 * layer's bodies in front of the index the other layers leave.
 *
 * Kept apart from the service for one reason: this is the only part of the rule
 * module that writes prompt text, and it is a pure function of the entries and
 * the template's entry format. The service owns reading, writing and precedence;
 * what a reader sees is decided here, which is also what makes the phrasing
 * verifiable without mounting the plugin.
 *
 * Nothing here reads a file. An entry line is `{name}` and `{label}` filled into
 * the template's `rule.entry`, and whether a rule carries its body is read from
 * the injection settings, which default to "the plugin layer ships its bodies and
 * every other layer is an index entry".
 *
 * @module dsh-token-fish/rule/index-block
 */

import { fillValues, joinBlock } from '../share/prompt-library.js'
import { FIELDS } from './store.js'

/**
 * Order entries for the prompt: by layer, then by name, so editing one rule
 * leaves the rest of the block — and the reusable prompt prefix — unchanged.
 * @param {object} left - one entry.
 * @param {object} right - another entry.
 * @returns {number} their order.
 */
/** The mode a rule takes when neither the prompt nor the deployment says otherwise. */
const LAYER_DEFAULT = { plugin: 'body', user: 'index', project: 'index' }

/**
 * How one rule travels in the prompt: its body, its entry alone, or not at all.
 *
 * Three layers of specificity, most specific first: a rule named in the injection
 * settings, then its own layer, then the deployment default. Naming one rule is
 * therefore enough to rephrase the prompt around it, which is the whole point of
 * the setting — the eleven plugin rules are the largest fixed cost of every
 * request, and which of them a channel needs is a deployment decision.
 * @param {object} rule - a rule carrying its `scope`.
 * @param {{default?: string, layers?: object, names?: object} | undefined} inject - the merged injection settings.
 * @returns {string} `body`, `index` or `off`.
 */
export function modeOf(rule, inject) {
  const named = inject?.names?.[rule.name]
  if (named !== undefined) return named
  const layer = inject?.layers?.[rule.scope]
  if (layer !== undefined) return layer
  if (inject?.default !== undefined) return inject.default
  return LAYER_DEFAULT[rule.scope] ?? 'index'
}

/**
 * Order entries for the prompt: by layer, then by name, so editing one rule
 * leaves the rest of the block — and the reusable prompt prefix — unchanged.
 * @param {object} left - one entry.
 * @param {object} right - another entry.
 * @returns {number} their order.
 */
export function compareForIndex(left, right) {
  return left.rank - right.rank || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
}

/**
 * Render one indexed field's value exactly as the rule file stores it.
 *
 * The prompt repeats the file rather than paraphrasing it: a list keeps one
 * value per line instead of being joined into a sentence, and a choice keeps
 * the key that was written instead of being resolved to a label. Whatever the
 * index shows can then be grepped straight back to the line it came from.
 * @param {object} field - the field declaration.
 * @param {unknown} value - the rule's value for it.
 * @returns {string[]} one value per line; empty values are dropped by the caller.
 */
function indexValue(field, value) {
  if (field.type === 'list') return Array.isArray(value) ? value.map(item => String(item ?? '')) : []
  return [String(value ?? '')]
}

/**
 * Render one rule as the lines the prompt shows: the entry line naming the
 * subject and the layer that supplies it, then one nested bullet per remaining
 * indexed field — the file's own key, then a list one value per line or a scalar
 * on that bullet's own line. The name doubles as the rule's identity, so the
 * entry names it once.
 *
 * The fields are bullets rather than lines merely indented under the entry
 * because the section is Markdown: an indented line continues the entry's
 * paragraph, so the name and the first field reached the screen as one line. A
 * nested list gives every field a line of its own in the source and on the page.
 * @param {object} rule - a rule carrying its `scopeLabel`.
 * @param {string} entry - the entry line format, `{name}` and `{label}` as holes.
 * @returns {string[]} the lines, empty when the template declares no entry format.
 */
export function entryLines(rule, entry) {
  if (entry.length === 0) return []
  const label = rule.scopeLabel ?? rule.scope
  const lines = [fillValues(entry, { name: rule.name, label })]
  for (const field of FIELDS) {
    if (field.indexed !== true || field.key === 'name') continue
    const values = indexValue(field, rule[field.key]).filter(text => text.length > 0)
    if (values.length === 0) continue
    if (values.length === 1) {
      lines.push('  - ' + field.key + ': ' + values[0])
      continue
    }
    lines.push('  - ' + field.key + ':')
    for (const value of values) lines.push('    - ' + value)
  }
  return lines
}

/**
 * Render one rule as the lines the prompt shows for it: its entry lines, and for
 * a rule whose body travels in the prompt the body itself.
 *
 * The body is indented under its entry, so the two stay one item: the lines above
 * say what the rule is for, these say what it says. That is the whole point of
 * carrying the body — the model follows the rule straight from the prompt.
 * @param {object} rule - a rule carrying its `scopeLabel`.
 * @param {string} entry - the entry line format.
 * @param {boolean} carryBody - whether this rule's body travels with it.
 * @returns {string[]} the lines.
 */
function ruleLines(rule, entry, carryBody) {
  const lines = entryLines(rule, entry)
  if (!carryBody) return lines
  const body = typeof rule.content === 'string' ? rule.content.trim() : ''
  if (body.length === 0) return lines
  // A blank line ends the entry's bullet list, so the body reads as the rule's own
  // text instead of continuing the last field bullet.
  lines.push('')
  // Blank lines stay blank: indenting them would leave trailing whitespace in the prompt.
  for (const text of body.split('\n')) lines.push(text.trim().length === 0 ? '' : '  ' + text)
  return lines
}

/**
 * Count the rules in each shape, for the report a deployment reads.
 * @param {object[]} entries - the effective rules.
 * @param {{default?: string, layers?: object, names?: object}} [inject] - the merged injection settings.
 * @returns {{body: number, index: number, off: number}} one count per mode.
 */
export function countsOf(entries, inject) {
  const counts = { body: 0, index: 0, off: 0 }
  for (const rule of entries) {
    const mode = modeOf(rule, inject)
    counts[mode] = (counts[mode] ?? 0) + 1
  }
  return counts
}

/**
 * The rules whose bodies travel in the prompt, in prompt order.
 *
 * The plugin layer is the preset's own rule set: those rules define the agent the
 * user installed and they are read on every step, so their bodies ship whole and
 * the model follows them straight from the prompt. A user or project rule is the
 * user's own writing, stays an index entry, and its body is fetched once its
 * triggers match.
 * A rule that is off everywhere is not here either: `off` means the prompt does not
 * mention it at all, and the model reaches it through `rule_get` if it ever has a
 * reason to.
 * @param {object[]} entries - the effective rules, each carrying its `scopeLabel`.
 * @param {string} entry - the entry line format.
 * @param {{default?: string, layers?: object, names?: object}} [inject] - the merged injection settings.
 * @returns {string} the rendered part, empty when no rule carries a body.
 */
export function bodiesOf(entries, entry, inject) {
  return entries
    .filter(rule => modeOf(rule, inject) === 'body')
    .sort(compareForIndex)
    .flatMap(rule => ruleLines(rule, entry, true))
    .join('\n')
}

/**
 * The index of the layers kept for lookup, in prompt order.
 *
 * The lead-in belongs to this part alone: a library with nothing left to look up
 * says nothing about looking anything up, so the part renders empty and the
 * template's region disappears with it.
 * @param {object[]} entries - the effective rules, each carrying its `scopeLabel`.
 * @param {string} entry - the entry line format.
 * @param {string} lead - the template's lead-in sentence, empty when it declares none.
 * @param {{default?: string, layers?: object, names?: object}} [inject] - the merged injection settings.
 * @returns {string} the rendered part, empty when no rule is left as an index.
 */
export function indexOf(entries, entry, lead, inject) {
  const indexed = entries.filter(rule => modeOf(rule, inject) === 'index').sort(compareForIndex)
  if (indexed.length === 0) return ''
  return joinBlock([lead, indexed.flatMap(rule => ruleLines(rule, entry, false)).join('\n')])
}
