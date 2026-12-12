/**
 * The text of a declared source: a file the deployment maintains, or a line it
 * wrote in `patch.yml`.
 *
 * A source is how a prompt gets content the plugin knows nothing about — a team's
 * own conventions, a product's name, a house style. It is read on every assembly
 * and inserted verbatim: no variable is filled inside it and no region is expanded
 * in it, so a file that happens to contain braces stays exactly as written instead
 * of being read as template syntax twice.
 *
 * Reading is total. A file that is gone, unreadable or over its budget still
 * contributes something the model can read, because the prompt that hosts it is a
 * complete section: a throw here would cost the whole step, and the deployment
 * asked for this text, not for this text or nothing.
 *
 * @module dsh-token-fish/prompting/source
 */

import { readFileSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

/** File sources already read, reused while the file is unchanged (mtime and size). */
const cache = new Map()

/**
 * The absolute path of one file source.
 * @param {{root: string, source: object}} input - the data root and the source.
 * @returns {string} the path, absolute or resolved against the data root.
 */
export function sourcePath({ root, source }) {
  const path = String(source?.path ?? '')
  return isAbsolute(path) ? path : join(root, path)
}

/**
 * Cut a text to a byte budget, marking what was dropped.
 *
 * Bytes rather than characters: a budget is about what the request costs, and a
 * multi-byte character that straddles the limit is dropped whole rather than
 * turned into a replacement character.
 * @param {string} text - the text.
 * @param {number | undefined} budget - the budget in bytes, when the source declares one.
 * @returns {string} the text, cut and marked when it did not fit.
 */
export function truncateBytes(text, budget) {
  if (typeof budget !== 'number') return text
  const size = Buffer.byteLength(text, 'utf8')
  if (size <= budget) return text
  let low = 0
  let high = text.length
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (Buffer.byteLength(text.slice(0, middle), 'utf8') <= budget) low = middle
    else high = middle - 1
  }
  // A cut between the halves of a surrogate pair would leave a lone half, which
  // encodes as a replacement character; dropping it costs one character and keeps
  // the text well-formed.
  const last = text.charCodeAt(low - 1)
  const boundary = last >= 0xD800 && last <= 0xDBFF ? low - 1 : low
  const kept = text.slice(0, boundary).trimEnd()
  return kept + '\n…(truncated ' + (size - Buffer.byteLength(kept, 'utf8')) + ' bytes)'
}

/**
 * Read one source's text.
 * @param {{root: string, source: object, logger?: object}} input - the data root, the source and where a refusal is reported.
 * @returns {{text: string, present: boolean}} the text and whether its file was there.
 */
export function readSource({ root, source, logger }) {
  // A budget is about what the request costs, so it applies to both kinds: an
  // inline line the deployment wrote can outgrow it exactly like a file can.
  if (source.kind === 'inline') return { text: truncateBytes(String(source.text ?? ''), source.budget), present: true }
  const path = sourcePath({ root, source })
  let frame
  try {
    const stat = statSync(path)
    frame = stat.mtimeMs + ':' + stat.size
  } catch {
    cache.delete(path)
    if (source.missing !== 'empty') logger?.warn?.('token-fish: source "' + source.name + '": ' + path + ' is missing')
    return { text: '', present: false }
  }
  // The budget is part of the entry, not just the file: the cached text is already
  // cut to it, so a deployment that changes `budget` in patch.yml would otherwise
  // keep reading the previous cut until the file itself changed.
  const hit = cache.get(path)
  if (hit !== undefined && hit.frame === frame && hit.budget === source.budget) return { text: hit.text, present: true }
  try {
    const text = truncateBytes(readFileSync(path, 'utf8').trim(), source.budget)
    cache.set(path, { frame, budget: source.budget, text })
    return { text, present: true }
  } catch (error) {
    cache.delete(path)
    logger?.warn?.('token-fish: source "' + source.name + '": cannot read ' + path + ': ' + (error instanceof Error ? error.message : String(error)))
    return { text: '', present: false }
  }
}

/**
 * Read every declared source, in declaration order.
 * @param {{root: string, sources: object[], logger?: object}} input - the data root, the sources and the logger.
 * @returns {{name: string, text: string}[]} the regions the template may name.
 */
export function sourceTexts({ root, sources, logger }) {
  return (sources ?? []).map(source => ({ name: source.name, text: readSource({ root, source, logger }).text }))
}
