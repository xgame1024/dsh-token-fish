import fs from 'node:fs'
import path from 'node:path'
import { parseFrontmatter, safeReadTextSync } from '../core/fs-utils.js'
import { canonicalizePath, isPathInside, sanitizeSlug } from '../core/paths.js'

const STOPWORDS = new Set([
  // English
  'a', 'an', 'the', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for', 'of',
  'with', 'by', 'from', 'as', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'it', 'its', 'this', 'that', 'these', 'those', 'we', 'you', 'they', 'he', 'she',
  'not', 'no', 'do', 'does', 'did', 'can', 'could', 'will', 'would', 'should',
  // Chinese common stopwords
  '的', '了', '是', '在', '和', '有', '就', '都', '而', '及', '与', '或',
  '一个', '我们', '你们', '他们', '这个', '那个', '可以', '进行', '使用', '需要',
])

const CJK_SEQ_RE = /[\u4e00-\u9fff]+/g
const ASCII_TOKEN_RE = /[a-z0-9_+-]{2,}/g

/**
 * Tokenize text into ASCII terms + CJK Bigrams (with unigram fallback for 1-char CJK runs),
 * filtering stopwords.
 */
export function tokenize(text) {
  const lower = String(text || '').toLowerCase()
  const tokens = []

  const asciiMatches = lower.match(ASCII_TOKEN_RE)
  if (asciiMatches) {
    for (const tok of asciiMatches) {
      if (!STOPWORDS.has(tok)) tokens.push(tok)
    }
  }

  const cjkMatches = lower.match(CJK_SEQ_RE)
  if (cjkMatches) {
    for (const run of cjkMatches) {
      if (run.length === 1) {
        if (!STOPWORDS.has(run)) tokens.push(run)
      } else {
        for (let i = 0; i < run.length - 1; i++) {
          const bigram = run.slice(i, i + 2)
          if (!STOPWORDS.has(bigram)) tokens.push(bigram)
        }
      }
    }
  }

  return tokens
}

export function splitMarkdownSections(body) {
  const lines = String(body || '').split(/\r?\n/)
  const sections = []
  let currentHeading = '(overview)'
  let currentLines = []
  let skippedLeadingH1 = false
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/)
    if (fenceMatch) {
      const marker = fenceMatch[1]
      if (!inFence) {
        inFence = true
        fenceChar = marker[0]
        fenceLen = marker.length
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false
      }
      skippedLeadingH1 = true
      currentLines.push(line)
      continue
    }

    if (!inFence && !skippedLeadingH1 && sections.length === 0 && currentLines.length === 0) {
      if (!line.trim()) continue
      if (/^#\s+/.test(line)) {
        skippedLeadingH1 = true
        continue
      }
      skippedLeadingH1 = true
    }

    const m = !inFence ? line.match(/^##\s+(.+?)\s*$/) : null
    if (m) {
      if (currentLines.join('\n').trim()) {
        sections.push({ heading: currentHeading, content: currentLines.join('\n').trim() })
      }
      currentHeading = m[1].trim()
      currentLines = []
    } else {
      currentLines.push(line)
    }
  }

  if (currentLines.join('\n').trim() || sections.length === 0) {
    sections.push({ heading: currentHeading, content: currentLines.join('\n').trim() })
  }

  return sections
}

export function extractMarkdownSection(markdown, sectionTitle) {
  const { body } = parseFrontmatter(markdown)
  const target = String(sectionTitle || '').trim().toLowerCase()
  if (!target) return null
  const sections = splitMarkdownSections(body)
  const exact = sections.find(s => s.heading.toLowerCase() === target)
  if (exact) return exact
  const partial = sections.find(s => s.heading.toLowerCase().includes(target))
  return partial || null
}

export function getScopeMemoryDir(dataRoot, scope, repoId) {
  if (scope === 'user') return path.join(dataRoot, 'memory', 'user')
  if (scope === 'global') return path.join(dataRoot, 'memory', 'global')
  if (scope === 'project') {
    if (!repoId) return null
    return path.join(dataRoot, 'memory', 'projects', repoId)
  }
  return null
}

export function listMemoryFiles({ dataRoot, repoId, scope = 'all' }) {
  const scopes = scope === 'all' ? ['project', 'global', 'user'] : [scope]
  const memoryRoot = canonicalizePath(path.join(dataRoot, 'memory'))
  const results = []

  for (const sc of scopes) {
    const dir = getScopeMemoryDir(dataRoot, sc, repoId)
    if (!dir || !fs.existsSync(dir)) continue
    const canonicalDir = canonicalizePath(dir)
    if (!isPathInside(canonicalDir, memoryRoot)) continue
    let entries
    try {
      entries = fs.readdirSync(canonicalDir, { withFileTypes: true })
    } catch {
      continue
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.toLowerCase().endsWith('.md')) continue
      const fullPath = canonicalizePath(path.join(canonicalDir, ent.name))
      if (!isPathInside(fullPath, canonicalDir)) continue
      results.push({
        scope: sc,
        id: ent.name.replace(/\.md$/i, ''),
        filePath: fullPath,
      })
    }
  }

  return results
}

export function listProjectMemorySummaries({ dataRoot, repoId, limit = 5 }) {
  if (!dataRoot || !repoId || limit <= 0) return []
  const files = listMemoryFiles({ dataRoot, repoId, scope: 'project' })
  if (files.length === 0) return []

  const items = []
  for (const file of files) {
    const raw = safeReadTextSync(file.filePath)
    if (raw === null) continue
    const parsed = parseFrontmatter(raw)
    const fm = parsed.data || {}
    const title = typeof fm.title === 'string' && fm.title.trim() ? fm.title.trim() : file.id
    const kind = typeof fm.kind === 'string' && fm.kind.trim() ? fm.kind.trim() : 'fact'
    let sortTime = 0
    if (typeof fm.updatedAt === 'string' && fm.updatedAt) {
      const ts = Date.parse(fm.updatedAt)
      if (Number.isFinite(ts)) sortTime = ts
    }
    if (!sortTime) {
      try {
        sortTime = fs.statSync(file.filePath).mtimeMs
      } catch {
        sortTime = 0
      }
    }
    items.push({
      id: typeof fm.id === 'string' && fm.id.trim() ? fm.id.trim() : file.id,
      title: title.slice(0, 80),
      kind,
      sortTime,
    })
  }

  items.sort((a, b) => b.sortTime - a.sortTime || a.id.localeCompare(b.id))
  return items.slice(0, limit).map(({ id, title, kind }) => ({ id, title, kind }))
}

function countOccurrences(tokens, querySet) {
  let hits = 0
  for (const t of tokens) {
    if (querySet.has(t)) hits++
  }
  return hits
}

function findFirstMatchingExcerpt(content, queryLower, queryTokens) {
  const lines = String(content || '').split(/\r?\n/)
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const lower = trimmed.toLowerCase()
    if (queryLower && lower.includes(queryLower)) {
      return trimmed.slice(0, 160)
    }
    for (const tok of queryTokens) {
      if (lower.includes(tok)) {
        return trimmed.slice(0, 160)
      }
    }
  }
  const firstNonEmpty = lines.find(l => l.trim())
  return firstNonEmpty ? firstNonEmpty.trim().slice(0, 160) : ''
}

export function searchMemories({
  dataRoot,
  repoId,
  query,
  scope = 'all',
  kind,
  limit = 5,
}) {
  const rawQuery = String(query || '').trim()
  if (!rawQuery) return []

  const queryLower = rawQuery.toLowerCase()
  const queryTokens = Array.from(new Set(tokenize(rawQuery)))
  const querySet = new Set(queryTokens)
  const files = listMemoryFiles({ dataRoot, repoId, scope })
  const matches = []

  for (const file of files) {
    const raw = safeReadTextSync(file.filePath)
    if (raw === null) continue

    const parsed = parseFrontmatter(raw)
    const fm = parsed.data || {}
    const docKind = typeof fm.kind === 'string' ? fm.kind : 'fact'
    if (kind && docKind !== kind) continue

    const title = typeof fm.title === 'string' && fm.title.trim() ? fm.title.trim() : file.id
    const tags = Array.isArray(fm.tags) ? fm.tags.map(String) : []
    const tagsText = tags.join(' ')
    const titleLower = title.toLowerCase()
    const tagsLower = tagsText.toLowerCase()

    const titleTokens = tokenize(title)
    const tagTokens = tokenize(tagsText)

    const titleTokenHits = countOccurrences(titleTokens, querySet)
    const tagTokenHits = countOccurrences(tagTokens, querySet)

    let docHeaderScore = titleTokenHits * 5 + tagTokenHits * 3
    if (titleLower.includes(queryLower)) docHeaderScore += 20
    if (tagsLower.includes(queryLower)) docHeaderScore += 10

    const sections = splitMarkdownSections(parsed.body)
    const sectionHits = []
    let fallbackHit = null

    for (const sec of sections) {
      const headingLower = sec.heading.toLowerCase()
      const bodyLower = sec.content.toLowerCase()

      const headingHits = countOccurrences(tokenize(sec.heading), querySet)
      const bodyHits = countOccurrences(tokenize(sec.content), querySet)

      let localScore = headingHits * 3
      if (bodyHits > 0) {
        localScore += 1 + Math.log(bodyHits)
      }
      if (headingLower.includes(queryLower)) localScore += 12
      if (bodyLower.includes(queryLower)) localScore += 6

      const totalScore = docHeaderScore + localScore
      if (totalScore <= 0) continue

      const entry = {
        score: Number(totalScore.toFixed(3)),
        path: file.filePath,
        id: fm.id || file.id,
        scope: file.scope,
        kind: docKind,
        source: fm.source || 'inferred',
        title,
        section: sec.heading,
        tags,
        excerpt: findFirstMatchingExcerpt(sec.content, queryLower, queryTokens),
      }

      if (localScore > 0) {
        sectionHits.push(entry)
      } else if (!fallbackHit) {
        fallbackHit = entry
      }
    }

    // Keep at most the single best-matching section per document so one multi-section
    // document with a matching title cannot crowd out other relevant documents from top-N.
    if (sectionHits.length > 0) {
      sectionHits.sort((a, b) => b.score - a.score)
      matches.push(sectionHits[0])
    } else if (fallbackHit) {
      matches.push(fallbackHit)
    }
  }

  matches.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))

  const cap = Math.min(Math.max(1, Number(limit) || 5), 20)
  return matches.slice(0, cap)
}

export function getMemory({ dataRoot, repoId, filePath, id, scope, section }) {
  const memoryRoot = canonicalizePath(path.join(dataRoot, 'memory'))
  let targetPath = null
  if (filePath) {
    const candidate = canonicalizePath(filePath)
    if (!isPathInside(candidate, memoryRoot)) {
      return { ok: false, error: `Refused to read memory outside <dataRoot>/memory/: ${filePath}` }
    }
    targetPath = candidate
  } else if (id) {
    const rawId = String(id).trim().replace(/\.md$/i, '')
    if (!rawId || rawId.includes('/') || rawId.includes('\\') || rawId === '.' || rawId === '..' || rawId.includes('..')) {
      return { ok: false, error: `Invalid memory id "${id}".` }
    }
    const cleanId = sanitizeSlug(rawId, 'note')
    const scopesToCheck = scope ? [scope] : ['project', 'global', 'user']
    for (const sc of scopesToCheck) {
      const dir = getScopeMemoryDir(dataRoot, sc, repoId)
      if (!dir) continue
      const canonicalDir = canonicalizePath(dir)
      if (!isPathInside(canonicalDir, memoryRoot)) continue
      const candidates = [
        path.join(canonicalDir, `${rawId}.md`),
        path.join(canonicalDir, `${cleanId}.md`),
      ]
      for (const cand of candidates) {
        const canonical = canonicalizePath(cand)
        if (!isPathInside(canonical, canonicalDir)) continue
        if (fs.existsSync(canonical)) {
          targetPath = canonical
          break
        }
      }
      if (targetPath) break
    }
  }

  if (!targetPath || !fs.existsSync(targetPath)) {
    return { ok: false, error: `Memory document not found (${filePath || id || 'unspecified'}).` }
  }

  const raw = safeReadTextSync(targetPath)
  if (raw === null) {
    return { ok: false, error: `Failed to read memory document at ${targetPath}.` }
  }

  const parsed = parseFrontmatter(raw)
  if (section) {
    const sec = extractMarkdownSection(raw, section)
    if (!sec) {
      return {
        ok: false,
        path: targetPath,
        error: `Section "${section}" not found in ${targetPath}.`,
      }
    }
    return {
      ok: true,
      path: targetPath,
      metadata: parsed.data,
      section: sec.heading,
      content: `## ${sec.heading}\n\n${sec.content}`,
    }
  }

  return {
    ok: true,
    path: targetPath,
    metadata: parsed.data,
    content: raw,
  }
}
