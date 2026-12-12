/**
 * The text matching every Markdown module in this plugin shares: normalization,
 * tokenization, and the excerpt a search hit shows.
 *
 * Chinese writes prose in unbroken runs, so a query becomes ASCII words plus CJK
 * character bigrams: "知识管理" yields "知识", "识管", "管理". That matches
 * Chinese prose from the characters alone: a dictionary and an index stay optional.
 *
 * Weighing those tokens is the caller's business. Memory scores a flat
 * title/tags/body priority, knowledge scores a title/section/tags/body ladder;
 * both read their tokens here so a query means the same thing everywhere.
 *
 * @module dsh-token-fish/share/search
 */

/** Function words that matching skips. */
const STOPWORDS = new Set([
  'the', 'a', 'an', 'of', 'to', 'and', 'or', 'is', 'are', 'was', 'were', 'in', 'on', 'for', 'with', 'it', 'this', 'that',
  '的', '了', '是', '在', '和', '与', '或', '我', '你', '他', '她', '它',
])

/** Normalize text for matching: width, case and whitespace. */
export function normalizeText(text) {
  return String(text).normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()
}

/**
 * Tokenize one query: ASCII words plus CJK character bigrams.
 * @param {string} text - query text.
 * @returns {string[]} unique tokens.
 */
export function tokenize(text) {
  const normalized = normalizeText(text)
  const tokens = new Set()
  for (const match of normalized.matchAll(/[a-z0-9][a-z0-9._-]*/gu)) {
    const token = match[0]
    if (token.length >= 2 && !STOPWORDS.has(token)) tokens.add(token)
  }
  const runs = normalized.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu) ?? []
  for (const run of runs) {
    if (run.length === 1) {
      if (!STOPWORDS.has(run)) tokens.add(run)
      continue
    }
    for (let index = 0; index + 1 < run.length; index += 1) {
      const bigram = run.slice(index, index + 2)
      if (!STOPWORDS.has(bigram)) tokens.add(bigram)
    }
  }
  return [...tokens]
}

/**
 * Whether one line of text matches the query.
 * @param {string} text - already normalized text.
 * @param {string[]} tokens - query tokens.
 * @param {string} phrase - the whole normalized query; an empty query gives ''.
 * @returns {boolean} whether the line matches.
 */
function matches(text, tokens, phrase) {
  if (phrase.length > 0 && text.includes(phrase)) return true
  return tokens.some(token => text.includes(token))
}

/**
 * Find the first line of a body that matches the query, stripped of Markdown marks.
 *
 * A hit reads better as the sentence it matched than as a head-of-document
 * summary, so callers prefer this over {@link flattenParagraph}.
 * @param {string} text - the body to scan.
 * @param {string[]} tokens - query tokens.
 * The matching line is returned whole: an excerpt is evidence, and a cut one hides
 * the part the reader was about to check.
 * @param {string} phrase - the whole normalized query; an empty query gives ''.
 * @returns {string | undefined} the excerpt, or undefined when every line differs.
 */
export function firstMatchingLine(text, tokens, phrase) {
  for (const raw of String(text).split('\n')) {
    const line = raw.trim()
    if (line === '') continue
    if (!matches(normalizeText(line), tokens, phrase)) continue
    const stripped = line.replace(/^#+\s*/u, '').replace(/^([-*+>]|\d+[.)])\s+/u, '').trim()
    if (stripped.length > 0) return stripped.replace(/\s+/gu, ' ')
  }
  return undefined
}

/**
 * Flatten the first paragraph of a body into one line.
 *
 * Headings and blank lines end it; list marks are stripped, because the excerpt
 * is prose the model reads rather than Markdown it renders.
 * @param {string} text - the body to flatten.
 * @param {string} fallback - what to return when the first paragraph is absent.
 * @returns {string} the flattened paragraph.
 */
export function flattenParagraph(text, fallback) {
  const lines = String(text).split('\n')
  let paragraph = ''
  for (const raw of lines) {
    const line = raw.trim()
    if (line === '') {
      if (paragraph.length > 0) break
      continue
    }
    if (line.startsWith('#')) {
      if (paragraph.length > 0) break
      continue
    }
    const bullet = line.replace(/^([-*+>]|\d+[.)])\s+/u, '').trim()
    if (bullet.length === 0) continue
    paragraph += (paragraph.length === 0 ? '' : ' ') + bullet
  }
  const summary = paragraph.length === 0 ? String(fallback ?? '') : paragraph
  return summary.replace(/\s+/gu, ' ').trim()
}
