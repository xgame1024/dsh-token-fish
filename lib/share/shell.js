/**
 * The shell text helpers both gates read a command line with: how a tool call
 * turns into strings, how a command line splits into fragments, and how a
 * fragment turns into bare tokens.
 *
 * They describe what a command looks like rather than what any gate decides: the git
 * gate asks which invocation a fragment runs, the tmp gate asks which path a
 * fragment writes. Two gates reading the same line the same way is the point,
 * so the reader lives here rather than being copied into each.
 *
 * @module dsh-token-fish/share/shell
 */

/**
 * Collect every string a tool call carries, depth-first and bounded so a
 * pathological argument tree reaches the depth cap and returns early.
 * @param {unknown} value - one argument node.
 * @param {string[]} out - the strings found so far.
 * @param {number} depth - current depth.
 * @returns {string[]} every string in the call.
 */
export function textsOf(value, out, depth) {
  if (depth > 3 || value === null || value === undefined) return out
  if (typeof value === 'string') {
    out.push(value)
    return out
  }
  if (Array.isArray(value)) {
    for (const item of value) textsOf(item, out, depth + 1)
    return out
  }
  if (typeof value === 'object') {
    for (const item of Object.values(value)) textsOf(item, out, depth + 1)
  }
  return out
}

/**
 * Strip the quoting a shell removes before it looks at the program name.
 * @param {string} token - one raw token.
 * @returns {string} the token with its surrounding quotes removed.
 */
export function bare(token) {
  return token.replace(/^["'`]+/, '').replace(/["'`]+$/, '')
}

/**
 * Strip one layer of quoting around a whole command, so "git commit" reads as
 * the program git.
 * @param {string} fragment - one shell fragment.
 * @returns {string} the fragment with the wrapping quote pair removed.
 */
export function unquoted(fragment) {
  const text = fragment.trim()
  const quote = text[0]
  if ((quote === '"' || quote === "'" || quote === '`') && text.length > 1 && text[text.length - 1] === quote) {
    return text.slice(1, -1)
  }
  return text
}

/**
 * One command line, split where a shell would start a new program.
 * @param {string} text - a command, a script, or a terminal keystroke line.
 * @returns {string[]} the fragments to inspect.
 */
export function fragmentsOf(text) {
  return text.split(/\r?\n|;|&&|\|\||\|/)
}

/**
 * The tokens of one fragment, quotes handled the way a shell handles them.
 * @param {string} fragment - one shell fragment.
 * @returns {string[]} the bare tokens.
 */
export function tokensOf(fragment) {
  const matched = unquoted(fragment).match(/(?:"[^"]*"|'[^']*'|\S)+/g)
  if (matched === null) return []
  return matched.map(bare)
}

/** Programs a shell line may name before the one that matters. */
const WRAPPERS = new Set(['sudo', 'env', 'time', 'command', 'exec', 'nohup'])

/**
 * Drop the wrapper programs in front of the one that matters.
 * @param {string[]} tokens - one fragment's tokens.
 * @returns {number} the index of the first token beyond the wrappers.
 */
export function skipWrappers(tokens) {
  let index = 0
  while (index < tokens.length && WRAPPERS.has(tokens[index].toLowerCase())) index += 1
  return index
}
