import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { discoverBundles } from '../bundles/discovery.js'
import { locateSessionTranscript } from '../brain/transcript.js'
import { statSignatureSync } from '../core/fs-utils.js'
import { findWorkspaceDotDirs, normalizeForCompare } from '../core/paths.js'
import { discoverRules } from '../rules/discovery.js'
import { projectRules } from '../rules/projection.js'
import {
  checkArtifactReviewGate,
  checkDataRootPreToolUse,
  extractTargetPath,
  FILE_ACCESS_TOOLS,
  handleDataRootPostToolUse,
} from './data-root-guard.js'
import {
  loadMergedHooks,
  runPostToolUseHooks,
  runPreToolUseHooks,
  runSessionStartHooks,
  runStopHooks,
} from './external-runner.js'
import { evaluateGitGate } from './git-gate.js'
import { matchUnactivatedGlobRules } from './glob-rules.js'
import { applyToolOutputSpillGuard } from './output-spill.js'

function steerNotice(agent, text, summary) {
  if (!agent?.steer || !text) return
  agent.steer({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'token-fish:hook',
      form: 'notice',
      summary: summary || 'Token Fish Notice',
    },
  })
}

function extractMessageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map(b => (typeof b === 'string' ? b : (typeof b?.text === 'string' ? b.text : '')))
    .filter(Boolean)
    .join('\n')
}

function normalizeContentBlocks(content) {
  if (Array.isArray(content)) return [...content]
  if (typeof content === 'string' && content.length > 0) return [{ type: 'text', text: content }]
  return []
}

function appendProjectMemoryLines(lines, projectMemoryIndex) {
  if (Array.isArray(projectMemoryIndex) && projectMemoryIndex.length > 0) {
    lines.push('- Project memories (check via `memory` with `action: "get"` and `id` before deep re-investigation):')
    for (const item of projectMemoryIndex) {
      lines.push(`  - \`${item.id}\` (${item.kind}): ${item.title}`)
    }
  }
}

export function buildSessionStartText(state) {
  if (!state) return ''
  if (state.isSubagent) {
    const lines = [
      '[Token Fish Session Context — Subagent]',
      `- Shared scratch directory: \`${state.scratchDir}\``,
      '- Boundary: Under `<dataRoot>`, subagents may only write inside the shared `scratch/` directory above; all other `<dataRoot>` paths are read-only.',
    ]
    appendProjectMemoryLines(lines, state.projectMemoryIndex)
    return lines.join('\n')
  }

  const lines = [
    '[Token Fish Session Context]',
    `- Brain artifacts directory: \`${state.brainDir}\``,
    `- Session scratch directory: \`${state.scratchDir}\``,
    '- Artifacts: Write substantial plans/reports as `<brainDir>/*.md` using native `write`/`edit` with YAML frontmatter (`summary`, `userFacing`, `requestFeedback`). Keep temporary scripts/logs in `scratch/`.',
  ]
  appendProjectMemoryLines(lines, state.projectMemoryIndex)
  return lines.join('\n')
}

function isAbortedOrErrorReason(reason) {
  if (!reason) return false
  const kind = typeof reason === 'string'
    ? reason.toLowerCase()
    : String(reason.kind || reason.type || '').toLowerCase()
  return (
    kind.includes('cancel') ||
    kind.includes('abort') ||
    kind.includes('error') ||
    kind.includes('interrupt')
  )
}

function isNestedPtcCall(exec) {
  if (!exec || typeof exec !== 'object') return false
  if (exec.parent || exec.parentCallId) return true
  const cid = String(exec.callId || exec.id || '')
  return /:ptc:\d+$/i.test(cid)
}

export function buildAutoLearnPrompt(turnToolCalls) {
  return [
    `[Token Fish Auto-Learn] This turn used ${turnToolCalls} tool calls.`,
    'If you uncovered reusable cross-session project facts, architecture details, or tricky pitfalls, make ONE concise `memory` call (`action: "save"`, `scope: "project"`, `kind: "reference"` or `"fact"`, `source: "inferred"`, updating an existing similar `id` when applicable).',
    'Do NOT call `transcript_read` and do NOT modify rules or skills. If nothing is worth persisting, reply briefly that no memory update is needed and finish.',
  ].join(' ')
}

export class HookBus {
  constructor({
    dshHome,
    dataRoot,
    configManager,
    sessionStates,
    skillsProvider,
    gitSnapshot,
    scopeOf,
    gitGateTools,
    logger = null,
  }) {
    this.dshHome = dshHome
    this.dataRoot = dataRoot
    this.configManager = configManager
    this.sessionStates = sessionStates
    this.skillsProvider = skillsProvider
    this.gitSnapshot = gitSnapshot
    this.scopeOf = scopeOf
    this.gitGateTools = new Set(gitGateTools || ['pwsh', 'bash', 'terminal_send'])
    this.logger = logger
    this._abortController = new AbortController()
    this._hooksCache = new Map() // key -> { signature, enabledBundles, hooks }
    this._globRulesCache = new Map() // key -> { signature, globRules }
  }

  invalidateCaches() {
    this._hooksCache.clear()
    this._globRulesCache.clear()
  }

  dispose() {
    try { this._abortController.abort() } catch { /* ignore */ }
    this._abortController = new AbortController()
    this.invalidateCaches()
  }

  _dirTreeSignature(dirPath, maxDepth = 2) {
    if (!dirPath) return 'null'
    const parts = []
    const walk = (cur, depth) => {
      const sig = statSignatureSync(cur)
      if (!sig) return
      parts.push(`${cur}=${sig}`)
      if (depth >= maxDepth) return
      let entries
      try {
        entries = fs.readdirSync(cur, { withFileTypes: true })
      } catch {
        return
      }
      entries.sort((a, b) => a.name.localeCompare(b.name))
      for (const ent of entries) {
        if (ent.name.startsWith('.')) continue
        const full = path.join(cur, ent.name)
        if (ent.isDirectory()) {
          walk(full, depth + 1)
        } else if (ent.isFile()) {
          parts.push(`${full}=${statSignatureSync(full)}`)
        }
      }
    }
    walk(dirPath, 0)
    return parts.join('|')
  }

  _computeHooksSignature(cwd, config) {
    const parts = [
      JSON.stringify(config?.bundles || {}),
      `rootHooks=${statSignatureSync(path.join(this.dataRoot, 'hooks.json'))}`,
      `pluginsJson=${statSignatureSync(path.join(this.dataRoot, 'plugins.json'))}`,
      `bundles=${this._dirTreeSignature(path.join(this.dataRoot, 'bundles'), 2)}`,
    ]
    if (cwd) {
      const { dotDirs } = findWorkspaceDotDirs(cwd)
      for (const entry of dotDirs) {
        parts.push(`wsHooks=${entry.dotDir}:${statSignatureSync(path.join(entry.dotDir, 'hooks.json'))}`)
        parts.push(`wsPlugins=${this._dirTreeSignature(path.join(entry.dotDir, 'plugins'), 2)}`)
      }
    }
    return parts.join(';')
  }

  _computeGlobRulesSignature(cwd, repoId, config, enabledBundles) {
    const parts = [
      JSON.stringify({
        rulesBudget: config?.rulesBudget,
        disableRules: config?.disableRules || [],
        alwaysOnRules: config?.alwaysOnRules || [],
      }),
      `projRules=${repoId ? this._dirTreeSignature(path.join(this.dataRoot, 'rules', 'projects', repoId), 3) : ''}`,
      `userRules=${this._dirTreeSignature(path.join(this.dataRoot, 'rules', 'user'), 3)}`,
    ]
    if (cwd) {
      const { dotDirs } = findWorkspaceDotDirs(cwd)
      for (const entry of dotDirs) {
        parts.push(`wsRules=${this._dirTreeSignature(path.join(entry.dotDir, 'rules'), 3)}`)
      }
    }
    for (const bundle of enabledBundles || []) {
      if (bundle.rulesDir) {
        parts.push(`bundleRules=${bundle.id}:${this._dirTreeSignature(bundle.rulesDir, 3)}`)
      }
    }
    return parts.join(';')
  }

  _getScope(agent) {
    if (!agent?.ctx) return null
    return typeof this.scopeOf === 'function' ? this.scopeOf(agent.ctx) : agent.ctx
  }

  _resolveTranscriptPath(state) {
    if (!state?.sessionId) return ''
    if (state.cachedTranscriptPath && fs.existsSync(state.cachedTranscriptPath)) {
      return state.cachedTranscriptPath
    }
    const found = locateSessionTranscript(this.dshHome, state.sessionId) || ''
    if (found) state.cachedTranscriptPath = found
    return found
  }

  _buildCommonPayload(state) {
    const transcriptPath = this._resolveTranscriptPath(state)
    return {
      conversationId: state?.sessionId || '',
      workspacePaths: state?.cwd ? [state.cwd] : [],
      transcriptPath,
      artifactDirectoryPath: state?.brainDir || '',
      modelName: state?.modelName || '',
      lastUserInput: state?.lastUserInput || '',
      cwd: state?.cwd || process.cwd(),
    }
  }

  _loadExternalHooks(state, config) {
    const cwd = state?.cwd || process.cwd()
    const key = normalizeForCompare(cwd)
    const signature = this._computeHooksSignature(cwd, config)
    const cached = this._hooksCache.get(key)
    if (cached && cached.signature === signature) {
      return { enabledBundles: cached.enabledBundles, hooks: cached.hooks }
    }

    const { enabled } = discoverBundles({
      cwd,
      dataRoot: this.dataRoot,
      config,
      logger: this.logger,
    })
    const hooks = loadMergedHooks({
      dataRoot: this.dataRoot,
      cwd,
      enabledBundles: enabled,
      logger: this.logger,
    })
    if (this._hooksCache.size > 64) this._hooksCache.clear()
    this._hooksCache.set(key, { signature, enabledBundles: enabled, hooks })
    return { enabledBundles: enabled, hooks }
  }

  _getGlobRules(state, config, enabledBundles) {
    const cwd = state.cwd
    const key = `${normalizeForCompare(cwd)}:${state.repoId || ''}`
    const signature = this._computeGlobRulesSignature(cwd, state.repoId, config, enabledBundles)
    const cached = this._globRulesCache.get(key)
    if (cached && cached.signature === signature) {
      return cached.globRules
    }

    const discovered = discoverRules({
      cwd,
      dataRoot: this.dataRoot,
      repoId: state.repoId,
      enabledBundles,
    })
    const { globRules } = projectRules(discovered, config)
    if (this._globRulesCache.size > 64) this._globRulesCache.clear()
    this._globRulesCache.set(key, { signature, globRules })
    return globRules
  }

  async onAgentCreated({ agent } = {}) {
    if (!agent) return
    const scope = this._getScope(agent)
    const state = this.sessionStates.bind(scope, agent)

    // Passive delivery: NEVER call agent.steer() on agent/created while the session is idle,
    // because DSH treats steer() as an execution request that immediately wakes a new session.
    // Brain/scratch paths and external SessionStart hook outputs are delivered via
    // ctx.systemPrompt.context when the user actually starts a turn.
    // If the host renders the first turn's context before async SessionStart hooks finish,
    // we detect `state.sessionStartRendered` and deliver the late texts via steerNotice so
    // the first turn never silently loses SessionStart hook output.
    const config = this.configManager.getConfig()
    const { hooks } = this._loadExternalHooks(state, config)
    if (hooks.length > 0) {
      const hookRun = runSessionStartHooks({
        hooks,
        commonPayload: this._buildCommonPayload(state),
        logger: this.logger,
        signal: this._abortController.signal,
      })
        .then(({ injectedTexts }) => {
          if (injectedTexts.length > 0) {
            state.sessionStartHookTexts = [...injectedTexts]
            if (state.sessionStartRendered && !state.sessionStartLateDelivered) {
              state.sessionStartLateDelivered = true
              steerNotice(agent, injectedTexts.join('\n\n'), 'SessionStart Hook')
            }
          }
        })
        .catch(err => {
          this.logger?.warn?.(`[token-fish] SessionStart hook error: ${err?.message || err}`)
        })
        .finally(() => {
          if (state.sessionStartHookPromise === hookRun) {
            state.sessionStartHookPromise = null
          }
        })
      state.sessionStartHookPromise = hookRun
      await hookRun
    }
  }

  onInboxInserted({ agent, message } = {}) {
    if (!agent) return
    if (message?.source?.kind === 'token-fish:hook') return
    if (message?.role && message.role !== 'user') return
    const scope = this._getScope(agent)
    const state = this.sessionStates.resolve(scope, agent)
    if (!state) return
    const text = extractMessageText(message).trim()
    if (text) {
      state.lastUserInput = text
    }
    state.stopContinuationUsed = false
    state.turnToolCalls = 0
    state.turnMemorySaved = false
    state.autoLearnUsedThisTurn = false
  }

  async onPreToolExecute(exec, next) {
    const upstream = await next()
    if (upstream && upstream.kind !== 'allow') {
      return upstream
    }

    try {
      const agent = exec?.agent
      const scope = this._getScope(agent)
      const state = this.sessionStates.resolve(scope, agent)
      const config = this.configManager.getConfig()
      const toolName = exec?.name || exec?.tool?.name || ''
      const args = exec?.arguments && typeof exec.arguments === 'object' ? exec.arguments : {}

      // 1. Built-in Handler 1: <dataRoot> boundary guard (subagent isolation + secret redline)
      const guardDecision = checkDataRootPreToolUse({
        toolName,
        args,
        sessionState: state,
        dataRoot: this.dataRoot,
        extraSecretPatterns: config.extraSecretPatterns,
        lang: config.responseLanguage,
      })
      if (guardDecision.kind !== 'allow') {
        return guardDecision
      }

      // 2. Built-in Handler 2: Stateless Git destructive redline gate
      const gitDecision = evaluateGitGate({
        toolName,
        args,
        shellTools: this.gitGateTools,
        enabled: config.gitGate !== false,
      })
      if (gitDecision.kind !== 'allow') {
        return gitDecision
      }

      // 3. External PreToolUse hooks (hooks.json)
      // Note: DSH 0.3 deep-freezes `exec.arguments` before `tools/pre-execute` and does not
      // support pre-dispatch input rewriting, so we never mutate `exec.arguments`.
      const { enabledBundles, hooks } = this._loadExternalHooks(state, config)
      if (hooks.length > 0) {
        const ext = await runPreToolUseHooks({
          hooks,
          toolCall: { id: exec?.callId || exec?.id || '', name: toolName, args },
          commonPayload: this._buildCommonPayload(state),
          logger: this.logger,
          signal: this._abortController.signal,
        })

        if (ext.overwrittenArgs) {
          this.logger?.warn?.(
            `[token-fish] PreToolUse hook returned "overwrite" for "${toolName}", which is unsupported in DSH 0.3 (exec.arguments is frozen). Ignored.`,
          )
        }

        if (ext.decision && ext.decision.kind !== 'allow') {
          return ext.decision
        }
      }

      // 4. Built-in Handler 3: AGY trigger:glob rule first-match activation via agent.steer
      if (state && agent?.steer && FILE_ACCESS_TOOLS.has(toolName)) {
        const targetPath = extractTargetPath(args, state.cwd)
        if (targetPath) {
          const globRules = this._getGlobRules(state, config, enabledBundles)
          const newlyMatched = matchUnactivatedGlobRules({
            filePath: targetPath,
            cwd: state.cwd,
            globRules,
            activatedSet: state.activatedGlobRules,
          })
          for (const rule of newlyMatched) {
            steerNotice(
              agent,
              `[Activated Glob Rule: ${rule.name}] (${rule.filePath})\n\n${rule.body}`,
              `Activated glob rule: ${rule.name}`,
            )
          }
        }
      }

      return { kind: 'allow' }
    } catch (err) {
      this.logger?.warn?.(`[token-fish] tools/pre-execute handler error (fail-open): ${err?.message || err}`)
      return { kind: 'allow' }
    }
  }

  /**
   * Waterfall handler for `tools/post-execute` (DSH 0.3 immutable contract).
   * Returns a new `PostToolDecision` (`{ kind: 'accept', content }`) without ever
   * mutating frozen `result` or `result.content`.
   */
  async onPostToolExecute(exec, result, next) {
    const upstream = typeof next === 'function' ? await next() : { kind: 'accept' }
    if (upstream?.kind === 'block') {
      return upstream
    }

    try {
      const agent = exec?.agent
      const scope = this._getScope(agent)
      const state = this.sessionStates.resolve(scope, agent)
      const config = this.configManager.getConfig()
      const toolName = exec?.name || exec?.tool?.name || ''
      const args = exec?.arguments && typeof exec.arguments === 'object' ? exec.arguments : {}

      const baseContent = upstream?.content !== undefined
        ? normalizeContentBlocks(upstream.content)
        : normalizeContentBlocks(result?.content)
      let nextContent = baseContent
      let contentChanged = upstream?.content !== undefined

      // 1. External PostToolUse hooks (last overwriteResult wins)
      const { hooks } = this._loadExternalHooks(state, config)
      if (hooks.length > 0) {
        const errorText = result?.error
          ? String(result.error?.message || result.error)
          : (result?.isError ? 'tool error' : undefined)
        const ext = await runPostToolUseHooks({
          hooks,
          toolCall: { id: exec?.callId || exec?.id || '', name: toolName, args },
          error: errorText,
          commonPayload: this._buildCommonPayload(state),
          logger: this.logger,
          signal: this._abortController.signal,
        })
        if (ext.overwriteResult !== undefined) {
          nextContent = [{ type: 'text', text: ext.overwriteResult }]
          contentChanged = true
        }
      }

      // 2. Built-in real-time oversized tool output spill guard (zero prompt/tool-schema impact)
      const spill = applyToolOutputSpillGuard({
        toolName,
        args,
        callId: exec?.callId || exec?.id || '',
        contentBlocks: nextContent,
        sessionState: state,
        maxChars: config.toolOutputMaxChars,
        readMaxChars: config.readOutputMaxChars,
        ptcMaxChars: config.ptcOutputMaxChars,
        exploreMaxChars: config.exploreOutputMaxChars,
        logger: this.logger,
      })
      if (spill.changed) {
        nextContent = spill.content
        contentChanged = true
      }

      // 3. Built-in Artifact review gate (always preserved even if external hook or spill guard modified content)
      const gate = checkArtifactReviewGate({
        toolName,
        args,
        result,
        sessionState: state,
        dataRoot: this.dataRoot,
        lang: config.responseLanguage,
      })
      if (gate.appendNotice) {
        nextContent = [...nextContent, { type: 'text', text: gate.appendNotice }]
        contentChanged = true
      }

      if (!contentChanged) {
        return upstream || { kind: 'accept' }
      }

      return {
        kind: 'accept',
        content: nextContent,
        ...(upstream?.additionalContexts ? { additionalContexts: upstream.additionalContexts } : {}),
      }
    } catch (err) {
      this.logger?.warn?.(`[token-fish] tools/post-execute handler error: ${err?.message || err}`)
      return upstream || { kind: 'accept' }
    }
  }

  /**
   * Read-only observer for `tools/result` (receives deep-frozen `exec` and `result`).
   * Only triggers durable side effects (Git snapshot, skill registry invalidation).
   */
  onToolResult(exec, result) {
    const agent = exec?.agent
    const scope = this._getScope(agent)
    const state = this.sessionStates.resolve(scope, agent)
    const config = this.configManager.getConfig()
    const toolName = exec?.name || exec?.tool?.name || ''
    const args = exec?.arguments && typeof exec.arguments === 'object' ? exec.arguments : {}

    if (state) {
      // Count top-level tool calls only so one PTC `run_code` batch of nested reads
      // does not prematurely trigger Auto-Learn on a 1-step turn; still record `memory(save)`
      // whether invoked directly or from inside `run_code`.
      if (!isNestedPtcCall(exec)) {
        state.turnToolCalls = (state.turnToolCalls || 0) + 1
      }
      const isMemorySave =
        toolName === 'memory_save' ||
        (toolName === 'memory' && String(args?.action || '').trim().toLowerCase() === 'save')
      if (isMemorySave && !result?.isError && result?.ok !== false) {
        state.turnMemorySaved = true
      }
    }

    handleDataRootPostToolUse({
      toolName,
      args,
      result,
      sessionState: state,
      dataRoot: this.dataRoot,
      lang: config.responseLanguage,
      onSnapshot: () => {
        this.invalidateCaches()
        this.gitSnapshot?.enqueue?.(toolName)
      },
      onSkillsInvalidate: () => {
        this.invalidateCaches()
        this.skillsProvider?.invalidate?.()
      },
    })
  }

  async onTurnStopping({ agent, reason } = {}) {
    if (!agent) return
    const scope = this._getScope(agent)
    const state = this.sessionStates.resolve(scope, agent)
    if (!state) return

    const continuationActive = Boolean(state.stopContinuationUsed)

    const config = this.configManager.getConfig()
    const { hooks } = this._loadExternalHooks(state, config)
    if (hooks.length > 0) {
      const stopRes = await runStopHooks({
        hooks,
        commonPayload: this._buildCommonPayload(state),
        terminationReason: reason || 'NO_TOOL_CALL',
        continuationActive,
        logger: this.logger,
        signal: this._abortController.signal,
      })

      // Single-continue per user turn guard to prevent infinite Stop loops
      if (stopRes.shouldContinue && !continuationActive) {
        state.stopContinuationUsed = true
        steerNotice(agent, stopRes.reason, 'Stop hook continuation')
        return
      }
    }

    // Built-in high-signal single-step Auto-Learn (root session only, memory-only, bounded per session)
    const minCalls = typeof config.autoLearnMinToolCalls === 'number' && config.autoLearnMinToolCalls >= 1
      ? config.autoLearnMinToolCalls
      : 35
    const maxPerSession = typeof config.autoLearnMaxPerSession === 'number' && config.autoLearnMaxPerSession >= 0
      ? config.autoLearnMaxPerSession
      : 1
    if (
      !state.isSubagent &&
      config.autoLearn === true &&
      maxPerSession > 0 &&
      (state.autoLearnCount || 0) < maxPerSession &&
      !continuationActive &&
      !state.autoLearnUsedThisTurn &&
      !state.turnMemorySaved &&
      !isAbortedOrErrorReason(reason) &&
      (state.turnToolCalls || 0) >= minCalls
    ) {
      state.autoLearnUsedThisTurn = true
      state.autoLearnCount = (state.autoLearnCount || 0) + 1
      state.stopContinuationUsed = true
      steerNotice(agent, buildAutoLearnPrompt(state.turnToolCalls), 'Token Fish Auto-Learn')
    }
  }

  attach(ctx) {
    const disposers = [
      ctx.on('agent/created', payload =>
        Promise.resolve(this.onAgentCreated(payload)).catch(err => {
          this.logger?.warn?.(`[token-fish] agent/created handler error: ${err?.message || err}`)
        }),
      ),
      ctx.on('agent/inbox/inserted', payload => {
        try {
          this.onInboxInserted(payload)
        } catch (err) {
          this.logger?.warn?.(`[token-fish] agent/inbox/inserted handler error: ${err?.message || err}`)
        }
      }),
      ctx.on('tools/pre-execute', (exec, next) => this.onPreToolExecute(exec, next)),
      ctx.on('tools/post-execute', (exec, result, next) => this.onPostToolExecute(exec, result, next)),
      ctx.on('tools/result', (exec, result) => {
        try {
          this.onToolResult(exec, result)
        } catch (err) {
          this.logger?.warn?.(`[token-fish] tools/result handler error: ${err?.message || err}`)
        }
      }),
      ctx.on('agent/turn-stopping', payload =>
        Promise.resolve(this.onTurnStopping(payload)).catch(err => {
          this.logger?.warn?.(`[token-fish] agent/turn-stopping handler error: ${err?.message || err}`)
        }),
      ),
    ]

    return () => {
      this.dispose()
      for (const dispose of disposers) {
        if (typeof dispose === 'function') dispose()
      }
    }
  }
}
