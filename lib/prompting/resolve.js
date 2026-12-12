/**
 * Which prompt serves one model step.
 *
 * A prompt is chosen by the model selection of the step itself, not by the
 * session: a session can switch models mid-conversation, and the prompt that
 * fits a strict endpoint may be the wrong one for the next step. The selection
 * arrives with every assembly (see `dsh-agent-loop`), so the answer is computed
 * from the step rather than cached against the session.
 *
 * A selector is `provider` or `provider:model`, both globs, and both compared
 * without case: a route or a model id is written by whoever registered it, and a
 * deployment that typed it in a different case meant the same route.
 *
 * @module dsh-token-fish/prompting/resolve
 */

/** The prompt a step uses when nothing matches: the packaged template. */
export const DEFAULT_PROMPT = {
  id: 'default',
  priority: 0,
  selectors: [],
  template: 'default',
  persona: undefined,
  budget: undefined,
  inject: undefined,
}

/**
 * Match one glob against one value.
 *
 * `*` is the only metacharacter: a route and a model id are compared as text, and
 * a pattern with no star is the case-insensitive equality a reader expects.
 * @param {string} pattern - the pattern, possibly holding stars.
 * @param {string} value - the text to test.
 * @returns {boolean} whether the pattern matches.
 */
export function globMatch(pattern, value) {
  const source = String(pattern)
    .split('*')
    .map(part => part.replace(/[.*+?^${}()|[\]\\]/gu, match => '\\' + match))
    .join('[\\s\\S]*')
  return new RegExp('^' + source + '$', 'iu').test(String(value))
}

/**
 * Test one selector against one model selection.
 * @param {{provider: string, model: string}} selector - the selector's two globs.
 * @param {{provider?: string, model?: string}} selection - the step's provider and model.
 * @returns {boolean} whether this selector claims the step.
 */
export function selectorMatches(selector, selection) {
  const provider = selection?.provider
  const model = selection?.model
  if (typeof provider !== 'string' || provider.length === 0) return false
  if (globMatch(selector.provider, provider) === false) return false
  // A selector that names no model claims every model of its route.
  if (selector.model === '*') return true
  if (typeof model !== 'string' || model.length === 0) return false
  return globMatch(selector.model, model)
}

/**
 * Test whether one prompt claims one step.
 * @param {object} prompt - a configured prompt.
 * @param {{provider?: string, model?: string}} selection - the step's provider and model.
 * @returns {boolean} whether any of its selectors matches.
 */
export function promptMatches(prompt, selection) {
  return prompt.selectors.some(selector => selectorMatches(selector, selection))
}

/**
 * Choose the prompt for one step.
 *
 * Every prompt that claims the step is a candidate; the highest `priority` wins
 * and the id settles a tie, so the choice depends on the file and not on the
 * order two keys happened to be written in. Nothing claiming the step is the
 * ordinary case — a deployment with one prompt has one prompt.
 * @param {object[]} prompts - the configured prompts.
 * @param {{provider?: string, model?: string}} selection - the step's provider and model.
 * @returns {{prompt: object, alsoMatched: object[]}} the chosen prompt and the ones it outranked.
 */
export function pickPrompt(prompts, selection) {
  const claimed = (prompts ?? []).filter(prompt => promptMatches(prompt, selection))
  if (claimed.length === 0) return { prompt: DEFAULT_PROMPT, alsoMatched: [] }
  const ranked = [...claimed].sort((left, right) => right.priority - left.priority || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
  return { prompt: ranked[0], alsoMatched: ranked.slice(1) }
}

/**
 * Name one selection for a log line or a tool result.
 * @param {{provider?: string, model?: string}} selection - the step's provider and model.
 * @returns {string} the selection, or a placeholder when the step named none.
 */
export function describeSelection(selection) {
  const provider = selection?.provider
  const model = selection?.model
  if (typeof provider !== 'string' || provider.length === 0) return '(no model selection)'
  return provider + (typeof model === 'string' && model.length > 0 ? ' / ' + model : '')
}
