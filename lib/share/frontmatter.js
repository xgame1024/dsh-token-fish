/**
 * The YAML subset a rule file's frontmatter is written in.
 *
 * A rule file opens with `---`, holds `key: value` pairs and `- item` block
 * lists, closes with `---`, and keeps free Markdown after it. The subset stops
 * there on purpose: anything it cannot read is a parse failure rather than a
 * guess, because a rule's name and whenToUse reach the model verbatim.
 *
 * The parser keeps every key it finds. The rule model takes the keys it knows
 * and carries the rest through the next write, so a field added by hand
 * survives an edit made through the tools.
 *
 * @module dsh-token-fish/share/frontmatter
 */

/** Line that opens and closes the frontmatter block. */
const DELIMITER = '---'

/** Closing markers accepted at the end of the block. */
const CLOSING = new Set([DELIMITER, '...'])

/** `key: value` — the key is a bare word, the value may be empty. */
const KEY = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/u

/** `- item` under a key, indented at least one space. */
const ITEM = /^\s+-(?:\s+(.*))?$/u

/** Escape sequences a double-quoted scalar may carry. */
const ESCAPE = /\\u([0-9a-fA-F]{4})|\\["\\/bfnrt]/gu

/**
 * Read one rule file into its frontmatter fields and body.
 * @param {string} text - the file text.
 * @returns {{fields: Map<string, string | string[]>, body: string}} fields in file order, and the trimmed body.
 * @throws when the block never closes, or a line falls outside the subset.
 */
export function parse(text) {
  const source = String(text).replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n')
  const lines = source.split('\n')
  if (lines[0].trim() !== DELIMITER) return { fields: new Map(), body: source.trim() }
  let close = -1
  for (let index = 1; index < lines.length; index += 1) {
    if (CLOSING.has(lines[index].trim())) {
      close = index
      break
    }
  }
  if (close < 0) throw new Error('the frontmatter opens with "---" and never closes')
  return { fields: scanFields(lines.slice(1, close)), body: lines.slice(close + 1).join('\n').trim() }
}

/**
 * Read the lines between the delimiters into one entry per key.
 * @param {string[]} lines - frontmatter lines, without the delimiters.
 * @returns {Map<string, string | string[]>} fields in file order; an empty value is an empty string.
 */
function scanFields(lines) {
  const fields = new Map()
  let key
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]
    const line = raw.trim()
    if (line.length === 0 || line.startsWith('#')) continue
    const item = ITEM.exec(raw)
    if (item !== null) {
      if (key === undefined) throw new Error('frontmatter line ' + (index + 2) + ' is a list item without a key above it')
      const held = fields.get(key)
      if (Array.isArray(held)) held.push(unquote((item[1] ?? '').trim()))
      else if (typeof held === 'string' && held.length > 0) throw new Error('frontmatter key "' + key + '" holds a value and cannot also hold list items')
      else fields.set(key, [unquote((item[1] ?? '').trim())])
      continue
    }
    if (raw !== raw.trimStart()) throw new Error('frontmatter line ' + (index + 2) + ' is indented without being a list item')
    const pair = KEY.exec(line)
    if (pair === null) throw new Error('frontmatter line ' + (index + 2) + ' is not a "key: value" pair')
    key = pair[1]
    fields.set(key, readValue(pair[2]))
  }
  return fields
}

/**
 * Read the right-hand side of one `key: value` line.
 *
 * A bracketed value is an inline list — `tags: [a, b]` — which is the only form
 * a list may take on one line. Everything else is a scalar.
 * @param {string} raw - the text after the colon.
 * @returns {string | string[]} the list, or the scalar.
 */
function readValue(raw) {
  const text = raw.trim()
  if (text.length < 2 || !text.startsWith('[') || !text.endsWith(']')) return unquote(text)
  const inner = text.slice(1, -1).trim()
  if (inner.length === 0) return []
  return splitList(inner).map(item => unquote(item)).filter(item => item.length > 0)
}

/**
 * Split an inline list on the commas that are not inside quotes, so an item may
 * contain one: `['a, b', c]` is two items, not three.
 * @param {string} text - the list body, without brackets.
 * @returns {string[]} the trimmed items.
 */
function splitList(text) {
  const items = []
  let current = ''
  let quote = ''
  for (const character of text) {
    if (quote.length > 0) {
      if (character === quote) quote = ''
      current += character
      continue
    }
    if (character === '"' || character === "'") {
      quote = character
      current += character
      continue
    }
    if (character === ',') {
      items.push(current.trim())
      current = ''
      continue
    }
    current += character
  }
  items.push(current.trim())
  return items.filter(item => item.length > 0)
}

/**
 * Resolve a scalar written plainly, in single quotes, or in double quotes.
 * @param {string} raw - the scalar as written.
 * @returns {string} the value it denotes.
 */
function unquote(raw) {
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    return raw.slice(1, -1).replace(ESCAPE, (whole, hex) => {
      if (hex !== undefined) return String.fromCharCode(Number.parseInt(hex, 16))
      switch (whole[1]) {
        case 'b': return '\b'
        case 'f': return '\f'
        case 'n': return '\n'
        case 'r': return '\r'
        case 't': return '\t'
        default: return whole[1]
      }
    })
  }
  if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1).replace(/''/gu, "'")
  return raw
}

/**
 * Write fields and a body back into one rule file.
 * @param {Iterable<[string, string | string[]]>} fields - fields in the order they must appear.
 * @param {string} [body] - free Markdown body.
 * @returns {string} the file text, ending with one newline.
 */
export function serialize(fields, body) {
  const lines = [DELIMITER]
  for (const [key, value] of fields) {
    if (Array.isArray(value)) {
      if (value.length === 0) continue
      lines.push(key + ':')
      for (const item of value) lines.push('  - ' + scalar(item))
    } else {
      lines.push(key + ': ' + scalar(value))
    }
  }
  lines.push(DELIMITER)
  const text = typeof body === 'string' ? body.trim() : ''
  return text.length === 0 ? lines.join('\n') + '\n' : lines.join('\n') + '\n\n' + text + '\n'
}

/**
 * Write one scalar so that {@link parse} reads it back unchanged.
 * @param {unknown} value - the value to write.
 * @returns {string} its representation.
 */
function scalar(value) {
  const text = value === undefined || value === null ? '' : String(value)
  if (text.length === 0) return "''"
  if (/^[\s"']|[\s"']$/u.test(text)) return quote(text)
  if (/^[-?:,[\]{}#&*!|>'"%@`]/u.test(text)) return quote(text)
  if (/:\s|[\n\r\t]| #/u.test(text)) return quote(text)
  return text
}

/**
 * Quote a scalar with single quotes, so its text is read back literally.
 * @param {string} text - the value.
 * @returns {string} the quoted scalar.
 */
function quote(text) {
  return "'" + text.replace(/'/gu, "''") + "'"
}
