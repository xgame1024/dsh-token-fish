import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { ensureDirSync } from '../core/fs-utils.js'
import {
  canonicalizePath,
  deriveRepoId,
  IS_WIN,
  isPathInside,
  sanitizeSlug,
  WINDOWS_RESERVED_RE,
} from '../core/paths.js'
import { listProjectMemorySummaries } from '../memory/search.js'

function isSafeBrainSubdir(candidate, canonicalBrainBase) {
  try {
    if (fs.lstatSync(candidate).isSymbolicLink()) return false
  } catch {
    // Does not exist yet
  }
  const canonical = canonicalizePath(candidate)
  return isPathInside(canonical, canonicalBrainBase) && canonical !== canonicalBrainBase
}

function isValidRawSessionId(idStr) {
  if (!idStr || idStr.length > 64 || idStr === '.' || idStr === '..' || idStr.endsWith('.')) return false
  if (!/^[A-Za-z0-9._-]+$/.test(idStr)) return false
  const stem = idStr.split('.')[0]
  if (WINDOWS_RESERVED_RE.test(stem)) return false
  return true
}

function shortIdHash(idStr, len = 10) {
  return crypto.createHash('sha256').update(idStr || String(Date.now())).digest('hex').slice(0, len)
}

function safeSessionDir(brainBase, rawId, fallback) {
  const canonicalBrainBase = canonicalizePath(brainBase)
  const idStr = String(rawId || '').trim()
  const needsCaseDisambiguation = IS_WIN && /[A-Z]/.test(idStr)

  if (isValidRawSessionId(idStr) && !needsCaseDisambiguation) {
    const candidate = path.join(canonicalBrainBase, idStr)
    if (isSafeBrainSubdir(candidate, canonicalBrainBase)) {
      return candidate
    }
  }

  const hash = shortIdHash(idStr, 10)
  if (isValidRawSessionId(idStr) && needsCaseDisambiguation) {
    const casedCandidate = path.join(canonicalBrainBase, `${idStr.slice(0, 52)}-${hash}`)
    if (isSafeBrainSubdir(casedCandidate, canonicalBrainBase)) {
      return casedCandidate
    }
  }

  const slug = sanitizeSlug(idStr, fallback).slice(0, 50)
  const slugCandidate = path.join(canonicalBrainBase, `${slug}-${hash}`)
  if (isSafeBrainSubdir(slugCandidate, canonicalBrainBase)) {
    return slugCandidate
  }

  const fallbackHash = shortIdHash(`fallback:${idStr}`, 12)
  const hashedCandidate = path.join(canonicalBrainBase, `${fallback}-${fallbackHash}`)
  if (isSafeBrainSubdir(hashedCandidate, canonicalBrainBase)) {
    return hashedCandidate
  }
  throw new Error(`Unable to allocate safe brain directory under ${canonicalBrainBase}`)
}

function safeScratchDir(rootBrainDir, brainBase, rootSessionId) {
  const canonicalBrainBase = canonicalizePath(brainBase)
  const canonicalRootBrain = canonicalizePath(rootBrainDir)
  const primary = path.join(canonicalRootBrain, 'scratch')
  if (isSafeBrainSubdir(primary, canonicalRootBrain) && isSafeBrainSubdir(primary, canonicalBrainBase)) {
    return primary
  }
  const hash = crypto.createHash('sha256').update(`scratch:${rootSessionId || ''}`).digest('hex').slice(0, 12)
  const fallback = path.join(canonicalRootBrain, `scratch-${hash}`)
  if (isSafeBrainSubdir(fallback, canonicalRootBrain) && isSafeBrainSubdir(fallback, canonicalBrainBase)) {
    return fallback
  }
  throw new Error(`Unable to allocate safe scratch directory under ${canonicalRootBrain}`)
}

export function isSubagentSession(session) {
  const header = session?.header
  return header?.origin === 'subagent' || (header?.delegationDepth ?? 0) > 0
}

export class SessionStateManager {
  constructor({ dataRoot, sessionStore, maxById = 500, platform = 'dsh', brainBase = null }) {
    this.dataRoot = dataRoot
    this.platform = platform
    this.brainBase = brainBase || path.join(dataRoot, 'runtime', platform, 'brain')
    this.sessionStore = sessionStore
    this.maxById = maxById
    this.byScope = new WeakMap()
    this.byId = new Map()
  }

  bind(scope, agent) {
    const session = agent?.session || {}
    const header = session.header || {}
    const sessionId = session.id || 'default-session'
    const isSubagent = isSubagentSession(session)
    const parentSessionId = header.parentSessionId || header.parentSession || null
    const parentState = parentSessionId ? this.byId.get(parentSessionId) : null
    const rootSessionId =
      header.rootSessionId ||
      parentState?.rootSessionId ||
      parentSessionId ||
      sessionId
    const cwd = canonicalizePath(header.cwd || process.cwd())
    const repoId = deriveRepoId(cwd)

    const brainBase = this.brainBase
    const brainDir = safeSessionDir(brainBase, sessionId, 'session')
    const rootBrainDir = safeSessionDir(brainBase, rootSessionId, 'session')
    const scratchDir = safeScratchDir(rootBrainDir, brainBase, rootSessionId)

    ensureDirSync(scratchDir)
    if (!isSubagent) {
      ensureDirSync(brainDir)
    }

    const existing = (scope && this.byScope.get(scope)) || this.byId.get(sessionId)
    const personaOverride = isSubagent
      ? undefined
      : (existing?.personaOverride ?? this.sessionStore?.getSessionPersona(sessionId))
    // Snapshot project memory titles once per session (root & subagent) so research subagents reuse existing project knowledge without breaking Prompt Cache
    const projectMemoryIndex =
      existing?.projectMemoryIndex ?? listProjectMemorySummaries({ dataRoot: this.dataRoot, repoId, limit: 5 })

    const state = {
      sessionId,
      rootSessionId,
      parentSessionId,
      isSubagent,
      cwd,
      repoId,
      brainDir,
      rootBrainDir,
      scratchDir,
      personaOverride,
      projectMemoryIndex,
      activatedGlobRules: existing?.activatedGlobRules || new Set(),
      sessionStartHookTexts: existing?.sessionStartHookTexts || [],
      lastUserInput: existing?.lastUserInput || '',
      stopContinuationUsed: existing?.stopContinuationUsed || false,
      turnToolCalls: existing?.turnToolCalls || 0,
      turnMemorySaved: existing?.turnMemorySaved || false,
      autoLearnUsedThisTurn: existing?.autoLearnUsedThisTurn || false,
      autoLearnCount: existing?.autoLearnCount || 0,
      cachedTranscriptPath: existing?.cachedTranscriptPath || null,
      overwrittenToolCalls: existing?.overwrittenToolCalls || new Map(),
      modelName: agent?.options?.model || existing?.modelName || '',
    }

    if (scope && (typeof scope === 'object' || typeof scope === 'function')) {
      this.byScope.set(scope, state)
    }
    this._setById(sessionId, state)
    return state
  }

  _setById(sessionId, state) {
    if (this.byId.has(sessionId)) {
      this.byId.delete(sessionId)
    }
    this.byId.set(sessionId, state)
    if (this.byId.size > this.maxById) {
      const oldestKey = this.byId.keys().next().value
      this.byId.delete(oldestKey)
    }
  }

  getByScope(scope) {
    if (!scope || (typeof scope !== 'object' && typeof scope !== 'function')) return null
    return this.byScope.get(scope) || null
  }

  getById(sessionId) {
    if (!sessionId) return null
    return this.byId.get(sessionId) || null
  }

  resolve(scope, agent) {
    const found = this.getByScope(scope)
    if (found) return found
    const id = agent?.session?.id
    if (id && this.byId.has(id)) {
      const state = this.byId.get(id)
      if (scope && (typeof scope === 'object' || typeof scope === 'function')) {
        this.byScope.set(scope, state)
      }
      return state
    }
    if (agent) {
      return this.bind(scope, agent)
    }
    return null
  }

  setPersonaOverride(sessionId, personaId) {
    const state = this.byId.get(sessionId)
    if (state?.isSubagent) return
    if (state) {
      state.personaOverride = personaId
    }
    this.sessionStore?.setSessionPersona(sessionId, personaId)
  }
}
