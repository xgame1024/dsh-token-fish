import fs from 'node:fs'
import path from 'node:path'
import { discoverBundles } from '../bundles/discovery.js'
import { fnv1a32, safeReadTextSync } from '../core/fs-utils.js'
import { getLocaleText } from '../core/locale.js'
import { canonicalizePath, deriveRepoId, isPathInside, normalizeForCompare, PACKAGE_ROOT } from '../core/paths.js'
import { estimateTokens } from '../core/tokens.js'
import { discoverRules } from '../rules/discovery.js'
import { projectRules, renderRuleBodies, renderRuleIndex } from '../rules/projection.js'

const PLACEHOLDER_RE = /\{\{(language|persona|rules\.bodies|rules\.index)\}\}/g

export class PromptAssembler {
  constructor({ dataRoot, configManager, logger = null }) {
    this.dataRoot = dataRoot
    this.configManager = configManager
    this.logger = logger
    this.cache = new Map() // cacheKey -> { text, hash, blockHashes, bytes }
  }

  resolveTemplate() {
    const templateFile = 'default.md'
    const promptsDir = canonicalizePath(path.join(this.dataRoot, 'prompts'))
    const canonicalDataRoot = canonicalizePath(this.dataRoot)
    const userPath = path.join(promptsDir, templateFile)
    if (isPathInside(promptsDir, canonicalDataRoot) && fs.existsSync(userPath)) {
      const canonicalUserPath = canonicalizePath(userPath)
      if (isPathInside(canonicalUserPath, promptsDir)) {
        const text = safeReadTextSync(canonicalUserPath)
        if (text !== null) return { path: canonicalUserPath, text, overridden: true }
      }
    }
    const builtinPath = path.join(PACKAGE_ROOT, 'prompts', templateFile)
    const text = safeReadTextSync(builtinPath) ?? '{{language}}\n\n{{persona}}\n\n{{rules.bodies}}\n\n{{rules.index}}\n'
    return { path: canonicalizePath(builtinPath), text, overridden: false }
  }

  listPersonas() {
    const map = new Map()
    const scanDir = (dir, allowedRoot, source) => {
      if (!fs.existsSync(dir)) return
      const canonicalDir = canonicalizePath(dir)
      if (!isPathInside(canonicalDir, canonicalizePath(allowedRoot))) return
      try {
        for (const ent of fs.readdirSync(canonicalDir, { withFileTypes: true })) {
          if (!ent.isFile() || !ent.name.toLowerCase().endsWith('.md')) continue
          const canonicalFile = canonicalizePath(path.join(canonicalDir, ent.name))
          if (!isPathInside(canonicalFile, canonicalDir)) continue
          const id = ent.name.replace(/\.md$/i, '')
          if (!map.has(id)) {
            map.set(id, { id, source, path: canonicalFile })
          }
        }
      } catch {
        // ignore
      }
    }

    scanDir(path.join(this.dataRoot, 'personas'), this.dataRoot, 'user')
    scanDir(path.join(PACKAGE_ROOT, 'personas'), PACKAGE_ROOT, 'builtin')
    map.set('none', { id: 'none', source: 'builtin', path: null })
    return Array.from(map.values()).sort((a, b) => a.id.localeCompare(b.id))
  }

  resolvePersona(personaId) {
    const id = String(personaId || 'none').trim()
    if (!id || id === 'none') {
      return { id: 'none', path: null, text: '', found: true }
    }
    if (!/^[a-zA-Z0-9._-]+$/.test(id) || id === '.' || id === '..') {
      return { id, path: null, text: '', found: false }
    }

    const findPersonaInDir = dir => {
      const exactPath = path.join(dir, `${id}.md`)
      if (isPathInside(exactPath, dir) && fs.existsSync(exactPath)) {
        return exactPath
      }
      if (!fs.existsSync(dir)) return null
      try {
        const targetLower = `${id.toLowerCase()}.md`
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          if (!ent.isFile()) continue
          if (ent.name.toLowerCase() === targetLower) {
            const matchedPath = path.join(dir, ent.name)
            if (isPathInside(matchedPath, dir)) return matchedPath
          }
        }
      } catch {
        // ignore
      }
      return null
    }

    const userDir = path.join(this.dataRoot, 'personas')
    const userPath = findPersonaInDir(userDir)
    if (userPath) {
      const text = safeReadTextSync(userPath) ?? ''
      return { id, path: canonicalizePath(userPath), text: text.trim(), found: true }
    }

    const builtinDir = path.join(PACKAGE_ROOT, 'personas')
    const builtinPath = findPersonaInDir(builtinDir)
    if (builtinPath) {
      const text = safeReadTextSync(builtinPath) ?? ''
      return { id, path: canonicalizePath(builtinPath), text: text.trim(), found: true }
    }

    return { id, path: null, text: '', found: false }
  }

  /**
   * Assemble static system prompt without any per-step or per-session dynamic strings
   * (strictly no sessionId, brainDir, timestamps) to maximize Prompt Cache prefix hits.
   */
  assemble({ cwd, repoId, isSubagent = false, personaOverride, cacheKey } = {}) {
    const effectiveCwd = canonicalizePath(cwd || process.cwd())
    const effectiveRepoId = repoId || deriveRepoId(effectiveCwd)
    const config = this.configManager.getConfig()
    const diagnostics = this.configManager.getDiagnostics()

    const { all: allBundles, enabled: enabledBundles } = discoverBundles({
      cwd: effectiveCwd,
      dataRoot: this.dataRoot,
      config,
      logger: this.logger,
    })

    const rawDiscoveredRules = discoverRules({
      cwd: effectiveCwd,
      dataRoot: this.dataRoot,
      repoId: effectiveRepoId,
      enabledBundles,
    })
    // Auto-slim subagent prompt inside the single `token-fish` preset:
    // - drop persona (`none`)
    // - demote user/bundle always_on rules to model_decision index (keep builtin + workspace/project inlined)
    // - cap rules budget at 6,000 tokens to keep subagent cold-start lean
    const discoveredRules = isSubagent
      ? rawDiscoveredRules.map(r => (r.trigger === 'always_on' && (r.tier === 'user' || r.tier === 'bundle')
        ? { ...r, trigger: 'model_decision' }
        : r))
      : rawDiscoveredRules
    const effectiveConfig = isSubagent
      ? {
        ...config,
        rulesBudget: Math.min(config.rulesBudget, 6000),
        _ignoreAlwaysOnTiers: ['user', 'bundle'],
      }
      : config
    const projection = projectRules(discoveredRules, effectiveConfig)

    const templateInfo = this.resolveTemplate()
    const activePersonaId = isSubagent
      ? 'none'
      : (personaOverride || config.persona || 'fish')
    const personaInfo = this.resolvePersona(activePersonaId)

    const blocks = {
      language: getLocaleText(config.responseLanguage, 'languageDirective'),
      persona: personaInfo.text,
      'rules.bodies': renderRuleBodies(projection),
      'rules.index': renderRuleIndex(projection),
    }

    const rawRendered = templateInfo.text
      .replace(PLACEHOLDER_RE, (_, key) => blocks[key] ?? '')
      .replace(/\n{3,}/g, '\n\n')
      .trim()

    const blockHashes = {
      template: fnv1a32(templateInfo.text),
      language: fnv1a32(blocks.language),
      persona: fnv1a32(blocks.persona),
      rulesBodies: fnv1a32(blocks['rules.bodies']),
      rulesIndex: fnv1a32(blocks['rules.index']),
    }
    const hash = fnv1a32(rawRendered)
    const bytes = Buffer.byteLength(rawRendered, 'utf8')
    const tokens = estimateTokens(rawRendered)

    const key = cacheKey || `${effectiveRepoId}:${normalizeForCompare(effectiveCwd)}:${isSubagent ? 'sub' : 'root'}:${activePersonaId}`
    const prev = this.cache.get(key)
    let text = rawRendered
    let cacheHit = false
    let changedBlocks = []

    if (prev && prev.hash === hash && prev.text === rawRendered) {
      text = prev.text // Reuse exact string instance
      cacheHit = true
    } else {
      if (prev) {
        for (const [k, v] of Object.entries(blockHashes)) {
          if (prev.blockHashes[k] !== v) changedBlocks.push(k)
        }
        this.logger?.debug?.(
          `[token-fish] System prompt updated (${prev.hash} -> ${hash}); changed blocks: ${changedBlocks.join(', ') || 'layout'}`,
        )
      }
      this.cache.set(key, { text, hash, blockHashes, bytes, tokens })
    }

    const overBudget = bytes > config.budget
    if (overBudget && !cacheHit) {
      this.logger?.warn?.(
        `[token-fish] System prompt size (${bytes} bytes) exceeds configured budget (${config.budget} bytes).`,
      )
    }

    return {
      text,
      hash,
      bytes,
      tokens,
      budget: config.budget,
      overBudget,
      cacheHit,
      changedBlocks,
      template: templateInfo,
      persona: personaInfo,
      config,
      configDiagnostics: diagnostics,
      bundles: { all: allBundles, enabled: enabledBundles },
      projection,
    }
  }

  inspect({ cwd, repoId, isSubagent = false, personaOverride, show = 'summary' } = {}) {
    const res = this.assemble({ cwd, repoId, isSubagent, personaOverride })
    if (show === 'template') {
      return {
        show: 'template',
        templatePath: res.template.path,
        overridden: res.template.overridden,
        content: res.template.text,
      }
    }
    if (show === 'rendered') {
      return {
        show: 'rendered',
        hash: res.hash,
        bytes: res.bytes,
        tokens: res.tokens,
        content: res.text,
      }
    }

    const { projection } = res
    return {
      show: 'summary',
      hash: res.hash,
      bytes: res.bytes,
      tokens: res.tokens,
      budget: res.budget,
      overBudget: res.overBudget,
      config: {
        path: res.configDiagnostics.path,
        valid: res.configDiagnostics.valid,
        lastError: res.configDiagnostics.lastError,
        responseLanguage: res.config.responseLanguage,
        persona: res.persona.id,
        personaFound: res.persona.found,
        gitGate: res.config.gitGate,
        rulesBudget: res.config.rulesBudget,
      },
      template: {
        path: res.template.path,
        overridden: res.template.overridden,
      },
      bundles: res.bundles.all.map(b => ({
        id: b.id,
        name: b.name,
        source: b.source,
        enabled: b.enabled,
      })),
      rules: {
        rulesBudgetUnit: projection.rulesBudgetUnit,
        nonBuiltinTokensUsed: projection.nonBuiltinTokensUsed,
        rulesBudget: projection.rulesBudget,
        builtinTokens: projection.builtinTokens,
        nonBuiltinBytesUsed: projection.nonBuiltinBytesUsed,
        builtinBytes: projection.builtinBytes,
        inlined: projection.inlined.map(r => ({
          id: r.id,
          tier: r.tier,
          tokens: r.tokens,
          bytes: r.bytes,
          truncated: r.truncated,
          isBuiltin: r.isBuiltin,
        })),
        demoted: projection.demoted.map(r => ({
          id: r.id,
          tier: r.tier,
          tokens: r.tokens,
          bytes: r.bytes,
          path: r.filePath,
        })),
        onDemand: projection.onDemand.map(r => ({
          id: r.id,
          tier: r.tier,
          path: r.filePath,
        })),
        glob: projection.globRules.map(r => ({
          id: r.id,
          tier: r.tier,
          globs: r.globs,
        })),
        manual: projection.manual.map(r => r.id),
        disabled: projection.disabled.map(r => r.id),
      },
    }
  }
}
