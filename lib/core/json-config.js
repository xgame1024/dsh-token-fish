import fs from 'node:fs'
import path from 'node:path'
import { safeReadJsonSync } from './fs-utils.js'
import {
  canonicalizePath,
  expandHome,
  isPathInside,
  normalizeForCompare,
  toPosixPath,
} from './paths.js'

function resolveConfigRefPath(rawPath, { baseDir, repoRoot }) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null
  const expanded = expandHome(rawPath.trim())
  if (path.isAbsolute(expanded)) {
    return canonicalizePath(expanded)
  }

  const fromBase = path.resolve(baseDir, expanded)
  if (fs.existsSync(fromBase)) {
    return canonicalizePath(fromBase)
  }

  if (repoRoot) {
    const fromRepo = path.resolve(repoRoot, expanded)
    if (fs.existsSync(fromRepo)) {
      return canonicalizePath(fromRepo)
    }
  }

  return canonicalizePath(fromBase)
}

/**
 * Literal suffix/name matcher per AGY json_configs.md:
 * - Without '/': matches exact directory name.
 * - With '/': raw suffix match against normalized POSIX path (leading '/' anchors on segment boundary).
 */
export function matchesLiteralFilter(itemName, itemDir, pattern) {
  if (typeof pattern !== 'string' || !pattern) return false
  if (!pattern.includes('/')) {
    return itemName === pattern
  }
  const posixDir = toPosixPath(itemDir)
  if (pattern.startsWith('/')) {
    return posixDir.endsWith(pattern) || posixDir === pattern.slice(1)
  }
  return posixDir.endsWith(pattern)
}

function listImmediateSubdirs(dirPath) {
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true })
    const dirs = []
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue
      const full = path.join(dirPath, ent.name)
      try {
        if (ent.isDirectory() || (ent.isSymbolicLink() && fs.statSync(full).isDirectory())) {
          dirs.push({ name: ent.name, dir: canonicalizePath(full) })
        }
      } catch {
        // Broken symlink or unreadable
      }
    }
    dirs.sort((a, b) => a.name.localeCompare(b.name))
    return dirs
  } catch {
    return []
  }
}

function resolveEntrySubpathItems(entryDir, includeOnly) {
  const results = []
  const seen = new Set()

  for (const rawSpec of includeOnly) {
    if (typeof rawSpec !== 'string' || !rawSpec.trim()) continue
    const spec = rawSpec.trim()
    // Per AGY json_configs.md: absolute paths and '..' segments are ignored
    if (
      path.isAbsolute(spec) ||
      spec.startsWith('/') ||
      spec.startsWith('\\') ||
      /^[A-Za-z]:/.test(spec) ||
      spec.split('/').includes('..') ||
      spec.split('\\').includes('..')
    ) {
      continue
    }
    const candidate = path.resolve(entryDir, spec)
    try {
      if (fs.statSync(candidate).isDirectory()) {
        const canonical = canonicalizePath(candidate)
        if (!isPathInside(canonical, entryDir)) continue
        const key = normalizeForCompare(canonical)
        if (!seen.has(key)) {
          seen.add(key)
          results.push({ name: path.basename(canonical), dir: canonical })
        }
      }
    } catch {
      // Not present
    }
  }

  return results
}

function applyExclude(items, excludeList) {
  if (!Array.isArray(excludeList) || excludeList.length === 0) return items
  return items.filter(
    item => !excludeList.some(pat => matchesLiteralFilter(item.name, item.dir, pat)),
  )
}

function applyInheritIncludeOnly(items, includeOnly) {
  if (!Array.isArray(includeOnly) || includeOnly.length === 0) return items
  return items.filter(
    item => includeOnly.some(pat => matchesLiteralFilter(item.name, item.dir, pat)),
  )
}

/**
 * Resolve an AGY declarative JSON config (skills.json or plugins.json),
 * supporting `inherits` (with cycle guard) and `entries` (1-level scan),
 * plus `include_only` and `exclude` literal filtering.
 */
export function resolveDeclarativeConfig(
  configFilePath,
  { baseDir, repoRoot, logger = null, visited = new Set() } = {},
) {
  const canonicalConfig = canonicalizePath(configFilePath)
  const visitKey = normalizeForCompare(canonicalConfig)
  if (visited.has(visitKey)) {
    logger?.warn?.(`Detected cycle in declarative config: ${canonicalConfig}`)
    return []
  }
  const branchStack = new Set(visited)
  branchStack.add(visitKey)

  const parsed = safeReadJsonSync(canonicalConfig)
  if (!parsed.exists) return []
  if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object') {
    logger?.warn?.(`Failed to parse declarative config ${canonicalConfig}: ${parsed.error?.message || 'invalid object'}`)
    return []
  }

  const effectiveBaseDir = baseDir || path.dirname(canonicalConfig)
  const items = []
  const seenDirs = new Set()

  const pushUnique = item => {
    const key = normalizeForCompare(item.dir)
    if (seenDirs.has(key)) return
    seenDirs.add(key)
    items.push(item)
  }

  // 1. Process inherits in declared order
  if (Array.isArray(parsed.data.inherits)) {
    for (const inheritEntry of parsed.data.inherits) {
      if (!inheritEntry || typeof inheritEntry.path !== 'string') continue
      const targetConfig = resolveConfigRefPath(inheritEntry.path, {
        baseDir: effectiveBaseDir,
        repoRoot,
      })
      if (!targetConfig) continue

      let inheritedItems = resolveDeclarativeConfig(targetConfig, {
        baseDir: path.dirname(targetConfig),
        repoRoot,
        logger,
        visited: branchStack,
      })

      inheritedItems = applyInheritIncludeOnly(inheritedItems, inheritEntry.include_only)
      inheritedItems = applyExclude(inheritedItems, inheritEntry.exclude)

      for (const item of inheritedItems) {
        pushUnique({ ...item, isInherited: true })
      }
    }
  }

  // 2. Process local entries in declared order
  if (Array.isArray(parsed.data.entries)) {
    for (const entry of parsed.data.entries) {
      if (!entry || typeof entry.path !== 'string') continue
      const entryDir = resolveConfigRefPath(entry.path, {
        baseDir: effectiveBaseDir,
        repoRoot,
      })
      if (!entryDir) continue

      let discovered
      if (Array.isArray(entry.include_only) && entry.include_only.length > 0) {
        discovered = resolveEntrySubpathItems(entryDir, entry.include_only)
      } else {
        discovered = listImmediateSubdirs(entryDir)
      }

      discovered = applyExclude(discovered, entry.exclude)
      for (const item of discovered) {
        pushUnique({
          name: item.name,
          dir: item.dir,
          sourceConfigPath: canonicalConfig,
          isInherited: false,
        })
      }
    }
  }

  return items
}
