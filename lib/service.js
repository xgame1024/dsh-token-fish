import { SessionStateManager } from './brain/session-state.js'
import { ConfigManager, SessionStore } from './core/config.js'
import { resolveDataRoot, resolveDshHome } from './core/paths.js'
import { buildSessionStartText, HookBus } from './hooks/bus.js'
import { PromptAssembler } from './prompt/assembler.js'
import { SkillsProvider } from './skills/provider.js'
import { GitSnapshotManager } from './snapshot/git-snapshot.js'
import { registerAllTools } from './tools/index.js'

const TOKEN_FISH_SECTION_NAME = 'deployment:persona-prefix'
const TOKEN_FISH_CONTEXT_NAME = 'token-fish:session-context'
const TOKEN_FISH_PROMPT_SECTION_NAMES = new Set([TOKEN_FISH_SECTION_NAME])
// Host-owned sections that carry tool guidance (PTC-only notice + generated SDK
// declarations). They must survive the non-owned-section blanking below, otherwise
// the model never sees the `run_code` / `tools.*` API it is supposed to call.
const DEFAULT_PROMPT_PASSTHROUGH_SECTIONS = ['tools:ptc-only', 'tools:sdk']

export function isTokenFishPromptSection(name) {
  return typeof name === 'string' && TOKEN_FISH_PROMPT_SECTION_NAMES.has(name)
}

export function isPassthroughPromptSection(name, list = DEFAULT_PROMPT_PASSTHROUGH_SECTIONS) {
  return typeof name === 'string' && Array.isArray(list) && list.includes(name)
}

export function isSuppressedTokenFishPromptSection(name) {
  if (typeof name !== 'string' || !name) return false
  return !isTokenFishPromptSection(name)
}

/**
 * Framework-agnostic runtime orchestrating all Token Fish domain modules via
 * direct instance references (no Cordis proxy / #private field hazards).
 */
export class TokenFishRuntime {
  constructor(options = {}) {
    this.dshHome = resolveDshHome(options.dshHome)
    this.dataRoot = resolveDataRoot({
      dataDir: options.dataDir,
      dshHome: options.dshHome,
    })
    this.logger = options.logger || null
    this.scopeOf = options.scopeOf || (ctx => ctx)
    this.defineTool = options.defineTool || (def => def)
    this.getSubagents = typeof options.getSubagents === 'function' ? options.getSubagents : undefined
    this.gitGateTools = options.gitGateTools || ['pwsh', 'bash', 'terminal_send']
    this.snapshotEnabled = options.snapshotEnabled !== false

    this.disposed = false
    this.configManager = new ConfigManager(this.dataRoot, this.logger)
    this.sessionStore = new SessionStore(this.dataRoot, this.logger)
    this.sessionStates = new SessionStateManager({
      dataRoot: this.dataRoot,
      platform: options.platform || 'dsh',
      sessionStore: this.sessionStore,
    })
    this.skillsProvider = new SkillsProvider({
      dataRoot: this.dataRoot,
      configManager: this.configManager,
      logger: this.logger,
    })
    this.promptAssembler = new PromptAssembler({
      dataRoot: this.dataRoot,
      configManager: this.configManager,
      logger: this.logger,
    })
    this.gitSnapshot = new GitSnapshotManager({
      dataRoot: this.dataRoot,
      configManager: this.configManager,
      logger: this.logger,
      enabled: this.snapshotEnabled,
      debounceMs: options.snapshotDebounceMs ?? 1500,
    })
    this.hookBus = new HookBus({
      dshHome: this.dshHome,
      dataRoot: this.dataRoot,
      configManager: this.configManager,
      sessionStates: this.sessionStates,
      skillsProvider: this.skillsProvider,
      gitSnapshot: this.gitSnapshot,
      scopeOf: this.scopeOf,
      gitGateTools: this.gitGateTools,
      logger: this.logger,
    })
  }

  bootstrap() {
    this.disposed = false
    this.configManager.ensureBootstrap()
    if (this.snapshotEnabled) {
      this.gitSnapshot.ensureInitialized().then(() => {
        if (!this.disposed) {
          this.gitSnapshot.startWatching()
        }
      }).catch(err => {
        this.logger?.warn?.(`[token-fish] Git snapshot init failed: ${err?.message || err}`)
      })
    }
    this.skillsProvider.startWatching()
  }

  renderSystemPrompt(assembly = {}) {
    const scope = assembly.scope
    const agent = assembly.agent
    const state = this.sessionStates.resolve(scope, agent)
    const cwd = state?.cwd || agent?.session?.header?.cwd || process.cwd()
    const repoId = state?.repoId
    const isSubagent = Boolean(state?.isSubagent)
    const personaOverride = state?.personaOverride

    const res = this.promptAssembler.assemble({
      cwd,
      repoId,
      isSubagent,
      personaOverride,
    })
    return res.text
  }

  renderSessionContext(assembly = {}) {
    const scope = assembly.scope
    const agent = assembly.agent
    const state = this.sessionStates.resolve(scope, agent)
    if (!state) return ''

    state.sessionStartRendered = true
    const parts = [buildSessionStartText(state)]
    if (Array.isArray(state.sessionStartHookTexts) && state.sessionStartHookTexts.length > 0) {
      parts.push(...state.sessionStartHookTexts)
    }
    return parts.filter(Boolean).join('\n\n')
  }

  registerTools(toolsRegistry) {
    return registerAllTools(
      toolsRegistry,
      {
        dshHome: this.dshHome,
        dataRoot: this.dataRoot,
        configManager: this.configManager,
        sessionStates: this.sessionStates,
        promptAssembler: this.promptAssembler,
        gitSnapshot: this.gitSnapshot,
        scopeOf: this.scopeOf,
        ...(this.getSubagents ? { getSubagents: this.getSubagents } : {}),
        logger: this.logger,
      },
      this.defineTool,
    )
  }

  registerSkills(skillsRegistry) {
    return this.skillsProvider.registerWithHost(skillsRegistry)
  }

  attachToHost(ctx) {
    this.bootstrap()

    const disposers = []

    // 1. Primary static system prompt section (no `complete: true`; all sections not
    // injected by Token Fish are blanked in `system-prompt/assemble` below while
    // keeping their entries so earlier admitted instructions can be withdrawn).
    if (ctx.systemPrompt?.section) {
      const disposePrompt = ctx.systemPrompt.section({
        name: TOKEN_FISH_SECTION_NAME,
        order: ctx.systemPrompt.getSectionOrder?.('DEPLOYMENT_PERSONA_PREFIX') ?? 0,
        interpolate: false,
        text: assembly => this.renderSystemPrompt(assembly),
      })
      if (typeof disposePrompt === 'function') disposers.push(disposePrompt)
    }

    // 1a. Keep only Token Fish's own prompt section. Every other section is blanked,
    // regardless of its owner or name. Dynamic contexts are left untouched. Blank
    // the text rather than dropping the entry: omitting an already-committed
    // section leaves its instructions in the Session, while empty text withdraws them.
    if (ctx.on) {
      const disposePromptFilter = ctx.on('system-prompt/assemble', async (assembly, _context, next) => {
        const result = typeof next === 'function' ? await next() : assembly
        if (!result || !Array.isArray(result.sections)) return result
        const hasPersona = result.sections.some(s => s?.name === TOKEN_FISH_SECTION_NAME)
        if (!hasPersona) return result
        const config = this.configManager?.getConfig?.()
        const passthrough = Array.isArray(config?.promptPassthroughSections)
          ? config.promptPassthroughSections
          : DEFAULT_PROMPT_PASSTHROUGH_SECTIONS
        return {
          ...result,
          sections: result.sections.map(s =>
            isTokenFishPromptSection(s?.name) || isPassthroughPromptSection(s?.name, passthrough)
              ? s
              : { ...s, text: '' },
          ),
        }
      })
      if (typeof disposePromptFilter === 'function') disposers.push(disposePromptFilter)
    }

    // 1b. Passive per-session dynamic context (brainDir/scratchDir + SessionStart hook texts)
    // Delivered without calling agent.steer() so creating a new session never auto-triggers a turn.
    if (ctx.systemPrompt?.context) {
      const disposeContext = ctx.systemPrompt.context({
        name: TOKEN_FISH_CONTEXT_NAME,
        order: 230,
        interpolate: false,
        required: true,
        text: assembly => this.renderSessionContext(assembly),
      })
      if (typeof disposeContext === 'function') disposers.push(disposeContext)
    }

    // 2. Unified lifecycle Hook Bus
    if (ctx.on) {
      disposers.push(this.hookBus.attach(ctx))
    }

    // 3. Tools registration (via Cordis ctx.inject when available, or direct)
    if (typeof ctx.inject === 'function') {
      ctx.inject(['tools'], child => {
        child.effect(() => this.registerTools(child.tools), 'token-fish:tools')
      })
      ctx.inject(['skills'], child => {
        child.effect(() => this.registerSkills(child.skills), 'token-fish:skills')
      })
    } else {
      if (ctx.tools) disposers.push(this.registerTools(ctx.tools))
      if (ctx.skills) disposers.push(this.registerSkills(ctx.skills))
    }

    return () => {
      this.dispose()
      for (const fn of disposers) {
        try { fn() } catch { /* ignore */ }
      }
    }
  }

  dispose() {
    this.disposed = true
    this.hookBus.dispose()
    this.skillsProvider.stopWatching()
    this.gitSnapshot.stopWatching()
  }
}
