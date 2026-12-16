import fs from 'node:fs'
import path from 'node:path'
import {
  parseFrontmatter,
  safeReadTextSync,
  truncateUtf8ByLines,
} from '../core/fs-utils.js'
import {
  canonicalizePath,
  findWorkspaceDotDirs,
  isPathInside,
  normalizeForCompare,
  PACKAGE_ROOT,
  toPosixPath,
} from '../core/paths.js'
import { detectSecrets } from '../core/secrets.js'
import { estimateTokens } from '../core/tokens.js'

export const RULE_FILE_MAX_BYTES = 24000
export const RULE_READ_MAX_BYTES = 512 * 1024 // Hard cap preventing synchronous OOM/blocking on huge files
const MAX_INCLUDE_DEPTH = 5
const MAX_INCLUDE_NODES = 32
const MAX_INCLUDE_TOTAL_BYTES = RULE_FILE_MAX_BYTES * 4

function readTextCappedSync(filePath, maxBytes = RULE_READ_MAX_BYTES) {
  let fd
  try {
    fd = fs.openSync(filePath, 'r')
    const st = fs.fstatSync(fd)
    if (!st.isFile()) return null
    if (st.size > maxBytes) {
      return { oversized: true, size: st.size, text: null }
    }
    const buf = Buffer.alloc(st.size + 1)
    let total = 0
    while (total < buf.length) {
      const n = fs.readSync(fd, buf, total, buf.length - total, total)
      if (n <= 0) break
      total += n
      if (total > maxBytes) {
        return { oversized: true, size: total, text: null }
      }
    }
    return { oversized: false, size: total, text: buf.subarray(0, total).toString('utf8') }
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch { /* ignore */ }
    }
  }
}

function collectMarkdownFilesRecursive(rootDir, allowedRoot = null) {
  if (!rootDir || !fs.existsSync(rootDir)) return []
  const boundary = canonicalizePath(allowedRoot || rootDir)
  const files = []
  const visitedDirs = new Set()

  const walk = dir => {
    const canonicalDir = canonicalizePath(dir)
    if (!isPathInside(canonicalDir, boundary)) return
    const dirKey = normalizeForCompare(canonicalDir)
    if (visitedDirs.has(dirKey)) return
    visitedDirs.add(dirKey)

    let entries
    try {
      entries = fs.readdirSync(canonicalDir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue
      const full = path.join(canonicalDir, ent.name)
      let isDir = ent.isDirectory()
      let isFile = ent.isFile()
      if (ent.isSymbolicLink()) {
        try {
          const canonicalTarget = canonicalizePath(full)
          if (!isPathInside(canonicalTarget, boundary)) continue
          const st = fs.statSync(canonicalTarget)
          isDir = st.isDirectory()
          isFile = st.isFile()
        } catch {
          continue
        }
      }
      if (isDir) {
        walk(full)
      } else if (isFile && ent.name.toLowerCase().endsWith('.md')) {
        const canonicalFile = canonicalizePath(full)
        if (isPathInside(canonicalFile, boundary)) {
          files.push(canonicalFile)
        }
      }
    }
  }

  walk(rootDir)
  return files
}

/**
 * Linear-time O(n) replacement for `@[label](target)` without regex backtracking.
 */
function replaceIncludesInSegment(text, replacer) {
  const parts = []
  let pos = 0
  let cachedCloseBracket = -2

  while (pos < text.length) {
    const open = text.indexOf('@[', pos)
    if (open === -1) {
      parts.push(text.slice(pos))
      break
    }
    if (cachedCloseBracket !== -1 && cachedCloseBracket < open + 2) {
      cachedCloseBracket = text.indexOf(']', open + 2)
    }
    if (cachedCloseBracket === -1) {
      parts.push(text.slice(pos))
      break
    }
    const nextOpen = text.indexOf('@[', open + 2)
    if (nextOpen !== -1 && nextOpen < cachedCloseBracket) {
      parts.push(text.slice(pos, nextOpen))
      pos = nextOpen
      continue
    }
    if (text[cachedCloseBracket + 1] !== '(') {
      parts.push(text.slice(pos, cachedCloseBracket + 1))
      pos = cachedCloseBracket + 1
      continue
    }
    const closeParen = text.indexOf(')', cachedCloseBracket + 2)
    if (closeParen === -1) {
      parts.push(text.slice(pos))
      break
    }
    const full = text.slice(open, closeParen + 1)
    const label = text.slice(open + 2, cachedCloseBracket)
    const target = text.slice(cachedCloseBracket + 2, closeParen)
    parts.push(text.slice(pos, open))
    parts.push(replacer(full, label, target))
    pos = closeParen + 1
  }

  return parts.join('')
}

function replaceIncludesOutsideCode(text, replacer) {
  const lines = String(text ?? '').split('\n')
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0

  return lines
    .map(line => {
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
        return line
      }
      if (inFence) return line

      // Preserve inline code spans (`...`) while expanding @[label](path) outside them
      let out = ''
      let cursor = 0
      while (cursor < line.length) {
        const tick = line.indexOf('`', cursor)
        if (tick === -1) {
          out += replaceIncludesInSegment(line.slice(cursor), replacer)
          break
        }
        if (tick > cursor) {
          out += replaceIncludesInSegment(line.slice(cursor, tick), replacer)
        }
        let endTick = tick
        while (endTick < line.length && line[endTick] === '`') endTick++
        const delim = line.slice(tick, endTick)
        const closeIdx = line.indexOf(delim, endTick)
        if (closeIdx === -1) {
          out += replaceIncludesInSegment(line.slice(tick), replacer)
          break
        }
        out += line.slice(tick, closeIdx + delim.length)
        cursor = closeIdx + delim.length
      }
      return out
    })
    .join('\n')
}

export function expandRuleIncludes(content, filePath, stack = new Set(), depth = 0, options = {}) {
  const canonical = canonicalizePath(filePath)
  const key = normalizeForCompare(canonical)
  const nextStack = new Set(stack)
  nextStack.add(key)
  const allowedRoot = options?.allowedRoot || null
  const budget = options?.budget || {
    nodes: 0,
    maxNodes: options?.maxNodes ?? MAX_INCLUDE_NODES,
    totalBytes: Buffer.byteLength(String(content ?? ''), 'utf8'),
    maxTotalBytes: options?.maxTotalBytes ?? MAX_INCLUDE_TOTAL_BYTES,
  }
  const nextOptions = { ...options, budget }

  return replaceIncludesOutsideCode(content, (full, label, rawTarget) => {
    const target = String(rawTarget || '').trim()
    if (!target || /^(?:https?:|mailto:|#)/i.test(target)) {
      return full
    }
    if (depth >= MAX_INCLUDE_DEPTH) {
      return `[Include skipped (max depth ${MAX_INCLUDE_DEPTH}): ${target}]`
    }
    if (budget.nodes >= budget.maxNodes) {
      return `[Include skipped (max nodes ${budget.maxNodes}): ${target}]`
    }

    const resolved = canonicalizePath(path.resolve(path.dirname(canonical), target))
    if (allowedRoot && !isPathInside(resolved, allowedRoot)) {
      return `[Include blocked (outside boundary): ${target}]`
    }

    const resolvedKey = normalizeForCompare(resolved)
    if (nextStack.has(resolvedKey)) {
      return `[Include skipped (cycle): ${target}]`
    }

    const readRes = readTextCappedSync(resolved, Math.min(RULE_READ_MAX_BYTES, budget.maxTotalBytes))
    if (readRes === null) {
      return `[Include missing: ${target}]`
    }
    if (readRes.oversized) {
      return `[Include skipped (max total bytes): ${target}]`
    }
    const included = readRes.text

    if (detectSecrets(included).hasSecret) {
      return `[Include blocked (secret detected): ${target}]`
    }

    const includedBytes = Buffer.byteLength(included, 'utf8')
    if (budget.totalBytes + includedBytes > budget.maxTotalBytes) {
      return `[Include skipped (max total bytes): ${target}]`
    }
    budget.nodes++
    budget.totalBytes += includedBytes

    const expanded = expandRuleIncludes(included, resolved, nextStack, depth + 1, nextOptions)
    return label ? `<!-- include:${label} (${target}) -->\n${expanded}` : expanded
  })
}

function normalizeGlobs(raw) {
  if (!raw) return []
  if (typeof raw === 'string') return raw.trim() ? [raw.trim()] : []
  if (Array.isArray(raw)) {
    return raw.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim())
  }
  return []
}

function parseRuleFile(filePath, meta) {
  const canonical = canonicalizePath(filePath)
  if (meta.allowedRoot && !isPathInside(canonical, meta.allowedRoot)) return null

  const readRes = readTextCappedSync(canonical, RULE_READ_MAX_BYTES)
  if (readRes === null || readRes.oversized) return null
  const raw = readRes.text

  if (!meta.isBuiltin && detectSecrets(raw).hasSecret) {
    return null
  }

  const parsed = parseFrontmatter(raw)
  const fm = parsed.data || {}
  const globs = normalizeGlobs(fm.globs ?? fm.glob)

  let trigger = typeof fm.trigger === 'string' ? fm.trigger.trim() : ''
  if (!['always_on', 'model_decision', 'glob', 'manual'].includes(trigger)) {
    if (meta.isStandalone) {
      trigger = 'always_on'
    } else if (globs.length > 0) {
      trigger = 'glob'
    } else {
      trigger = 'always_on'
    }
  }

  const description = typeof fm.description === 'string'
    ? fm.description.trim()
    : (typeof fm.summary === 'string' ? fm.summary.trim() : '')

  const expanded = expandRuleIncludes(parsed.body, filePath, new Set(), 0, {
    allowedRoot: meta.allowedRoot || null,
  })
  const { text: body, truncated, bytes } = truncateUtf8ByLines(
    expanded.trim(),
    RULE_FILE_MAX_BYTES,
    '\n\n[Rule truncated at 24 KB limit]',
  )
  const tokens = estimateTokens(body)

  const baseName = path.basename(filePath, path.extname(filePath))
  const name = typeof fm.name === 'string' && fm.name.trim()
    ? fm.name.trim()
    : (meta.defaultName || baseName)

  return {
    id: `${meta.tier}:${meta.bundleName ? `${meta.bundleName}:` : ''}${name}`,
    name,
    baseName,
    tier: meta.tier,
    tierRank: meta.tierRank,
    order: meta.order,
    bundleName: meta.bundleName || null,
    isBuiltin: Boolean(meta.isBuiltin),
    isStandalone: Boolean(meta.isStandalone),
    filePath: canonicalizePath(filePath),
    trigger,
    description,
    globs,
    body,
    bytes,
    tokens,
    truncated,
  }
}

/**
 * Discover all rules across 5 tiers (highest -> lowest):
 * 1. workspace (cwd -> gitRoot: standalone AGENTS.md / GEMINI.md & .agents/rules/** + .agent/rules/**)
 * 2. project (<dataRoot>/rules/projects/<repoId>/**)
 * 3. user (<dataRoot>/rules/user/**)
 * 4. bundle (enabled bundles' rules/)
 * 5. plugin (package built-in rules/AGENTS.md, read-only, budget-exempt)
 *
 * Deduplicated by canonical file path so each rule is loaded at most once.
 */
export function discoverRules({ cwd, dataRoot, repoId, enabledBundles = [] }) {
  const seenPaths = new Set()
  const rules = []
  let order = 0

  const addFile = (filePath, meta) => {
    const canonical = canonicalizePath(filePath)
    if (meta.allowedRoot && !isPathInside(canonical, meta.allowedRoot)) return
    const key = normalizeForCompare(canonical)
    if (seenPaths.has(key)) return
    if (!fs.existsSync(canonical)) return
    seenPaths.add(key)

    const rule = parseRuleFile(canonical, { ...meta, order: order++ })
    if (rule) rules.push(rule)
  }

  // Tier 1: workspace (cwd -> gitRoot, nearest directory first)
  const { gitRoot, dirs } = findWorkspaceDotDirs(cwd)
  const workspaceBoundary = gitRoot || canonicalizePath(cwd || process.cwd())
  for (let depth = 0; depth < dirs.length; depth++) {
    const dir = dirs[depth]
    // Standalone AGENTS.md / GEMINI.md
    for (const filename of ['AGENTS.md', 'GEMINI.md']) {
      const candidate = path.join(dir, filename)
      if (fs.existsSync(candidate)) {
        addFile(candidate, {
          tier: 'workspace',
          tierRank: 1,
          isStandalone: true,
          allowedRoot: workspaceBoundary,
          defaultName: depth === 0 ? filename.replace(/\.md$/i, '') : `${path.basename(dir)}/${filename.replace(/\.md$/i, '')}`,
        })
      }
    }

    // .agents/rules/** (primary) then .agent/rules/** (fallback)
    for (const dotKind of ['.agents', '.agent']) {
      const rulesRoot = canonicalizePath(path.join(dir, dotKind, 'rules'))
      for (const file of collectMarkdownFilesRecursive(rulesRoot, workspaceBoundary)) {
        const rel = toPosixPath(path.relative(rulesRoot, file)).replace(/\.md$/i, '')
        addFile(file, {
          tier: 'workspace',
          tierRank: 1,
          isStandalone: false,
          allowedRoot: workspaceBoundary,
          defaultName: rel,
        })
      }
    }
  }

  // Tier 2: project
  if (dataRoot && repoId) {
    const projectRoot = canonicalizePath(path.join(dataRoot, 'rules', 'projects', repoId))
    for (const file of collectMarkdownFilesRecursive(projectRoot, dataRoot)) {
      const rel = toPosixPath(path.relative(projectRoot, file)).replace(/\.md$/i, '')
      addFile(file, {
        tier: 'project',
        tierRank: 2,
        isStandalone: false,
        allowedRoot: dataRoot,
        defaultName: rel,
      })
    }
  }

  // Tier 3: user
  if (dataRoot) {
    const userRoot = canonicalizePath(path.join(dataRoot, 'rules', 'user'))
    for (const file of collectMarkdownFilesRecursive(userRoot, dataRoot)) {
      const rel = toPosixPath(path.relative(userRoot, file)).replace(/\.md$/i, '')
      addFile(file, {
        tier: 'user',
        tierRank: 3,
        isStandalone: false,
        allowedRoot: dataRoot,
        defaultName: rel,
      })
    }
  }

  // Tier 4: enabled bundles
  for (const bundle of enabledBundles) {
    if (!bundle.rulesDir) continue
    const bundleRulesDir = canonicalizePath(bundle.rulesDir)
    const bundleBoundary = bundle.dir || bundleRulesDir
    // AGENTS.md / GEMINI.md inside bundle rules/ are standalone always_on by default
    for (const standaloneName of ['AGENTS.md', 'GEMINI.md']) {
      const candidate = path.join(bundleRulesDir, standaloneName)
      if (fs.existsSync(candidate)) {
        addFile(candidate, {
          tier: 'bundle',
          tierRank: 4,
          bundleName: bundle.name,
          isStandalone: true,
          allowedRoot: bundleBoundary,
          defaultName: standaloneName.replace(/\.md$/i, ''),
        })
      }
    }
    for (const file of collectMarkdownFilesRecursive(bundleRulesDir, bundleBoundary)) {
      const rel = toPosixPath(path.relative(bundleRulesDir, file)).replace(/\.md$/i, '')
      addFile(file, {
        tier: 'bundle',
        tierRank: 4,
        bundleName: bundle.name,
        isStandalone: false,
        allowedRoot: bundleBoundary,
        defaultName: rel,
      })
    }
  }

  // Tier 5: package built-in AGY rule (read-only, exempt from non-builtin budget)
  const builtinRule = path.join(PACKAGE_ROOT, 'rules', 'AGENTS.md')
  if (fs.existsSync(builtinRule)) {
    addFile(builtinRule, {
      tier: 'plugin',
      tierRank: 5,
      isBuiltin: true,
      isStandalone: true,
      allowedRoot: PACKAGE_ROOT,
      defaultName: 'token-fish-core',
    })
  }

  return rules
}
