import { execFile, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  atomicWriteFileSync,
  ensureDirSync,
  parseFrontmatter,
  safeReadTextSync,
} from '../core/fs-utils.js'
import { toPosixPath } from '../core/paths.js'
import { detectSecrets } from '../core/secrets.js'

const execFileAsync = promisify(execFile)

const REQUIRED_GITIGNORE = [
  'brain/',
  'plugin-data/',
  'sessions.json',
  '*.log',
  '.tmp/',
  '.tmp-*',
]

const MAX_FILE_BYTES = 50 * 1024 * 1024 // 50 MB
const SECRET_SCAN_CHUNK_BYTES = 1024 * 1024 // 1 MB chunked scan across entire file (even for UTF-16 alignment)
const SECRET_SCAN_OVERLAP_BYTES = 16384 // 16 KB even byte-level overlap preserving long JWTs/custom secrets & UTF-16 alignment across chunks
const MAX_FILES_PER_BATCH = 200
const BACKOFF_THRESHOLD = 3
const BACKOFF_MS = 60_000
const SNAPSHOT_LOCK_STALE_MS = 120_000

function scanDecodedBuffer(buf, encoding, extraSecretPatterns) {
  if (encoding === 'utf16le') {
    const check = detectSecrets(buf.toString('utf16le'), extraSecretPatterns)
    return check.hasSecret ? { status: 'secret', matches: check.matches } : null
  }
  if (encoding === 'utf16be') {
    const swapped = Buffer.from(buf)
    swapped.swap16()
    const check = detectSecrets(swapped.toString('utf16le'), extraSecretPatterns)
    return check.hasSecret ? { status: 'secret', matches: check.matches } : null
  }

  const utf8 = buf.toString('utf8')
  const direct = detectSecrets(utf8, extraSecretPatterns)
  if (direct.hasSecret) {
    return { status: 'secret', matches: direct.matches }
  }
  // Also scan NUL-stripped view so BOM-less UTF-16 or NUL-padded secrets cannot evade regexes
  if (utf8.includes('\0')) {
    const stripped = detectSecrets(utf8.replace(/\0+/g, ''), extraSecretPatterns)
    if (stripped.hasSecret) {
      return { status: 'secret', matches: stripped.matches }
    }
  }
  return null
}

function createSecretChunkScanner(extraSecretPatterns = []) {
  let encoding = 'utf8'
  let prevOverlap = Buffer.alloc(0)
  let firstChunk = true

  return {
    feed(chunk) {
      if (!chunk || chunk.length === 0) return null
      let slice = chunk
      if (firstChunk) {
        firstChunk = false
        if (slice.length >= 2 && slice[0] === 0xff && slice[1] === 0xfe) {
          encoding = 'utf16le'
          slice = slice.subarray(2)
        } else if (slice.length >= 2 && slice[0] === 0xfe && slice[1] === 0xff) {
          encoding = 'utf16be'
          slice = slice.subarray(2)
        }
      }

      const rawBuf = prevOverlap.length > 0 ? Buffer.concat([prevOverlap, slice]) : slice
      const isUtf16 = encoding === 'utf16le' || encoding === 'utf16be'
      const usableLen = isUtf16 ? rawBuf.length - (rawBuf.length % 2) : rawBuf.length
      if (usableLen > 0) {
        const hit = scanDecodedBuffer(rawBuf.subarray(0, usableLen), encoding, extraSecretPatterns)
        if (hit) return hit
      }

      // Preserve even-aligned overlap bytes (plus any trailing odd UTF-16 byte) for the next chunk
      const overlapStart = Math.max(0, usableLen - SECRET_SCAN_OVERLAP_BYTES)
      prevOverlap = Buffer.from(rawBuf.subarray(overlapStart))
      return null
    },
  }
}

async function scanFileForSecrets(absPath, maxFileBytes, extraSecretPatterns = []) {
  let fh
  try {
    fh = await fs.promises.open(absPath, 'r')
    const st = await fh.stat()
    if (!st.isFile()) return { status: 'not-file' }
    if (st.size > maxFileBytes) return { status: 'oversized', size: st.size }

    const chunkBuf = Buffer.alloc(Math.min(Math.max(st.size, 1), SECRET_SCAN_CHUNK_BYTES))
    const scanner = createSecretChunkScanner(extraSecretPatterns)
    const sha1 = crypto.createHash('sha1')
    sha1.update(`blob ${st.size}\0`)
    let totalRead = 0

    while (true) {
      const { bytesRead } = await fh.read(chunkBuf, 0, chunkBuf.length, totalRead)
      if (bytesRead <= 0) break
      totalRead += bytesRead
      if (totalRead > maxFileBytes) {
        return { status: 'oversized', size: totalRead }
      }
      const slice = chunkBuf.subarray(0, bytesRead)
      sha1.update(slice)
      const hit = scanner.feed(slice)
      if (hit) return hit
    }

    // If size grew/shrank while reading, clear expectedBlobOid so staged-blob verification re-scans it
    const expectedBlobOid = totalRead === st.size ? sha1.digest('hex') : null
    return { status: 'clean', expectedBlobOid, size: totalRead }
  } catch (err) {
    return { status: 'error', error: err }
  } finally {
    if (fh) {
      await fh.close().catch(() => {})
    }
  }
}

function scanGitBlobForSecrets(cwd, oid, maxFileBytes, extraSecretPatterns = []) {
  return new Promise(resolve => {
    let settled = false
    const finish = res => {
      if (settled) return
      settled = true
      resolve(res)
    }

    let child
    try {
      child = spawn('git', ['cat-file', 'blob', oid], {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (err) {
      finish({ status: 'error', error: err })
      return
    }

    const scanner = createSecretChunkScanner(extraSecretPatterns)
    let totalRead = 0
    let stderr = ''

    child.stdout.on('data', chunk => {
      if (settled) return
      totalRead += chunk.length
      if (totalRead > maxFileBytes) {
        try { child.kill() } catch { /* ignore */ }
        finish({ status: 'oversized', size: totalRead })
        return
      }
      const hit = scanner.feed(chunk)
      if (hit) {
        try { child.kill() } catch { /* ignore */ }
        finish(hit)
      }
    })

    child.stderr.on('data', chunk => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8')
    })

    child.on('error', err => finish({ status: 'error', error: err }))
    child.on('close', code => {
      if (settled) return
      if (code !== 0) {
        finish({ status: 'error', error: new Error(stderr.trim() || `git cat-file exited with code ${code}`) })
        return
      }
      finish({ status: 'clean', size: totalRead })
    })
  })
}

function parseLsFilesStageZ(stdout) {
  const entries = []
  for (const record of String(stdout || '').split('\0')) {
    if (!record) continue
    const tabIdx = record.indexOf('\t')
    if (tabIdx === -1) continue
    const meta = record.slice(0, tabIdx).trim().split(/\s+/)
    const filePath = record.slice(tabIdx + 1)
    if (meta.length >= 2 && filePath) {
      entries.push({ mode: meta[0], oid: meta[1], path: filePath })
    }
  }
  return entries
}

async function hasGitHead(cwd) {
  try {
    await runGit(cwd, ['rev-parse', '--verify', 'HEAD'])
    return true
  } catch {
    return false
  }
}

async function clearGitIndex(cwd) {
  if (await hasGitHead(cwd)) {
    // HEAD exists: reset failure must throw so we never fall back to `git rm --cached .`
    await runGit(cwd, ['reset', '-q'])
  } else {
    // Unborn HEAD: remove any staged entries from index without touching working tree
    await runGit(cwd, ['rm', '-r', '--cached', '-q', '--ignore-unmatch', '.']).catch(() => {})
  }
}

function acquireSnapshotLock(dataRoot) {
  const gitDir = path.join(dataRoot, '.git')
  if (!fs.existsSync(gitDir)) return () => {}
  try {
    if (!fs.statSync(gitDir).isDirectory()) return () => {}
  } catch {
    return () => {}
  }

  const lockPath = path.join(gitDir, 'token-fish-snapshot.lock')
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx')
      fs.writeSync(fd, `${process.pid}:${Date.now()}\n`)
      fs.closeSync(fd)
      return () => {
        try { fs.unlinkSync(lockPath) } catch { /* ignore */ }
      }
    } catch (err) {
      if (err?.code !== 'EEXIST') return null
      try {
        const st = fs.statSync(lockPath)
        if (Date.now() - st.mtimeMs > SNAPSHOT_LOCK_STALE_MS) {
          fs.unlinkSync(lockPath)
          continue
        }
      } catch {
        continue
      }
      return null
    }
  }
  return null
}

async function runGit(cwd, args) {
  const { stdout, stderr } = await execFileAsync('git', args, {
    cwd,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  })
  return { stdout: String(stdout || ''), stderr: String(stderr || '') }
}

/**
 * Parse `git status --porcelain -uall -z` output (handles UTF-8 / CJK filenames safely without quoting).
 */
export function parsePorcelainZ(stdout) {
  const entries = []
  const parts = String(stdout || '').split('\0')
  for (let i = 0; i < parts.length; i++) {
    const token = parts[i]
    if (!token || token.length < 4) continue
    const status = token.slice(0, 2)
    const filePath = token.slice(3)
    if (status.includes('R') || status.includes('C')) {
      const origPath = parts[i + 1]
      i++
      entries.push({ status, path: filePath, origPath })
    } else {
      entries.push({ status, path: filePath })
    }
  }
  return entries
}

function classifyScope(relPosixPath) {
  const parts = relPosixPath.split('/').filter(Boolean)
  if (parts.length <= 1) {
    if (parts[0] === 'config.json') return 'config'
    if (parts[0] === 'hooks.json') return 'hooks'
    return 'root'
  }
  return parts[0]
}

function summarizeMarkdownHint(absPath) {
  if (!absPath.toLowerCase().endsWith('.md')) return null
  const text = safeReadTextSync(absPath)
  if (!text) return null
  const { data, body } = parseFrontmatter(text)
  const fmTitle = data?.title || data?.name
  if (typeof fmTitle === 'string' && fmTitle.trim()) {
    return fmTitle.trim().slice(0, 60)
  }
  const heading = body.match(/^#\s+(.+)$/m)
  if (heading && heading[1].trim()) {
    return heading[1].trim().slice(0, 60)
  }
  return null
}

function actionLabel(status) {
  if (status.includes('D')) return 'remove'
  if (status.includes('?') || status.includes('A')) return 'add'
  if (status.includes('R')) return 'rename'
  return 'update'
}

function buildSemanticCommitMessage(scope, items, dataRoot) {
  if (items.length === 1) {
    const item = items[0]
    const verb = actionLabel(item.status)
    const absPath = path.join(dataRoot, item.path)
    const mdHint = verb !== 'remove' ? summarizeMarkdownHint(absPath) : null
    const label = mdHint ? `${item.path} (${mdHint})` : item.path
    return `chore(${scope}): ${verb} ${label}`
  }

  const actions = new Set(items.map(i => actionLabel(i.status)))
  const verb = actions.size === 1 ? Array.from(actions)[0] : 'update'
  const preview = items.slice(0, 3).map(i => path.basename(i.path)).join(', ')
  const extra = items.length > 3 ? ` +${items.length - 3} more` : ''
  return `chore(${scope}): ${verb} ${items.length} files (${preview}${extra})`
}

function formatDateTag(date = new Date()) {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `snapshot/${y}-${m}-${d}`
}

export class GitSnapshotManager {
  constructor({
    dataRoot,
    configManager,
    logger = null,
    debounceMs = 1500,
    enabled = true,
    maxFileBytes = MAX_FILE_BYTES,
    maxFilesPerBatch = MAX_FILES_PER_BATCH,
  }) {
    this.dataRoot = dataRoot
    this.configManager = configManager
    this.logger = logger
    this.debounceMs = debounceMs
    this.enabled = enabled
    this.maxFileBytes = maxFileBytes
    this.maxFilesPerBatch = maxFilesPerBatch

    this.initialized = false
    this._initPromise = null
    this.timer = null
    this.queue = Promise.resolve()
    this.watcher = null
    this.consecutiveFailures = 0
    this.backoffUntil = 0
    this.commitCount = 0
    this.lastTagDate = null
  }

  ensureGitIgnore() {
    const ignorePath = path.join(this.dataRoot, '.gitignore')
    const existing = safeReadTextSync(ignorePath) || ''
    const lines = existing
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(Boolean)
    const existingSet = new Set(lines)
    let changed = false

    for (const req of REQUIRED_GITIGNORE) {
      if (!existingSet.has(req)) {
        lines.push(req)
        existingSet.add(req)
        changed = true
      }
    }

    if (changed || !fs.existsSync(ignorePath)) {
      atomicWriteFileSync(ignorePath, `${lines.join('\n')}\n`, 'utf8')
    }
  }

  async ensureInitialized() {
    if (!this.enabled) return false
    if (this.initialized) return true
    if (this._initPromise) return this._initPromise

    this._initPromise = (async () => {
      ensureDirSync(this.dataRoot)
      this.ensureGitIgnore()

      const gitDir = path.join(this.dataRoot, '.git')
      if (!fs.existsSync(gitDir)) {
        try {
          await runGit(this.dataRoot, ['init', '-b', 'main'])
        } catch {
          await runGit(this.dataRoot, ['init'])
          await runGit(this.dataRoot, ['symbolic-ref', 'HEAD', 'refs/heads/main']).catch(() => {})
        }
      }

      // Ensure local identity exists so automated snapshots never fail in unconfigured environments
      try {
        await runGit(this.dataRoot, ['config', '--get', 'user.name'])
      } catch {
        await runGit(this.dataRoot, ['config', 'user.name', 'Token Fish'])
      }
      try {
        await runGit(this.dataRoot, ['config', '--get', 'user.email'])
      } catch {
        await runGit(this.dataRoot, ['config', 'user.email', 'token-fish@local'])
      }

      this.initialized = true
      return true
    })().finally(() => {
      this._initPromise = null
    })

    return this._initPromise
  }

  enqueue(_reason = 'change') {
    if (!this.enabled) return
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      this.flush().catch(() => {})
    }, this.debounceMs)
    this.timer.unref?.()
  }

  flush() {
    if (!this.enabled) return Promise.resolve({ committed: 0, skipped: 'disabled' })
    clearTimeout(this.timer)
    this.timer = null
    this.queue = this.queue.then(() => this._runSnapshotPass()).catch(() => ({ committed: 0 }))
    return this.queue
  }

  async _runSnapshotPass() {
    const now = Date.now()
    if (this.backoffUntil > now) {
      return { committed: 0, skipped: 'backoff' }
    }

    let releaseLock = null
    try {
      if (!this.initialized) {
        await this.ensureInitialized()
      } else {
        this.ensureGitIgnore()
      }

      releaseLock = acquireSnapshotLock(this.dataRoot)
      if (!releaseLock) {
        return { committed: 0, skipped: 'locked' }
      }

      const { stdout } = await runGit(this.dataRoot, ['status', '--porcelain', '-uall', '-z'])
      const rawEntries = parsePorcelainZ(stdout)
      const candidates = rawEntries.filter(ent => {
        const posix = toPosixPath(ent.path)
        if (!posix) return false
        if (
          posix === 'sessions.json' ||
          posix.startsWith('brain/') ||
          posix.startsWith('plugin-data/') ||
          posix.startsWith('.tmp/')
        ) {
          return false
        }
        if (path.basename(posix).startsWith('.tmp-')) return false
        return true
      })

      if (candidates.length === 0) {
        this.consecutiveFailures = 0
        return { committed: 0, skipped: 'clean' }
      }

      if (candidates.length > this.maxFilesPerBatch) {
        this.logger?.warn?.(
          `[token-fish] Git snapshot skipped: ${candidates.length} changed files exceeds batch limit (${this.maxFilesPerBatch}).`,
        )
        return { committed: 0, skipped: 'batch-limit' }
      }

      const config = this.configManager?.getConfig?.() || {}
      const extraSecretPatterns = config.extraSecretPatterns || []
      const safeItems = []
      const blockedFiles = []

      const scannedOidByPath = new Map()

      for (const ent of candidates) {
        const absPath = path.join(this.dataRoot, ent.path)
        const isDeleted = ent.status.includes('D')
        if (!isDeleted && fs.existsSync(absPath)) {
          const scanRes = await scanFileForSecrets(absPath, this.maxFileBytes, extraSecretPatterns)
          if (scanRes.status === 'not-file') continue
          if (scanRes.status === 'oversized') {
            this.logger?.warn?.(
              `[token-fish] Git snapshot skipped oversized file (${scanRes.size} bytes): ${ent.path}`,
            )
            blockedFiles.push({ path: ent.path, reason: 'size-limit' })
            continue
          }
          if (scanRes.status === 'secret') {
            this.logger?.warn?.(
              `[token-fish] Git snapshot blocked file matching secret (${scanRes.matches.join(', ')}): ${ent.path}`,
            )
            blockedFiles.push({ path: ent.path, reason: 'secret' })
            continue
          }
          if (scanRes.status === 'error') {
            this.logger?.warn?.(
              `[token-fish] Git snapshot skipped unreadable file during secret scan: ${ent.path}`,
            )
            blockedFiles.push({ path: ent.path, reason: 'read-error' })
            continue
          }
          if (scanRes.expectedBlobOid) {
            scannedOidByPath.set(toPosixPath(ent.path), scanRes.expectedBlobOid)
          }
        }
        safeItems.push(ent)
      }

      if (safeItems.length === 0) {
        return { committed: 0, blockedFiles }
      }

      // Group safe files by top-level directory for semantic scoped commits
      const groups = new Map()
      for (const item of safeItems) {
        const scope = classifyScope(toPosixPath(item.path))
        if (!groups.has(scope)) groups.set(scope, [])
        groups.get(scope).push(item)
      }

      let committed = 0
      const commitMessages = []

      for (const [scope, items] of groups.entries()) {
        let activeItems = [...items]
        while (activeItems.length > 0) {
          // Clear any pre-staged unrelated or blocked files before staging this scope group
          await clearGitIndex(this.dataRoot)
          const pathsToStage = []
          for (const item of activeItems) {
            pathsToStage.push(item.path)
            if (item.origPath) pathsToStage.push(item.origPath)
          }
          await runGit(this.dataRoot, ['add', '-A', '--', ...pathsToStage])
          // Verify staged paths strictly match the scanned allowlist for this scope
          const diffCheck = await runGit(this.dataRoot, ['diff', '--cached', '--name-only', '-z'])
          const stagedPaths = diffCheck.stdout.split('\0').filter(Boolean)
          if (stagedPaths.length === 0) break

          const expectedSet = new Set(pathsToStage.map(p => toPosixPath(p)))
          const unexpected = stagedPaths.filter(p => !expectedSet.has(toPosixPath(p)))
          if (unexpected.length > 0) {
            await clearGitIndex(this.dataRoot).catch(() => {})
            throw new Error(`Unexpected staged files outside scanned scope: ${unexpected.join(', ')}`)
          }

          // TOCTOU defense: verify every staged git blob OID matches the scanned content,
          // or re-scan the immutable staged blob directly before committing.
          const lsRes = await runGit(this.dataRoot, ['ls-files', '-s', '-z', '--', ...stagedPaths])
          const stagedBlobs = parseLsFilesStageZ(lsRes.stdout)
          const newlyBlocked = new Set()
          for (const blob of stagedBlobs) {
            const posixPath = toPosixPath(blob.path)
            const expectedOid = scannedOidByPath.get(posixPath)
            if (expectedOid && expectedOid === blob.oid) continue

            const rescan = await scanGitBlobForSecrets(
              this.dataRoot,
              blob.oid,
              this.maxFileBytes,
              extraSecretPatterns,
            )
            if (rescan.status === 'clean') {
              scannedOidByPath.set(posixPath, blob.oid)
              continue
            }
            newlyBlocked.add(posixPath)
            const reason = rescan.status === 'oversized'
              ? 'size-limit'
              : (rescan.status === 'secret' ? 'secret' : 'read-error')
            this.logger?.warn?.(
              `[token-fish] Git snapshot blocked modified staged blob (${reason}): ${blob.path}`,
            )
            blockedFiles.push({ path: blob.path, reason })
          }

          if (newlyBlocked.size > 0) {
            await clearGitIndex(this.dataRoot).catch(() => {})
            activeItems = activeItems.filter(it => !newlyBlocked.has(toPosixPath(it.path)))
            continue
          }

          const msg = buildSemanticCommitMessage(scope, activeItems, this.dataRoot)
          await runGit(this.dataRoot, ['commit', '-m', msg])
          committed++
          this.commitCount++
          commitMessages.push(msg)
          break
        }
      }

      if (committed > 0) {
        await this._ensureDailyTag()
        if (this.commitCount % 25 === 0) {
          await runGit(this.dataRoot, ['gc', '--auto']).catch(() => {})
        }
      }

      this.consecutiveFailures = 0
      this.backoffUntil = 0
      return { committed, commitMessages, blockedFiles }
    } catch (err) {
      this.consecutiveFailures++
      this.logger?.warn?.(
        `[token-fish] Git snapshot error (${this.consecutiveFailures}/${BACKOFF_THRESHOLD}): ${err?.message || err}`,
      )
      if (this.consecutiveFailures >= BACKOFF_THRESHOLD) {
        this.backoffUntil = Date.now() + BACKOFF_MS
        this.logger?.warn?.(
          `[token-fish] Git snapshot entered ${BACKOFF_MS / 1000}s backoff after ${BACKOFF_THRESHOLD} consecutive failures.`,
        )
      }
      return { committed: 0, error: err?.message || String(err) }
    } finally {
      releaseLock?.()
    }
  }

  async _ensureDailyTag() {
    const tagName = formatDateTag()
    if (this.lastTagDate === tagName) return
    try {
      const existing = await runGit(this.dataRoot, ['tag', '-l', tagName])
      if (!existing.stdout.trim()) {
        await runGit(this.dataRoot, ['tag', tagName])
        await runGit(this.dataRoot, ['gc', '--auto']).catch(() => {})
      }
      this.lastTagDate = tagName
    } catch {
      // Non-fatal
    }
  }

  startWatching() {
    if (!this.enabled) return
    this.stopWatching()
    if (!fs.existsSync(this.dataRoot)) return

    try {
      this.watcher = fs.watch(this.dataRoot, { recursive: true }, (_eventType, filename) => {
        if (!filename) return
        const posix = toPosixPath(String(filename))
        if (
          posix === '.git' ||
          posix.startsWith('.git/') ||
          posix === 'brain' ||
          posix.startsWith('brain/') ||
          posix === 'plugin-data' ||
          posix.startsWith('plugin-data/') ||
          posix === 'sessions.json' ||
          posix.startsWith('.tmp/') ||
          path.basename(posix).startsWith('.tmp-') ||
          posix.endsWith('.log')
        ) {
          return
        }
        this.enqueue(`fs.watch:${posix}`)
      })
      this.watcher.unref?.()
      this.watcher.on('error', () => { /* ignore transient Windows watch errors */ })
    } catch {
      // Non-fatal if fs.watch recursive is unavailable
    }
  }

  stopWatching() {
    clearTimeout(this.timer)
    this.timer = null
    if (this.watcher) {
      try { this.watcher.close() } catch { /* ignore */ }
      this.watcher = null
    }
  }
}
