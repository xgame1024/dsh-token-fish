import path from 'node:path'
import { canonicalizePath, normalizeForCompare, toPosixPath } from '../core/paths.js'

function globFragmentToRegExpSource(fragment) {
  let regex = ''
  let i = 0

  while (i < fragment.length) {
    const ch = fragment[i]
    if (ch === '*') {
      if (fragment[i + 1] === '*') {
        if (fragment[i + 2] === '/') {
          regex += '(?:.*/)?'
          i += 3
        } else {
          regex += '.*'
          i += 2
        }
      } else {
        regex += '[^/]*'
        i++
      }
    } else if (ch === '?') {
      regex += '[^/]'
      i++
    } else if (ch === '{') {
      let depth = 1
      let end = -1
      for (let j = i + 1; j < fragment.length; j++) {
        if (fragment[j] === '{') depth++
        else if (fragment[j] === '}') {
          depth--
          if (depth === 0) {
            end = j
            break
          }
        }
      }
      if (end !== -1) {
        const inner = fragment.slice(i + 1, end)
        const parts = []
        let cur = ''
        let nested = 0
        for (let k = 0; k < inner.length; k++) {
          const c = inner[k]
          if (c === '{') nested++
          else if (c === '}') nested--
          if (c === ',' && nested === 0) {
            parts.push(cur)
            cur = ''
          } else {
            cur += c
          }
        }
        parts.push(cur)
        const alts = parts.map(part => globFragmentToRegExpSource(part))
        regex += `(?:${alts.join('|')})`
        i = end + 1
      } else {
        regex += '\\{'
        i++
      }
    } else if (ch === '[') {
      let end = -1
      let j = i + 1
      if (j < fragment.length && (fragment[j] === '!' || fragment[j] === '^')) j++
      if (j < fragment.length && fragment[j] === ']') j++
      while (j < fragment.length) {
        if (fragment[j] === ']') {
          end = j
          break
        }
        j++
      }
      if (end !== -1) {
        let inner = fragment.slice(i + 1, end)
        const negated = inner.startsWith('!') || inner.startsWith('^')
        if (negated) inner = inner.slice(1)
        const escapedInner = inner.replace(/\\/g, '\\\\')
        regex += negated ? `[^/${escapedInner}]` : `[${escapedInner}]`
        i = end + 1
      } else {
        regex += '\\['
        i++
      }
    } else if ('.+^$|()\\}]'.includes(ch)) {
      regex += `\\${ch}`
      i++
    } else {
      regex += ch
      i++
    }
  }

  return regex
}

/**
 * Convert a glob pattern (*, **, ?, {a,b}) to a RegExp matching POSIX paths.
 */
export function globToRegExp(pattern) {
  const norm = toPosixPath(String(pattern || '').trim())
  const regex = `^${globFragmentToRegExpSource(norm)}$`
  return new RegExp(regex, process.platform === 'win32' ? 'i' : '')
}

export function matchesGlob(filePath, pattern, cwd) {
  if (!filePath || !pattern) return false
  const normPattern = toPosixPath(String(pattern).trim())
  if (!normPattern) return false

  let re
  try {
    re = globToRegExp(normPattern)
  } catch {
    return false
  }
  const canonical = canonicalizePath(filePath)
  const posixAbs = toPosixPath(canonical)
  const baseName = path.basename(canonical)

  if (!normPattern.includes('/')) {
    return re.test(baseName)
  }

  if (re.test(posixAbs)) return true
  if (cwd) {
    const rel = toPosixPath(path.relative(canonicalizePath(cwd), canonical))
    if (rel !== '..' && !rel.startsWith('../') && !path.isAbsolute(rel) && re.test(rel)) return true
  }
  return false
}

/**
 * Find trigger:glob rules matching `filePath` that have not yet been activated in this session.
 * Marks newly matched rules in `activatedSet` to ensure once-per-session steering.
 */
export function matchUnactivatedGlobRules({ filePath, cwd, globRules = [], activatedSet }) {
  if (!filePath || !globRules.length) return []
  const matched = []

  for (const rule of globRules) {
    const key = normalizeForCompare(rule.filePath)
    if (activatedSet?.has(key)) continue
    const hit = (rule.globs || []).some(pat => matchesGlob(filePath, pat, cwd))
    if (hit) {
      activatedSet?.add(key)
      matched.push(rule)
    }
  }

  return matched
}
