import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

export const PACKAGE_ROOT = path.resolve(__dirname, '..', '..')
export const IS_WIN = process.platform === 'win32'

export const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

export function expandHome(inputPath) {
  if (!inputPath || typeof inputPath !== 'string') return inputPath
  if (inputPath === '~') return os.homedir()
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return path.join(os.homedir(), inputPath.slice(2))
  }
  return inputPath
}

export function resolveDshHome(override) {
  const raw = override || process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.resolve(expandHome(raw))
}

export function resolveDataRoot({ dataDir, dshHome } = {}) {
  if (dataDir) {
    return path.resolve(expandHome(dataDir))
  }
  if (process.env.TOKENFISH_HOME) {
    return path.resolve(expandHome(process.env.TOKENFISH_HOME))
  }
  if (dshHome) {
    return path.join(resolveDshHome(dshHome), 'token-fish')
  }
  const legacy = path.join(resolveDshHome(), 'token-fish')
  if (fs.existsSync(legacy)) {
    return legacy
  }
  return path.join(os.homedir(), '.token-fish')
}

export function normalizeDriveLetter(p) {
  if (!IS_WIN || typeof p !== 'string') return p
  if (p.length >= 2 && p[1] === ':' && p[0] >= 'a' && p[0] <= 'z') {
    return p[0].toUpperCase() + p.slice(1)
  }
  return p
}

/**
 * Resolve symlinks safely even when the target does not yet exist by
 * canonicalizing the nearest existing ancestor and re-appending remaining segments.
 */
export function canonicalizePath(targetPath) {
  const resolved = path.resolve(expandHome(targetPath))
  const tail = []
  let current = resolved

  while (true) {
    try {
      const real = fs.realpathSync.native
        ? fs.realpathSync.native(current)
        : fs.realpathSync(current)
      const joined = tail.length ? path.join(real, ...tail.reverse()) : real
      return normalizeDriveLetter(joined)
    } catch {
      const parent = path.dirname(current)
      if (parent === current) {
        return normalizeDriveLetter(resolved)
      }
      tail.push(path.basename(current))
      current = parent
    }
  }
}

export function normalizeForCompare(targetPath) {
  const canonical = canonicalizePath(targetPath)
  return IS_WIN ? canonical.toLowerCase() : canonical
}

export function toPosixPath(p) {
  return String(p || '').replace(/\\/g, '/')
}

export function isPathInside(targetPath, baseDir) {
  const normBase = normalizeForCompare(baseDir)
  const normTarget = normalizeForCompare(targetPath)
  if (normTarget === normBase) return true
  const rel = path.relative(normBase, normTarget)
  return (
    rel !== '' &&
    rel !== '..' &&
    !rel.startsWith(`..${path.sep}`) &&
    !rel.startsWith('../') &&
    !path.isAbsolute(rel)
  )
}

export function resolveAgainst(targetPath, baseDir) {
  const expanded = expandHome(targetPath)
  if (path.isAbsolute(expanded)) return path.resolve(expanded)
  return path.resolve(baseDir || process.cwd(), expanded)
}

export function findGitRoot(startDir) {
  if (!startDir) return null
  let current = canonicalizePath(startDir)
  try {
    const st = fs.statSync(current)
    if (!st.isDirectory()) current = path.dirname(current)
  } catch {
    // Walk up from parent if leaf doesn't exist
  }

  while (true) {
    const gitMarker = path.join(current, '.git')
    if (fs.existsSync(gitMarker)) {
      return current
    }
    const parent = path.dirname(current)
    if (parent === current) return null
    current = parent
  }
}

export function deriveRepoId(cwd) {
  const effectiveCwd = cwd || process.cwd()
  const anchor = findGitRoot(effectiveCwd) || canonicalizePath(effectiveCwd)
  const hashInput = toPosixPath(IS_WIN ? anchor.toLowerCase() : anchor)
  const hash6 = crypto.createHash('sha256').update(hashInput).digest('hex').slice(0, 6)
  const rawBase = path.basename(anchor) || 'repo'
  const cleanBase = rawBase
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'repo'
  return `${cleanBase}-${hash6}`
}

export function walkUpDirectories(startDir, stopDir) {
  const dirs = []
  let current = canonicalizePath(startDir)
  const normStop = stopDir ? normalizeForCompare(stopDir) : null

  while (true) {
    dirs.push(current)
    if (normStop && normalizeForCompare(current) === normStop) break
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return dirs
}

/**
 * Walk from cwd up to git root (or cwd itself if no git root), returning existing
 * .agents/ (primary) and .agent/ (fallback) directories in nearest-first priority order.
 */
export function findWorkspaceDotDirs(cwd) {
  const effectiveCwd = canonicalizePath(cwd || process.cwd())
  const gitRoot = findGitRoot(effectiveCwd)
  const dirs = walkUpDirectories(effectiveCwd, gitRoot || effectiveCwd)
  const results = []

  dirs.forEach((dir, depth) => {
    for (const kind of ['.agents', '.agent']) {
      const dotDir = path.join(dir, kind)
      try {
        if (fs.statSync(dotDir).isDirectory()) {
          results.push({ dir, dotDir, kind, depth })
        }
      } catch {
        // Not present
      }
    }
  })

  return { gitRoot, dirs, dotDirs: results }
}

export function toFileUrl(absPath) {
  return pathToFileURL(path.resolve(absPath)).href
}

export function sanitizeSlug(input, fallback = 'note') {
  const raw = String(input || '').trim().toLowerCase()
  let slug = raw
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)

  if (!slug) {
    const hash = crypto.createHash('sha256').update(raw || String(Date.now())).digest('hex').slice(0, 8)
    slug = `${fallback}-${hash}`
  }
  if (WINDOWS_RESERVED_RE.test(slug)) {
    slug = `${slug}-note`
  }
  return slug
}
