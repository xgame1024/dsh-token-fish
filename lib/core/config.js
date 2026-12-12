import fs from 'node:fs'
import path from 'node:path'
import {
  atomicWriteJsonSync,
  ensureDirSync,
  safeReadJsonSync,
  statSignatureSync,
} from './fs-utils.js'
import { DEFAULT_RULES_BUDGET_TOKENS } from './tokens.js'
import {
  DEFAULT_EXPLORE_OUTPUT_MAX_CHARS,
  DEFAULT_PTC_OUTPUT_MAX_CHARS,
  DEFAULT_READ_OUTPUT_MAX_CHARS,
  DEFAULT_TOOL_OUTPUT_MAX_CHARS,
} from '../hooks/output-spill.js'

export const DEFAULT_CONFIG = Object.freeze({
  responseLanguage: 'zh',
  persona: 'fish',
  budget: 120000,
  rulesBudget: DEFAULT_RULES_BUDGET_TOKENS,
  toolOutputMaxChars: DEFAULT_TOOL_OUTPUT_MAX_CHARS,
  readOutputMaxChars: DEFAULT_READ_OUTPUT_MAX_CHARS,
  ptcOutputMaxChars: DEFAULT_PTC_OUTPUT_MAX_CHARS,
  exploreOutputMaxChars: DEFAULT_EXPLORE_OUTPUT_MAX_CHARS,
  exploreEnabled: true,
  explorePreset: 'token-fish-search',
  exploreTimeoutMs: 180000,
  autoLearn: true,
  autoLearnMinToolCalls: 35,
  autoLearnMaxPerSession: 1,
  disableRules: [],
  alwaysOnRules: [],
  bundles: {},
  gitGate: true,
  extraSecretPatterns: [],
  promptPassthroughSections: ['tools:ptc-only', 'tools:sdk'],
})

function cloneDefaultConfig() {
  return {
    responseLanguage: DEFAULT_CONFIG.responseLanguage,
    persona: DEFAULT_CONFIG.persona,
    budget: DEFAULT_CONFIG.budget,
    rulesBudget: DEFAULT_CONFIG.rulesBudget,
    toolOutputMaxChars: DEFAULT_CONFIG.toolOutputMaxChars,
    readOutputMaxChars: DEFAULT_CONFIG.readOutputMaxChars,
    ptcOutputMaxChars: DEFAULT_CONFIG.ptcOutputMaxChars,
    exploreOutputMaxChars: DEFAULT_CONFIG.exploreOutputMaxChars,
    exploreEnabled: DEFAULT_CONFIG.exploreEnabled,
    explorePreset: DEFAULT_CONFIG.explorePreset,
    exploreTimeoutMs: DEFAULT_CONFIG.exploreTimeoutMs,
    autoLearn: DEFAULT_CONFIG.autoLearn,
    autoLearnMinToolCalls: DEFAULT_CONFIG.autoLearnMinToolCalls,
    autoLearnMaxPerSession: DEFAULT_CONFIG.autoLearnMaxPerSession,
    disableRules: [],
    alwaysOnRules: [],
    bundles: {},
    gitGate: DEFAULT_CONFIG.gitGate,
    extraSecretPatterns: [],
    promptPassthroughSections: [...DEFAULT_CONFIG.promptPassthroughSections],
  }
}

export function normalizeConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('config.json root must be a JSON object')
  }

  const out = cloneDefaultConfig()

  if (raw.responseLanguage === 'en' || raw.responseLanguage === 'zh') {
    out.responseLanguage = raw.responseLanguage
  } else if (raw.responseLanguage !== undefined) {
    throw new Error(`Invalid responseLanguage: ${String(raw.responseLanguage)} (expected "zh" or "en")`)
  }

  if (typeof raw.persona === 'string' && raw.persona.trim()) {
    out.persona = raw.persona.trim()
  }

  if (typeof raw.budget === 'number' && Number.isFinite(raw.budget) && raw.budget > 0) {
    out.budget = Math.floor(raw.budget)
  }

  if (typeof raw.rulesBudget === 'number' && Number.isFinite(raw.rulesBudget) && raw.rulesBudget >= 0) {
    out.rulesBudget = Math.floor(raw.rulesBudget)
  }

  if (typeof raw.toolOutputMaxChars === 'number' && Number.isFinite(raw.toolOutputMaxChars) && raw.toolOutputMaxChars >= 0) {
    out.toolOutputMaxChars = Math.floor(raw.toolOutputMaxChars)
  }

  if (typeof raw.readOutputMaxChars === 'number' && Number.isFinite(raw.readOutputMaxChars) && raw.readOutputMaxChars >= 0) {
    out.readOutputMaxChars = Math.floor(raw.readOutputMaxChars)
  }

  if (typeof raw.ptcOutputMaxChars === 'number' && Number.isFinite(raw.ptcOutputMaxChars) && raw.ptcOutputMaxChars >= 0) {
    out.ptcOutputMaxChars = Math.floor(raw.ptcOutputMaxChars)
  }

  if (typeof raw.exploreOutputMaxChars === 'number' && Number.isFinite(raw.exploreOutputMaxChars) && raw.exploreOutputMaxChars >= 0) {
    out.exploreOutputMaxChars = Math.floor(raw.exploreOutputMaxChars)
  }

  if (typeof raw.exploreEnabled === 'boolean') {
    out.exploreEnabled = raw.exploreEnabled
  }

  if (typeof raw.explorePreset === 'string' && raw.explorePreset.trim()) {
    out.explorePreset = raw.explorePreset.trim()
  }

  if (typeof raw.exploreTimeoutMs === 'number' && Number.isFinite(raw.exploreTimeoutMs) && raw.exploreTimeoutMs >= 1000) {
    out.exploreTimeoutMs = Math.floor(raw.exploreTimeoutMs)
  }

  if (typeof raw.autoLearn === 'boolean') {
    out.autoLearn = raw.autoLearn
  }

  if (typeof raw.autoLearnMinToolCalls === 'number' && Number.isFinite(raw.autoLearnMinToolCalls) && raw.autoLearnMinToolCalls >= 1) {
    out.autoLearnMinToolCalls = Math.floor(raw.autoLearnMinToolCalls)
  }

  if (typeof raw.autoLearnMaxPerSession === 'number' && Number.isFinite(raw.autoLearnMaxPerSession) && raw.autoLearnMaxPerSession >= 0) {
    out.autoLearnMaxPerSession = Math.floor(raw.autoLearnMaxPerSession)
  }

  if (Array.isArray(raw.disableRules)) {
    out.disableRules = raw.disableRules.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim())
  }

  if (Array.isArray(raw.alwaysOnRules)) {
    out.alwaysOnRules = raw.alwaysOnRules.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim())
  }

  if (raw.bundles && typeof raw.bundles === 'object' && !Array.isArray(raw.bundles)) {
    const cleanBundles = {}
    for (const [k, v] of Object.entries(raw.bundles)) {
      if (typeof v === 'boolean') cleanBundles[k] = v
    }
    out.bundles = cleanBundles
  }

  if (typeof raw.gitGate === 'boolean') {
    out.gitGate = raw.gitGate
  }

  if (Array.isArray(raw.extraSecretPatterns)) {
    out.extraSecretPatterns = raw.extraSecretPatterns.filter(x => typeof x === 'string' && x.trim())
  }

  if (Array.isArray(raw.promptPassthroughSections)) {
    out.promptPassthroughSections = [...new Set(
      raw.promptPassthroughSections.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()),
    )]
  }

  return out
}

export class ConfigManager {
  constructor(dataRoot, logger = null) {
    this.dataRoot = dataRoot
    this.logger = logger
    this.configPath = path.join(dataRoot, 'config.json')
    this.lastSig = undefined
    this._lastWarnedSig = undefined
    this.current = cloneDefaultConfig()
    this.valid = true
    this.lastError = null
    this.loadedAt = null
  }

  ensureBootstrap() {
    ensureDirSync(this.dataRoot)
    if (!fs.existsSync(this.configPath)) {
      const seed = {
        responseLanguage: DEFAULT_CONFIG.responseLanguage,
        persona: DEFAULT_CONFIG.persona,
        budget: DEFAULT_CONFIG.budget,
        rulesBudget: DEFAULT_CONFIG.rulesBudget,
        toolOutputMaxChars: DEFAULT_CONFIG.toolOutputMaxChars,
        readOutputMaxChars: DEFAULT_CONFIG.readOutputMaxChars,
        ptcOutputMaxChars: DEFAULT_CONFIG.ptcOutputMaxChars,
        exploreOutputMaxChars: DEFAULT_CONFIG.exploreOutputMaxChars,
        exploreEnabled: DEFAULT_CONFIG.exploreEnabled,
        explorePreset: DEFAULT_CONFIG.explorePreset,
        exploreTimeoutMs: DEFAULT_CONFIG.exploreTimeoutMs,
        autoLearn: DEFAULT_CONFIG.autoLearn,
        autoLearnMinToolCalls: DEFAULT_CONFIG.autoLearnMinToolCalls,
        autoLearnMaxPerSession: DEFAULT_CONFIG.autoLearnMaxPerSession,
        disableRules: [],
        alwaysOnRules: [],
        bundles: {},
        gitGate: DEFAULT_CONFIG.gitGate,
        promptPassthroughSections: [...DEFAULT_CONFIG.promptPassthroughSections],
      }
      atomicWriteJsonSync(this.configPath, seed)
    }
    return this.getConfig()
  }

  getConfig() {
    const sig = statSignatureSync(this.configPath)
    if (sig === this.lastSig && this.loadedAt !== null) {
      return this.current
    }

    if (sig === null) {
      this.lastSig = null
      this._lastWarnedSig = undefined
      this.current = cloneDefaultConfig()
      this.valid = true
      this.lastError = null
      this.loadedAt = Date.now()
      return this.current
    }

    const res = safeReadJsonSync(this.configPath)
    if (!res.ok) {
      // Do not cache `lastSig` on read/parse failure so transient locks or fixes reload immediately;
      // deduplicate repeated warnings for the exact same stat signature.
      const msg = `Failed to parse ${this.configPath}: ${res.error?.message || String(res.error)}. Falling back to last valid config.`
      this.valid = false
      this.lastError = msg
      this.loadedAt = Date.now()
      if (this._lastWarnedSig !== sig) {
        this._lastWarnedSig = sig
        this.logger?.warn?.(msg)
      }
      return this.current
    }

    try {
      this.current = normalizeConfig(res.data)
      this.lastSig = sig
      this._lastWarnedSig = undefined
      this.valid = true
      this.lastError = null
      this.loadedAt = Date.now()
    } catch (err) {
      const msg = `Invalid config in ${this.configPath}: ${err?.message || String(err)}. Falling back to last valid config.`
      this.valid = false
      this.lastError = msg
      this.loadedAt = Date.now()
      if (this._lastWarnedSig !== sig) {
        this._lastWarnedSig = sig
        this.logger?.warn?.(msg)
      }
    }
    return this.current
  }

  getDiagnostics() {
    const config = this.getConfig()
    return {
      path: this.configPath,
      valid: this.valid,
      lastError: this.lastError,
      loadedAt: this.loadedAt,
      config,
    }
  }
}

export class SessionStore {
  constructor(dataRoot, logger = null) {
    this.dataRoot = dataRoot
    this.logger = logger
    this.filePath = path.join(dataRoot, 'sessions.json')
    this.lastSig = undefined
    this.cache = { personas: {} }
  }

  _load() {
    const sig = statSignatureSync(this.filePath)
    if (sig === this.lastSig) return { ok: true, data: this.cache }
    if (sig === null) {
      this.lastSig = null
      this.cache = { personas: {} }
      return { ok: true, data: this.cache }
    }
    const res = safeReadJsonSync(this.filePath)
    if (res.ok && res.data && typeof res.data === 'object' && !Array.isArray(res.data)) {
      const personas = res.data.personas && typeof res.data.personas === 'object'
        ? { ...res.data.personas }
        : {}
      this.cache = { personas }
      this.lastSig = sig
      return { ok: true, data: this.cache }
    }
    // Do not advance `lastSig` on read/parse error; signal failure so callers never overwrite disk with stale cache
    this.logger?.warn?.(
      `Failed to read ${this.filePath}: ${res.error?.message || res.error || 'invalid JSON object'}`,
    )
    return { ok: false, data: this.cache }
  }

  getSessionPersona(sessionId) {
    if (!sessionId) return undefined
    const { data } = this._load()
    const val = data.personas[sessionId]
    return typeof val === 'string' && val.trim() ? val.trim() : undefined
  }

  setSessionPersona(sessionId, personaId) {
    if (!sessionId) return false
    const loaded = this._load()
    if (!loaded.ok) {
      this.logger?.warn?.(
        `Refused to write ${this.filePath} for session "${sessionId}" because existing store could not be read safely.`,
      )
      return false
    }
    const next = {
      personas: {
        ...loaded.data.personas,
        [sessionId]: personaId,
      },
    }
    atomicWriteJsonSync(this.filePath, next)
    this.cache = next
    this.lastSig = statSignatureSync(this.filePath)
    return true
  }
}
