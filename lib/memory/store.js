import fs from 'node:fs'
import path from 'node:path'
import {
  atomicWriteFileSync,
  parseFrontmatter,
  safeReadTextSync,
  serializeFrontmatter,
} from '../core/fs-utils.js'
import { canonicalizePath, isPathInside, normalizeForCompare, sanitizeSlug } from '../core/paths.js'
import { detectSecrets } from '../core/secrets.js'
import { getScopeMemoryDir, searchMemories } from './search.js'

const VALID_KINDS = new Set(['profile', 'fact', 'reference'])
const VALID_SCOPES = new Set(['user', 'global', 'project'])
const VALID_SOURCES = new Set(['user-stated', 'verified', 'doc', 'inferred'])

export function saveMemory({
  dataRoot,
  repoId,
  title,
  content,
  kind = 'fact',
  scope = 'project',
  source = 'inferred',
  tags = [],
  id,
  extraSecretPatterns = [],
}) {
  if (!title || typeof title !== 'string' || !title.trim()) {
    return { ok: false, error: 'Memory title is required.' }
  }
  if (!content || typeof content !== 'string' || !content.trim()) {
    return { ok: false, error: 'Memory content is required.' }
  }
  if (!VALID_KINDS.has(kind)) {
    return { ok: false, error: `Invalid kind "${kind}". Expected one of: profile, fact, reference.` }
  }
  if (!VALID_SCOPES.has(scope)) {
    return { ok: false, error: `Invalid scope "${scope}". Expected one of: user, global, project.` }
  }
  const normalizedSource = VALID_SOURCES.has(source) ? source : 'inferred'

  // Secret redline guard (check title, content, and tags)
  const secretPayload = [title, content, ...(Array.isArray(tags) ? tags : [])].join('\n')
  const secretCheck = detectSecrets(secretPayload, extraSecretPatterns)
  if (secretCheck.hasSecret) {
    return {
      ok: false,
      blockedBySecret: true,
      error: `Refused to save memory: content matched secret pattern(s): ${secretCheck.matches.join(', ')}.`,
    }
  }

  const targetDir = getScopeMemoryDir(dataRoot, scope, repoId)
  if (!targetDir) {
    return { ok: false, error: `Unable to resolve memory directory for scope "${scope}".` }
  }

  const memoryRoot = canonicalizePath(path.join(dataRoot, 'memory'))
  const canonicalTargetDir = canonicalizePath(targetDir)
  if (!isPathInside(canonicalTargetDir, memoryRoot)) {
    return { ok: false, error: `Refused to write memory outside <dataRoot>/memory/: ${targetDir}` }
  }

  const slug = sanitizeSlug(id || title, kind)
  const rawFilePath = path.join(canonicalTargetDir, `${slug}.md`)
  try {
    if (fs.lstatSync(rawFilePath).isSymbolicLink()) {
      return { ok: false, error: `Refused to write memory through symbolic link: ${rawFilePath}` }
    }
  } catch {
    // File does not exist yet
  }
  const filePath = canonicalizePath(rawFilePath)
  if (!isPathInside(filePath, canonicalTargetDir)) {
    return { ok: false, error: `Refused to write memory outside target scope directory: ${rawFilePath}` }
  }

  // Find similar existing memories (excluding exact same file being updated)
  const targetNorm = normalizeForCompare(filePath)
  const cleanTags = Array.isArray(tags)
    ? Array.from(new Set(tags.map(t => String(t).trim()).filter(Boolean)))
    : []

  const similarQuery = [title.trim(), ...cleanTags].join(' ')
  const rawSimilar = searchMemories({
    dataRoot,
    repoId,
    query: similarQuery,
    scope: 'all',
    limit: 6,
  })
  const similar = []
  const seenSimilarPaths = new Set([targetNorm])
  for (const hit of rawSimilar) {
    const key = normalizeForCompare(hit.path)
    if (seenSimilarPaths.has(key)) continue
    seenSimilarPaths.add(key)
    similar.push({
      path: hit.path,
      id: hit.id,
      scope: hit.scope,
      title: hit.title,
      score: hit.score,
    })
    if (similar.length >= 3) break
  }

  const now = new Date().toISOString()
  let createdAt = now
  const existed = fs.existsSync(filePath)
  if (existed) {
    const prevRaw = safeReadTextSync(filePath)
    if (prevRaw) {
      const prevFm = parseFrontmatter(prevRaw).data
      if (typeof prevFm.createdAt === 'string' && prevFm.createdAt) {
        createdAt = prevFm.createdAt
      }
    }
  }

  const frontmatter = {
    id: slug,
    title: title.trim(),
    kind,
    source: normalizedSource,
    tags: cleanTags,
    createdAt,
    updatedAt: now,
  }

  const body = content.trim().startsWith('# ')
    ? content.trim()
    : `# ${title.trim()}\n\n${content.trim()}`

  const serialized = serializeFrontmatter(frontmatter, body)
  atomicWriteFileSync(filePath, serialized, 'utf8')

  return {
    ok: true,
    path: filePath,
    id: slug,
    scope,
    kind,
    source: normalizedSource,
    updated: existed,
    similar,
  }
}
