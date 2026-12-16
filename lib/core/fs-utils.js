import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const RETRYABLE_RENAME_ERRORS = new Set(['EPERM', 'EBUSY', 'EACCES'])

export function ensureDirSync(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true })
}

export function atomicWriteFileSync(filePath, content, encoding = 'utf8') {
  const dir = path.dirname(filePath)
  ensureDirSync(dir)
  const tmpName = `.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
  const tmpPath = path.join(dir, tmpName)

  try {
    fs.writeFileSync(tmpPath, content, encoding)
    let lastErr
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        fs.renameSync(tmpPath, filePath)
        return
      } catch (err) {
        lastErr = err
        if (!RETRYABLE_RENAME_ERRORS.has(err?.code) || attempt === 3) {
          throw err
        }
        // Brief synchronous spin-wait for transient Windows file lock release
        const end = Date.now() + 15 * (attempt + 1)
        while (Date.now() < end) { /* wait */ }
      }
    }
    throw lastErr
  } catch (err) {
    try { fs.unlinkSync(tmpPath) } catch { /* ignore */ }
    throw err
  }
}

export function atomicWriteJsonSync(filePath, data) {
  atomicWriteFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
}

const NON_FATAL_READ_ERRORS = new Set([
  'ENOENT',
  'EISDIR',
  'EACCES',
  'EPERM',
  'EBUSY',
  'ENOTDIR',
  'ELOOP',
])

export function safeReadTextSync(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8')
  } catch (err) {
    if (NON_FATAL_READ_ERRORS.has(err?.code)) return null
    throw err
  }
}

export function safeReadJsonSync(filePath) {
  let raw
  try {
    raw = fs.readFileSync(filePath, 'utf8')
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { ok: true, exists: false, data: null }
    }
    return { ok: false, exists: true, error: err }
  }

  try {
    const cleaned = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
    const data = JSON.parse(cleaned)
    return { ok: true, exists: true, data }
  } catch (err) {
    return { ok: false, exists: true, error: err }
  }
}

export function statSignatureSync(filePath) {
  try {
    const st = fs.statSync(filePath, { bigint: true })
    return `${st.mtimeNs}:${st.size}:${st.ctimeNs}`
  } catch {
    return null
  }
}

/**
 * Recursively strip `undefined` properties and convert non-finite numbers / `-0`
 * so tool outputs always satisfy DSH 0.3 `snapshotJsonValue` lossless-JSON validation.
 */
export function toLosslessJson(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null
    return Object.is(value, -0) ? 0 : value
  }
  if (Array.isArray(value)) {
    return value.map(item => (item === undefined ? null : toLosslessJson(item)))
  }
  if (typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue
      out[k] = toLosslessJson(v)
    }
    return out
  }
  return String(value)
}

export function fnv1a32(str) {
  let hash = 0x811c9dc5
  const text = String(str ?? '')
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

function stripInlineYamlComment(raw) {
  const str = String(raw ?? '')
  let quote = null
  for (let i = 0; i < str.length; i++) {
    const ch = str[i]
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < str.length) {
        i++
        continue
      }
      if (quote === "'" && ch === "'" && str[i + 1] === "'") {
        i++
        continue
      }
      if (ch === quote) quote = null
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '#' && (i === 0 || /\s/.test(str[i - 1]))) {
      return str.slice(0, i).trim()
    }
  }
  return str.trim()
}

function unescapeDoubleQuoted(inner) {
  return inner.replace(/\\([\\nrt"])/g, (_, ch) => {
    if (ch === 'n') return '\n'
    if (ch === 'r') return '\r'
    if (ch === 't') return '\t'
    return ch
  })
}

function parseYamlScalar(raw) {
  const trimmed = stripInlineYamlComment(raw)
  if (trimmed === '' || trimmed === 'null' || trimmed === '~') return null
  if (trimmed === 'true') return true
  if (trimmed === 'false') return false
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed)
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    const inner = trimmed.slice(1, -1)
    return trimmed[0] === '"'
      ? unescapeDoubleQuoted(inner)
      : inner.replace(/''/g, "'")
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1).trim()
    if (!inner) return []
    const items = []
    let cur = ''
    let quote = null
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i]
      if (quote) {
        if (quote === '"' && ch === '\\' && i + 1 < inner.length) {
          cur += ch + inner[i + 1]
          i++
          continue
        }
        if (quote === "'" && ch === "'" && inner[i + 1] === "'") {
          cur += "''"
          i++
          continue
        }
        if (ch === quote) quote = null
        cur += ch
      } else if (ch === '"' || ch === "'") {
        quote = ch
        cur += ch
      } else if (ch === ',') {
        if (cur.trim()) items.push(parseYamlScalar(cur))
        cur = ''
      } else {
        cur += ch
      }
    }
    if (cur.trim()) items.push(parseYamlScalar(cur))
    return items
  }
  return trimmed
}

/**
 * Lightweight zero-dependency YAML frontmatter parser supporting scalars,
 * inline arrays, block arrays, and folded/literal multiline blocks (>, >-, |, |-).
 */
export function parseFrontmatter(markdown) {
  const text = String(markdown ?? '')
  const cleaned = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const match = cleaned.match(/^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/)
  if (!match) {
    return {
      hasFrontmatter: false,
      data: {},
      body: cleaned,
      rawFrontmatter: '',
    }
  }

  const rawFrontmatter = match[1] ?? ''
  const body = cleaned.slice(match[0].length)
  const data = {}
  const lines = rawFrontmatter ? rawFrontmatter.split(/\r?\n/) : []

  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim() || line.trimStart().startsWith('#')) {
      i++
      continue
    }

    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/)
    if (!kv) {
      i++
      continue
    }

    const key = kv[1]
    const rest = stripInlineYamlComment(kv[2])

    if (rest === '>' || rest === '>-' || rest === '|' || rest === '|-') {
      const folded = rest.startsWith('>')
      const blockLines = []
      i++
      let indent = null
      while (i < lines.length) {
        const l = lines[i]
        if (l.trim() === '') {
          blockLines.push('')
          i++
          continue
        }
        const leading = l.match(/^(\s+)/)
        if (!leading) break
        if (indent === null) indent = leading[1].length
        if (leading[1].length < indent) break
        blockLines.push(l.slice(indent))
        i++
      }
      while (blockLines.length && blockLines[blockLines.length - 1] === '') {
        blockLines.pop()
      }
      data[key] = folded
        ? blockLines.join(' ').replace(/\s+/g, ' ').trim()
        : blockLines.join('\n')
      continue
    }

    if (rest === '') {
      // Possible block list on following lines (both indented and zero-indented YAML lists)
      const listItems = []
      let j = i + 1
      while (j < lines.length) {
        const nextLine = lines[j]
        if (nextLine.trim() === '' || nextLine.trimStart().startsWith('#')) {
          j++
          continue
        }
        const itemMatch = nextLine.match(/^\s*-\s+(.*)$/)
        if (!itemMatch) break
        listItems.push(parseYamlScalar(itemMatch[1]))
        j++
      }
      if (listItems.length > 0) {
        data[key] = listItems
        i = j
      } else {
        data[key] = ''
        i++
      }
      continue
    }

    data[key] = parseYamlScalar(rest)
    i++
  }

  return { hasFrontmatter: true, data, body, rawFrontmatter }
}

function formatYamlValue(val) {
  if (val === null || val === undefined) return 'null'
  if (typeof val === 'boolean' || typeof val === 'number') return String(val)
  const str = String(val)
  if (
    str === '' ||
    /[:#\n\r\t[\]{},&*!?|>'"%@`]/.test(str) ||
    /^\s|\s$/.test(str) ||
    /^(true|false|null|~|-?\d+(\.\d+)?)$/i.test(str)
  ) {
    return JSON.stringify(str)
  }
  return str
}

export function serializeFrontmatter(data, body = '') {
  const lines = ['---']
  for (const [key, value] of Object.entries(data || {})) {
    if (value === undefined) continue
    if (Array.isArray(value)) {
      if (value.length === 0) {
        lines.push(`${key}: []`)
      } else {
        lines.push(`${key}: [${value.map(formatYamlValue).join(', ')}]`)
      }
    } else {
      lines.push(`${key}: ${formatYamlValue(value)}`)
    }
  }
  lines.push('---')
  const trimmedBody = String(body || '').replace(/^\r?\n+/, '')
  return `${lines.join('\n')}\n\n${trimmedBody}${trimmedBody.endsWith('\n') ? '' : '\n'}`
}

export function truncateUtf8ByLines(text, maxBytes, notice = '\n\n[Truncated to fit per-file byte limit]') {
  const str = String(text ?? '')
  const totalBytes = Buffer.byteLength(str, 'utf8')
  if (totalBytes <= maxBytes) {
    return { text: str, truncated: false, bytes: totalBytes }
  }

  const noticeBytes = Buffer.byteLength(notice, 'utf8')
  const budget = Math.max(0, maxBytes - noticeBytes)
  const lines = str.split('\n')
  const kept = []
  let used = 0

  for (const line of lines) {
    const piece = kept.length === 0 ? line : `\n${line}`
    const pieceBytes = Buffer.byteLength(piece, 'utf8')
    if (used + pieceBytes > budget) break
    kept.push(line)
    used += pieceBytes
  }

  const out = kept.join('\n') + notice
  return {
    text: out,
    truncated: true,
    bytes: Buffer.byteLength(out, 'utf8'),
  }
}
