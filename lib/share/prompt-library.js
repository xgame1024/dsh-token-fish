/**
 * The prompt template this preset renders, read as a document rather than as code.
 *
 * One prompt is one template: `prompts/<id>.md` holds the whole skeleton of the
 * system prompt — identity, answer language, persona slot, rule slots — in the
 * order the model reads it, and `prompts/default.md` is the one every install
 * starts from. A directory under the data root overrides the same name in the
 * package, so the wording of a deployment is editable without touching the
 * installed package.
 *
 * A template carries two kinds of hole: `{name}` is a value the plugin knows at
 * assembly (`{root}`, `{version}`, `{label}`), and `{{name}}` is a region the
 * plugin fills with rendered content (the persona body, the rule entries). Values
 * are substituted first and regions second, so text arriving in a region is never
 * read as a value again — a rule body full of braces survives untouched.
 *
 * Reading never throws and never guesses. A missing file yields nothing, and the
 * caller contributes an empty prompt; an unknown placeholder is left exactly as
 * written, so a typo is visible in the prompt instead of silently swallowing a
 * line.
 *
 * @module dsh-token-fish/share/prompt-library
 */

import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from './frontmatter.js'

/** The template every install starts from, and the one a channel falls back to. */
export const DEFAULT_PROMPT_ID = 'default'

/** Templates published inside this package; read-only at runtime. */
const PACKAGE_DIR = fileURLToPath(new URL('../../prompts/', import.meta.url))

/** Templates carry this suffix. */
const SUFFIX = '.md'

/** Templates already read, reused while the file is unchanged (mtime and size). */
const cache = new Map()

/**
 * The directories a template is looked for in, most specific first.
 * @param {string} [root] - this plugin data root.
 * @returns {string[]} the directories, the data root first.
 */
export function promptDirectories(root) {
  return root === undefined || root === '' ? [PACKAGE_DIR] : [join(root, 'prompts'), PACKAGE_DIR]
}

/**
 * Read one file into its fields and body, reusing the previous read while the file is unchanged.
 * @param {string} path - the absolute path.
 * @returns {{fields: Map<string, string | string[]>, body: string, path: string} | undefined} the template, or undefined when it is missing, empty or unreadable.
 */
function readFile(path) {
  let stat
  try {
    stat = statSync(path)
  } catch {
    cache.delete(path)
    return undefined
  }
  const frame = stat.mtimeMs + ":" + stat.size
  const hit = cache.get(path)
  if (hit !== undefined && hit.frame === frame) return hit.template
  let template
  try {
    const parsed = parse(readFileSync(path, 'utf8'))
    const body = parsed.body.trim()
    template = body.length === 0 ? undefined : { fields: parsed.fields, body, path }
  } catch {
    cache.delete(path)
    return undefined
  }
  cache.set(path, { frame, template })
  return template
}

/**
 * Read one prompt template: the deployment's own file first, the packaged one after it.
 *
 * A prompt is named by the same id on both sides, so an install that ships a
 * template and a deployment that edited it never disagree about which prompt a
 * channel meant.
 * @param {{id: string, root?: string}} input - the prompt id and the data root.
 * @returns {{fields: Map<string, string | string[]>, body: string, path: string} | undefined} the template, or undefined when neither directory holds one.
 */
export function readTemplate({ id, root }) {
  const file = id + SUFFIX
  for (const directory of promptDirectories(root)) {
    const template = readFile(join(directory, file))
    if (template !== undefined) return template
  }
  return undefined
}

/**
 * Read one frontmatter field as a single trimmed line.
 * @param {{fields: Map<string, string | string[]>} | undefined} prompt - the template.
 * @param {string} key - the field name.
 * @returns {string} the line, or an empty string when the field is absent or holds a list.
 */
export function fieldOf(prompt, key) {
  const value = prompt === undefined ? undefined : prompt.fields.get(key)
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Fill the values one template declares.
 *
 * A value that is not known is left as written: a placeholder left in the prompt is
 * evidence of what is missing, while a silently dropped line is not.
 * @param {string} text - the text to fill.
 * @param {Record<string, unknown>} [values] - the values, by placeholder name.
 * @returns {string} the text.
 */
export function fillValues(text, values) {
  if (values === undefined) return String(text)
  return String(text).replace(/\{(\w+)\}/gu, (whole, name) => {
    const value = values[name]
    return value === undefined || value === null ? whole : String(value)
  })
}

/**
 * Fill the regions of one template, in one pass.
 *
 * One pass is the point: a region's content is text a deployment wrote, and text
 * that happens to contain `{{…}}` must stay text. Scanning the template once and
 * never re-reading what was inserted is what makes that true — a second pass over
 * the result would let a rule body, a persona, or a note file pull in another
 * region by naming it.
 *
 * A region that renders nothing takes its own paragraph with it, so a prompt that
 * says nothing about the user's rules leaves no blank line where those rules
 * would have been. A region the template names but the caller does not provide
 * stays exactly as written: that is a typo the prompt shows instead of hiding.
 * @param {string} text - the template body.
 * @param {{name: string, text: string}[]} entries - the rendered regions.
 * @returns {string} the rendered body.
 */
export function fillRegions(text, entries) {
  if (entries.length === 0) return String(text).trim()
  const byName = new Map(entries.map(entry => [entry.name, entry.text]))
  const pattern = new RegExp('\\{\\{(' + [...byName.keys()].map(escapePattern).join('|') + ')\\}\\}', 'gu')
  // A NUL marks a region that rendered nothing; it cannot occur in prompt text, so
  // it is safe to carry through the pass and collapse afterwards.
  const EMPTY = '\u0000'
  const filled = String(text).replace(pattern, (_whole, name) => {
    const content = byName.get(name)
    return content.length > 0 ? content : EMPTY
  })
  return filled
    .split('\n\n' + EMPTY + '\n\n').join('\n\n')
    .split(EMPTY + '\n\n').join('')
    .split('\n\n' + EMPTY).join('')
    .split(EMPTY).join('')
    .trim()
}

/**
 * Escape one region name for use inside a regular expression.
 * @param {string} name - the region name, possibly holding dots.
 * @returns {string} the escaped name.
 */
function escapePattern(name) {
  return name.replace(/[.*+?^${}()|[\]\\]/gu, match => '\\' + match)
}

/**
 * Join the parts of one block: strip the edges, drop what is empty, keep one blank line between parts.
 *
 * Every block leaves parts that a given step does not need — no user rules yet,
 * no persona chosen — so the join has to survive an empty part without leaving a
 * double blank line behind.
 * @param {string[]} parts - the parts in prompt order.
 * @returns {string} the block, empty when every part is.
 */
export function joinBlock(parts) {
  return parts.map(part => part.trim()).filter(part => part.length > 0).join('\n\n')
}
