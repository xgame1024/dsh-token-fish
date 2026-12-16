import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { discoverBundles } from '../bundles/discovery.js'
import {
  parseFrontmatter,
  safeReadTextSync,
  statSignatureSync,
} from '../core/fs-utils.js'
import { resolveDeclarativeConfig } from '../core/json-config.js'
import {
  canonicalizePath,
  deriveRepoId,
  findWorkspaceDotDirs,
  isPathInside,
  normalizeForCompare,
  PACKAGE_ROOT,
} from '../core/paths.js'

const PROVIDER_NAME = 'token-fish-skills'
const MAX_WORKSPACE_WATCHERS = 16

function listSkillDirs(parentDir, allowedRoot = null) {
  if (!parentDir || !fs.existsSync(parentDir)) return []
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
        // Ignore broken symlink
      }
    }
    dirs.sort((a, b) => a.localeCompare(b))
    return dirs
  } catch {
    return []
  }
}

export class SkillsProvider {
  constructor({ dataRoot, configManager, logger = null }) {
    this.dataRoot = dataRoot
    this.configManager = configManager
    this.logger = logger
    this.parseCache = new Map() // canonicalPath -> { sig, parsed }
    this.invalidateCallbacks = new Set()
    this.watchers = []
    this.workspaceWatchers = new Map() // normDotDir -> fs.FSWatcher
    this.watchingActive = false
    this.debounceTimer = null
  }

  _parseSkillFile(skillMdPath) {
    const canonical = canonicalizePath(skillMdPath)
    const cacheKey = normalizeForCompare(canonical)
    const sig = statSignatureSync(canonical)
    if (!sig) return null

    const cached = this.parseCache.get(cacheKey)
    if (cached && cached.sig === sig) {
      return cached.parsed
    }

    const raw = safeReadTextSync(canonical)
    if (raw === null) return null

    const fm = parseFrontmatter(raw)
    const data = fm.data || {}
    const skillDir = path.dirname(canonical)
    const dirName = path.basename(skillDir)
    const name = typeof data.name === 'string' && data.name.trim()
      ? data.name.trim()
      : dirName
    const description = typeof data.description === 'string'
      ? data.description.trim()
      : ''
    const whenToUse = typeof data.whenToUse === 'string'
      ? data.whenToUse.trim()
      : (typeof data.when_to_use === 'string' ? data.when_to_use.trim() : undefined)

    const parsed = {
      name,
      description,
      whenToUse,
      body: fm.body.trim(),
      skillDir,
      skillMdPath: canonical,
      modelInvocable: data.modelInvocable !== false,
      userInvocable: data.userInvocable !== false,
    }
    this.parseCache.set(cacheKey, { sig, parsed })
    return parsed
  }

  listSync({ cwd }) {
    const effectiveCwd = canonicalizePath(cwd || process.cwd())
    const repoId = deriveRepoId(effectiveCwd)
    const config = this.configManager.getConfig()
    const { gitRoot, dotDirs } = findWorkspaceDotDirs(effectiveCwd)
    const { enabled: enabledBundles } = discoverBundles({
      cwd: effectiveCwd,
      dataRoot: this.dataRoot,
      config,
      logger: this.logger,
    })

    const rawEntries = []
    const workspaceBoundary = gitRoot || effectiveCwd

    // 1. workspace (.agents/skills/* and .agent/skills/*, nearest first)
    for (const entry of dotDirs) {
      if (this.watchingActive) {
        this._ensureWorkspaceWatch(entry.dotDir)
      }
      const skillsRoot = path.join(entry.dotDir, 'skills')
      const rank = Math.min(99, 50 + entry.depth * 2 + (entry.kind === '.agent' ? 1 : 0))
      for (const dir of listSkillDirs(skillsRoot, workspaceBoundary)) {
        rawEntries.push({ dir, source: 'workspace', rank, bundleName: null })
      }
    }

    // 2. declared (workspace .agents/skills.json & .agent/skills.json)
    for (const entry of dotDirs) {
      const skillsJson = path.join(entry.dotDir, 'skills.json')
      if (fs.existsSync(skillsJson)) {
        const declared = resolveDeclarativeConfig(skillsJson, {
          baseDir: entry.dir,
          repoRoot: gitRoot || entry.dir,
          logger: this.logger,
        })
        for (const item of declared) {
          rawEntries.push({ dir: item.dir, source: 'declared', rank: 100, bundleName: null })
        }
      }
    }

    // 3. project (<dataRoot>/skills/projects/<repoId>/*)
    const projectSkillsDir = path.join(this.dataRoot, 'skills', 'projects', repoId)
    for (const dir of listSkillDirs(projectSkillsDir, this.dataRoot)) {
      rawEntries.push({ dir, source: 'project', rank: 150, bundleName: null })
    }

    // 4. user (<dataRoot>/skills/user/*)
    const userSkillsDir = path.join(this.dataRoot, 'skills', 'user')
    for (const dir of listSkillDirs(userSkillsDir, this.dataRoot)) {
      rawEntries.push({ dir, source: 'user', rank: 200, bundleName: null })
    }

    // 4b. user Agent Skills convention (~/.agents/skills/*)
    const agentsSkillsDir = path.join(os.homedir(), '.agents', 'skills')
    for (const dir of listSkillDirs(agentsSkillsDir, agentsSkillsDir)) {
      rawEntries.push({ dir, source: 'user-agents', rank: 190, bundleName: null })
    }

    // 5. global-declared (<dataRoot>/skills.json)
    const globalSkillsJson = path.join(this.dataRoot, 'skills.json')
    if (fs.existsSync(globalSkillsJson)) {
      const declared = resolveDeclarativeConfig(globalSkillsJson, {
        baseDir: this.dataRoot,
        repoRoot: gitRoot || effectiveCwd,
        logger: this.logger,
      })
      for (const item of declared) {
        rawEntries.push({ dir: item.dir, source: 'global-declared', rank: 250, bundleName: null })
      }
    }

    // 6. bundle (enabled bundles' skills/*)
    for (const bundle of enabledBundles) {
      if (!bundle.skillsDir) continue
      const bundleBoundary = bundle.dir || bundle.skillsDir
      for (const dir of listSkillDirs(bundle.skillsDir, bundleBoundary)) {
        rawEntries.push({
          dir,
          source: 'bundle',
          rank: 300,
          bundleName: bundle.name,
        })
      }
    }

    // 7. plugin (package built-in AGY skills)
    const builtinSkillsDir = path.join(PACKAGE_ROOT, '.agents', 'skills')
    for (const dir of listSkillDirs(builtinSkillsDir, PACKAGE_ROOT)) {
      rawEntries.push({ dir, source: 'plugin', rank: 400, bundleName: null })
    }

    const candidates = []
    const seenPaths = new Set()
    const seenNames = new Set()

    for (const item of rawEntries) {
      const canonicalDir = canonicalizePath(item.dir)
      const skillMd = path.join(canonicalDir, 'SKILL.md')
      if (!fs.existsSync(skillMd)) continue

      const canonicalMd = canonicalizePath(skillMd)
      if (!isPathInside(canonicalMd, canonicalDir)) continue
      const pathKey = normalizeForCompare(canonicalMd)
      if (seenPaths.has(pathKey)) continue
      seenPaths.add(pathKey)

      const parsed = this._parseSkillFile(canonicalMd)
      if (!parsed) continue

      let finalName = parsed.name
      if (seenNames.has(finalName)) {
        if (item.source === 'bundle' && item.bundleName) {
          const namespaced = `${item.bundleName}:${parsed.name}`
          if (seenNames.has(namespaced)) continue
          finalName = namespaced
        } else {
          continue
        }
      }
      seenNames.add(finalName)

      candidates.push({
        name: finalName,
        description: parsed.description,
        ...(parsed.whenToUse ? { whenToUse: parsed.whenToUse } : {}),
        invocation: {
          modelInvocable: parsed.modelInvocable,
          userInvocable: parsed.userInvocable,
        },
        source: item.source,
        provider: PROVIDER_NAME,
        rank: item.rank,
        locator: { path: parsed.skillMdPath, level: item.source },
        resourceBase: { kind: 'directory', path: parsed.skillDir },
        path: parsed.skillMdPath,
      })
    }

    return candidates
  }

  async list({ cwd, signal } = {}) {
    signal?.throwIfAborted()
    const candidates = this.listSync({ cwd })
    return {
      complete: true,
      candidates,
    }
  }

  async get(candidate, { signal } = {}) {
    signal?.throwIfAborted()
    const targetPath = candidate?.path || candidate?.locator?.path
    if (!targetPath) {
      return { ...candidate, content: '' }
    }
    const parsed = this._parseSkillFile(targetPath)
    return {
      ...candidate,
      content: parsed ? parsed.body : '',
    }
  }

  registerWithHost(skillsRegistry) {
    if (!skillsRegistry?.registerProvider) return () => {}
    let inv = null
    const hostDispose = skillsRegistry.registerProvider(control => {
      if (inv) {
        this.invalidateCallbacks.delete(inv)
      }
      inv = () => control?.invalidate?.()
      this.invalidateCallbacks.add(inv)
      return {
        name: PROVIDER_NAME,
        list: params => this.list(params),
        get: (candidate, opts) => this.get(candidate, opts),
      }
    })
    return () => {
      if (inv) {
        this.invalidateCallbacks.delete(inv)
        inv = null
      }
      if (typeof hostDispose === 'function') hostDispose()
    }
  }

  invalidate() {
    for (const cb of this.invalidateCallbacks) {
      try {
        cb()
      } catch (err) {
        this.logger?.warn?.(`Skill provider invalidate failed: ${err?.message || err}`)
      }
    }
  }

  _scheduleDebouncedInvalidate() {
    clearTimeout(this.debounceTimer)
    this.debounceTimer = setTimeout(() => {
      this.invalidate()
    }, 150)
    this.debounceTimer.unref?.()
  }

  _ensureWorkspaceWatch(dotDir) {
    if (!dotDir || !fs.existsSync(dotDir)) return
    const key = normalizeForCompare(dotDir)
    if (this.workspaceWatchers.has(key)) return
    if (this.workspaceWatchers.size >= MAX_WORKSPACE_WATCHERS) {
      const oldestKey = this.workspaceWatchers.keys().next().value
      const oldestWatcher = this.workspaceWatchers.get(oldestKey)
      try { oldestWatcher?.close?.() } catch { /* ignore */ }
      this.workspaceWatchers.delete(oldestKey)
    }

    const onEvent = (_eventType, filename) => {
      if (filename) {
        const norm = String(filename).replace(/\\/g, '/').toLowerCase()
        const relevant =
          norm === 'skills' ||
          norm.startsWith('skills/') ||
          norm === 'plugins' ||
          norm.startsWith('plugins/') ||
          norm === 'skills.json' ||
          norm === 'plugins.json'
        if (!relevant) return
      }
      this._scheduleDebouncedInvalidate()
    }

    try {
      const watcher = fs.watch(dotDir, { recursive: true }, onEvent)
      watcher.unref?.()
      watcher.on('error', () => { /* ignore transient watch errors */ })
      this.workspaceWatchers.set(key, watcher)
    } catch {
      // Fallback: watch non-recursively if platform lacks recursive watch
      try {
        const watcher = fs.watch(dotDir, onEvent)
        watcher.unref?.()
        watcher.on('error', () => { /* ignore */ })
        this.workspaceWatchers.set(key, watcher)
      } catch {
        // Non-fatal
      }
    }
  }

  startWatching() {
    this.stopWatching()
    this.watchingActive = true
    if (!fs.existsSync(this.dataRoot)) return

    const scheduleInvalidate = filename => {
      if (filename) {
        const norm = String(filename).replace(/\\/g, '/').toLowerCase()
        const isRelevant =
          norm === 'skills' ||
          norm.startsWith('skills/') ||
          norm === 'bundles' ||
          norm.startsWith('bundles/') ||
          norm === 'skills.json' ||
          norm === 'plugins.json' ||
          norm === 'config.json'
        if (!isRelevant) return
      }
      this._scheduleDebouncedInvalidate()
    }

    // Watch <dataRoot> recursively so newly created skills/ or bundles/ trees hot-reload immediately
    try {
      const watcher = fs.watch(this.dataRoot, { recursive: true }, (_eventType, filename) => {
        scheduleInvalidate(filename)
      })
      watcher.unref?.()
      watcher.on('error', () => { /* ignore transient watch errors */ })
      this.watchers.push(watcher)
      return
    } catch {
      // Fallback to individual watches on platforms/filesystems without recursive watch
    }

    for (const target of [
      path.join(this.dataRoot, 'skills'),
      path.join(this.dataRoot, 'bundles'),
      this.dataRoot,
    ]) {
      if (!fs.existsSync(target)) continue
      try {
        const watcher = fs.watch(target, (_eventType, filename) => {
          scheduleInvalidate(target === this.dataRoot ? filename : null)
        })
        watcher.unref?.()
        watcher.on('error', () => { /* ignore transient watch errors */ })
        this.watchers.push(watcher)
      } catch {
        // Non-fatal
      }
    }
  }

  stopWatching() {
    this.watchingActive = false
    clearTimeout(this.debounceTimer)
    this.debounceTimer = null
    for (const w of this.watchers) {
      try { w.close() } catch { /* ignore */ }
    }
    this.watchers = []
    for (const w of this.workspaceWatchers.values()) {
      try { w.close() } catch { /* ignore */ }
    }
    this.workspaceWatchers.clear()
  }
}
