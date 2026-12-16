import fs from 'node:fs'
import path from 'node:path'
import { safeReadJsonSync } from '../core/fs-utils.js'
import { resolveDeclarativeConfig } from '../core/json-config.js'
import {
  canonicalizePath,
  findWorkspaceDotDirs,
  isPathInside,
  normalizeForCompare,
  sanitizeSlug,
} from '../core/paths.js'

function scanBundleSubdirs(parentDir, allowedRoot = null) {
  try {
    const boundary = allowedRoot ? canonicalizePath(allowedRoot) : null
    const entries = fs.readdirSync(parentDir, { withFileTypes: true })
    const dirs = []
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue
      const full = path.join(parentDir, ent.name)
      try {
        if (ent.isDirectory() || (ent.isSymbolicLink() && fs.statSync(full).isDirectory())) {
          const canonical = canonicalizePath(full)
          if (boundary && !isPathInside(canonical, boundary)) continue
          dirs.push(canonical)
        }
      } catch {
        // Ignore broken links
      }
    }
    dirs.sort((a, b) => a.localeCompare(b))
    return dirs
  } catch {
    return []
  }
}

function loadBundleFromDir(bundleDir, source, config, logger, allowedRoot = null) {
  const canonicalBundleDir = canonicalizePath(bundleDir)
  if (allowedRoot && !isPathInside(canonicalBundleDir, allowedRoot)) {
    return null
  }
  const manifestPath = path.join(canonicalBundleDir, 'plugin.json')
  const canonicalManifest = canonicalizePath(manifestPath)
  if (!isPathInside(canonicalManifest, canonicalBundleDir)) {
    return null
  }
  const parsed = safeReadJsonSync(canonicalManifest)
  if (!parsed.exists) return null
  if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
    logger?.warn?.(`Ignoring invalid bundle manifest at ${manifestPath}`)
    return null
  }

  const manifest = parsed.data
  const id = path.basename(canonicalBundleDir)
  const rawName = typeof manifest.name === 'string' && manifest.name.trim()
    ? manifest.name.trim()
    : id
  const hasUnsafeName = rawName.includes('/') || rawName.includes('\\') || rawName.includes('..') || rawName === '.'
  const name = hasUnsafeName ? sanitizeSlug(rawName, sanitizeSlug(id, 'bundle')) : rawName

  // Enablement precedence: config.bundles[id|name] > plugin.json.disabled > enabled(true)
  const configBundles = config?.bundles || {}
  let enabled
  if (typeof configBundles[id] === 'boolean') {
    enabled = configBundles[id]
  } else if (typeof configBundles[name] === 'boolean') {
    enabled = configBundles[name]
  } else if (manifest.disabled === true) {
    enabled = false
  } else {
    enabled = true
  }

  const resolveContained = sub => {
    const candidate = path.join(canonicalBundleDir, sub)
    if (!fs.existsSync(candidate)) return null
    const canonical = canonicalizePath(candidate)
    return isPathInside(canonical, canonicalBundleDir) ? canonical : null
  }

  return {
    id,
    name,
    dir: canonicalBundleDir,
    source,
    manifest,
    enabled,
    rulesDir: resolveContained('rules'),
    skillsDir: resolveContained('skills'),
    hooksPath: resolveContained('hooks.json'),
  }
}

/**
 * Discover domain bundles across:
 * 1. Workspace .agents/plugins/<name>/ (fallback .agent/plugins/) walking up cwd -> git root
 * 2. Workspace .agents/plugins.json (fallback .agent/plugins.json)
 * 3. Global <dataRoot>/bundles/<name>/
 * 4. Global <dataRoot>/plugins.json
 *
 * Deduplicated by bundle `name` (first discovered wins, matching AGY plugin uniqueness).
 */
export function discoverBundles({ cwd, dataRoot, config, logger = null }) {
  const { gitRoot, dotDirs } = findWorkspaceDotDirs(cwd)
  const candidates = []

  // 1 & 2. Workspace dot-dirs (nearest first; .agents before .agent)
  const workspaceBoundary = gitRoot || canonicalizePath(cwd || process.cwd())
  for (const entry of dotDirs) {
    const pluginsDir = path.join(entry.dotDir, 'plugins')
    for (const dir of scanBundleSubdirs(pluginsDir, workspaceBoundary)) {
      candidates.push({ dir, source: 'workspace', allowedRoot: workspaceBoundary })
    }
    const pluginsJson = path.join(entry.dotDir, 'plugins.json')
    if (fs.existsSync(pluginsJson)) {
      const declared = resolveDeclarativeConfig(pluginsJson, {
        baseDir: entry.dir,
        repoRoot: gitRoot || entry.dir,
        logger,
      })
      for (const item of declared) {
        candidates.push({ dir: item.dir, source: 'workspace-declared', allowedRoot: null })
      }
    }
  }

  // 3. Global <dataRoot>/bundles/
  const globalBundlesDir = path.join(dataRoot, 'bundles')
  for (const dir of scanBundleSubdirs(globalBundlesDir, dataRoot)) {
    candidates.push({ dir, source: 'global', allowedRoot: dataRoot })
  }

  // 4. Global <dataRoot>/plugins.json
  const globalPluginsJson = path.join(dataRoot, 'plugins.json')
  if (fs.existsSync(globalPluginsJson)) {
    const declared = resolveDeclarativeConfig(globalPluginsJson, {
      baseDir: dataRoot,
      repoRoot: gitRoot || cwd,
      logger,
    })
    for (const item of declared) {
      candidates.push({ dir: item.dir, source: 'global-declared', allowedRoot: null })
    }
  }

  const all = []
  const seenNames = new Set()
  const seenDirs = new Set()

  for (const { dir, source, allowedRoot } of candidates) {
    const dirKey = normalizeForCompare(dir)
    if (seenDirs.has(dirKey)) continue
    seenDirs.add(dirKey)

    const bundle = loadBundleFromDir(dir, source, config, logger, allowedRoot)
    if (!bundle) continue
    if (seenNames.has(bundle.name)) continue
    seenNames.add(bundle.name)
    all.push(bundle)
  }

  return {
    all,
    enabled: all.filter(b => b.enabled),
  }
}
