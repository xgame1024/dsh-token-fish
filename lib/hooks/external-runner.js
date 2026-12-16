import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { safeReadJsonSync } from '../core/fs-utils.js'
import {
  canonicalizePath,
  findWorkspaceDotDirs,
  isPathInside,
  normalizeForCompare,
  sanitizeSlug,
} from '../core/paths.js'

const DEFAULT_TIMEOUT_MS = 30000
const MAX_HOOK_OUTPUT_BYTES = 2 * 1024 * 1024
const VALID_DECISIONS = new Set(['allow', 'deny', 'ask', 'force_ask'])
const FORBIDDEN_OVERWRITE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function killProcessTree(child) {
  if (!child?.pid) return
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      })
      killer.on('error', () => { /* ignore missing taskkill */ })
      killer.unref?.()
    } catch { /* ignore */ }
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL')
      return
    } catch { /* fallback to direct child kill */ }
  }
  try { child.kill('SIGKILL') } catch { /* ignore */ }
}

export function expandCommandTilde(command, homeOverride) {
  const home = homeOverride ?? os.homedir()
  const needsQuotes = /\s/.test(home)
  const formatExpanded = suffix => {
    const full = `${home}${suffix}`
    return needsQuotes ? `"${full.replace(/"/g, '\\"')}"` : full
  }
  return String(command || '')
    .replace(/^~((?:[/\\][^\s'";|&()]*)?)(?=$|[\s;|&()])/, (_m, suffix) => formatExpanded(suffix))
    .replace(/(\s)~((?:[/\\][^\s'";|&()]*)?)(?=$|[\s;|&()])/g, (_m, ws, suffix) => `${ws}${formatExpanded(suffix)}`)
}

function matchesToolMatcher(matcher, toolName) {
  const m = String(matcher ?? '').trim()
  if (!m || m === '*') return true
  try {
    return new RegExp(`^(?:${m})$`).test(toolName)
  } catch {
    return m === toolName
  }
}

function parseHooksFile(filePath, extraMeta, logger) {
  const parsed = safeReadJsonSync(filePath)
  if (!parsed.exists) return []
  if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
    logger?.warn?.(`Ignoring invalid hooks.json at ${filePath}: ${parsed.error?.message || 'invalid object'}`)
    return []
  }

  const hooksDir = path.dirname(canonicalizePath(filePath))
  const entries = []

  for (const [hookName, spec] of Object.entries(parsed.data)) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) continue
    if (spec.enabled === false) continue
    entries.push({
      hookName,
      filePath: canonicalizePath(filePath),
      hooksDir,
      pluginRoot: extraMeta.pluginRoot || null,
      pluginData: extraMeta.pluginData || null,
      spec,
    })
  }

  return entries
}

/**
 * Load and merge hooks.json from:
 * 1. <dataRoot>/hooks.json
 * 2. Workspace .agents/hooks.json (and .agent/hooks.json)
 * 3. Enabled bundles' root hooks.json (with PLUGIN_ROOT & PLUGIN_DATA env)
 */
export function loadMergedHooks({ dataRoot, cwd, enabledBundles = [], logger = null }) {
  const sources = []
  const seenFiles = new Set()

  const addSource = (filePath, extraMeta = {}) => {
    if (!filePath || !fs.existsSync(filePath)) return
    const canonical = canonicalizePath(filePath)
    const key = normalizeForCompare(canonical)
    if (seenFiles.has(key)) return
    seenFiles.add(key)
    sources.push(...parseHooksFile(canonical, extraMeta, logger))
  }

  // 1. Global <dataRoot>/hooks.json
  if (dataRoot) {
    addSource(path.join(dataRoot, 'hooks.json'))
  }

  // 2. Workspace dot-dirs
  if (cwd) {
    const { dotDirs } = findWorkspaceDotDirs(cwd)
    for (const entry of dotDirs) {
      addSource(path.join(entry.dotDir, 'hooks.json'))
    }
  }

  // 3. Enabled bundles' root hooks.json
  const pluginDataRoot = dataRoot ? canonicalizePath(path.join(dataRoot, 'plugin-data')) : null
  for (const bundle of enabledBundles) {
    if (!bundle.hooksPath) continue
    let pluginData = null
    if (pluginDataRoot) {
      const safeName = sanitizeSlug(bundle.name, 'bundle')
      const candidate = path.join(pluginDataRoot, safeName)
      if (isPathInside(candidate, pluginDataRoot)) {
        pluginData = candidate
      }
    }
    addSource(bundle.hooksPath, {
      pluginRoot: bundle.dir,
      pluginData,
    })
  }

  return sources
}

function runCommandHook(handler, payload, context, logger, signal = null) {
  return new Promise(resolve => {
    if (signal?.aborted) {
      resolve(null)
      return
    }
    if (!handler || typeof handler.command !== 'string' || !handler.command.trim()) {
      resolve(null)
      return
    }
    if (handler.type && handler.type !== 'command') {
      resolve(null)
      return
    }

    const command = expandCommandTilde(handler.command.trim())
    const timeoutMs =
      typeof handler.timeout === 'number' && handler.timeout > 0
        ? handler.timeout * 1000
        : DEFAULT_TIMEOUT_MS

    const env = { ...process.env }
    if (context.pluginRoot) env.PLUGIN_ROOT = context.pluginRoot
    if (context.pluginData) {
      env.PLUGIN_DATA = context.pluginData
      try { fs.mkdirSync(context.pluginData, { recursive: true }) } catch { /* ignore */ }
    }

    let child
    try {
      child = spawn(command, [], {
        cwd: context.hooksDir,
        env,
        shell: true,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (err) {
      logger?.warn?.(`Hook "${context.hookName}" spawn error (fail-open): ${err?.message || err}`)
      resolve(null)
      return
    }

    const stdoutDecoder = new StringDecoder('utf8')
    const stderrDecoder = new StringDecoder('utf8')
    let stdout = ''
    let stderr = ''
    let stdoutBytes = 0
    let stderrBytes = 0
    let settled = false

    const detachChild = () => {
      try { child.stdin?.destroy() } catch { /* ignore */ }
      try { child.stdout?.destroy() } catch { /* ignore */ }
      try { child.stderr?.destroy() } catch { /* ignore */ }
      try { child.unref?.() } catch { /* ignore */ }
    }

    const onAbort = () => {
      killProcessTree(child)
      detachChild()
      finish(null)
    }

    const finish = result => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal) {
        try { signal.removeEventListener('abort', onAbort) } catch { /* ignore */ }
      }
      resolve(result)
    }

    const timer = setTimeout(() => {
      logger?.warn?.(`Hook "${context.hookName}" timed out after ${timeoutMs}ms (fail-open).`)
      killProcessTree(child)
      detachChild()
      finish(null)
    }, timeoutMs)
    timer.unref?.()

    if (signal) {
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }

    child.stdout.on('data', chunk => {
      if (stdoutBytes >= MAX_HOOK_OUTPUT_BYTES) return
      const slice = chunk.subarray(0, MAX_HOOK_OUTPUT_BYTES - stdoutBytes)
      stdoutBytes += slice.length
      stdout += stdoutDecoder.write(slice)
    })
    child.stderr.on('data', chunk => {
      if (stderrBytes >= MAX_HOOK_OUTPUT_BYTES) return
      const slice = chunk.subarray(0, MAX_HOOK_OUTPUT_BYTES - stderrBytes)
      stderrBytes += slice.length
      stderr += stderrDecoder.write(slice)
    })

    child.on('error', err => {
      logger?.warn?.(`Hook "${context.hookName}" process error (fail-open): ${err?.message || err}`)
      finish(null)
    })

    child.on('close', code => {
      stdout += stdoutDecoder.end()
      stderr += stderrDecoder.end()
      if (code !== 0) {
        logger?.warn?.(
          `Hook "${context.hookName}" exited with code ${code} (fail-open)${stderr.trim() ? `: ${stderr.trim()}` : ''}`,
        )
        finish(null)
        return
      }
      const trimmed = stdout.trim()
      if (!trimmed) {
        finish({})
        return
      }
      try {
        const parsed = JSON.parse(trimmed)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          logger?.warn?.(`Hook "${context.hookName}" returned non-object JSON (fail-open).`)
          finish(null)
          return
        }
        finish(parsed)
      } catch (err) {
        logger?.warn?.(`Hook "${context.hookName}" returned invalid JSON (fail-open): ${err?.message || err}`)
        finish(null)
      }
    })

    child.stdin.on('error', () => {
      // Ignore asynchronous EPIPE/ERR_STREAM_DESTROYED if child exits before reading stdin
    })
    try {
      child.stdin.write(JSON.stringify(payload))
      child.stdin.end()
    } catch {
      // Ignore synchronous EPIPE if child closed stdin early
    }
  })
}

function decisionRank(decision) {
  if (decision === 'deny') return 3
  if (decision === 'force_ask') return 2
  if (decision === 'ask') return 1
  return 0
}

export async function runSessionStartHooks({ hooks, commonPayload, logger, signal = null }) {
  const injectedTexts = []
  const payload = { ...commonPayload, hookEventName: 'SessionStart' }

  for (const entry of hooks) {
    if (signal?.aborted) break
    const handlers = Array.isArray(entry.spec.SessionStart) ? entry.spec.SessionStart : []
    for (const handler of handlers) {
      if (signal?.aborted) break
      const out = await runCommandHook(handler, payload, entry, logger, signal)
      if (!out || !Array.isArray(out.injectSteps)) continue
      for (const step of out.injectSteps) {
        if (step?.systemMessage?.systemMessage) {
          injectedTexts.push(String(step.systemMessage.systemMessage))
        } else if (typeof step?.userMessage === 'string' && step.userMessage.trim()) {
          injectedTexts.push(step.userMessage)
        }
      }
    }
  }

  return { injectedTexts }
}

export async function runPreToolUseHooks({ hooks, toolCall, commonPayload, logger, signal = null }) {
  let strictest = { kind: 'allow' }
  let strictestRank = 0
  const overwrittenKeys = new Set()
  const workingArgs = toolCall.args && typeof toolCall.args === 'object' ? { ...toolCall.args } : {}

  for (const entry of hooks) {
    if (signal?.aborted) break
    const groups = Array.isArray(entry.spec.PreToolUse) ? entry.spec.PreToolUse : []
    for (const group of groups) {
      if (signal?.aborted) break
      if (!matchesToolMatcher(group?.matcher, toolCall.name)) continue
      const handlers = Array.isArray(group?.hooks) ? group.hooks : []
      for (const handler of handlers) {
        if (signal?.aborted) break
        const payload = {
          ...commonPayload,
          hookEventName: 'PreToolUse',
          toolCall: {
            id: toolCall.id,
            name: toolCall.name,
            args: workingArgs,
          },
        }
        const out = await runCommandHook(handler, payload, entry, logger, signal)
        if (!out) continue

        if (out.overwrite && typeof out.overwrite === 'object' && !Array.isArray(out.overwrite)) {
          for (const [k, v] of Object.entries(out.overwrite)) {
            if (FORBIDDEN_OVERWRITE_KEYS.has(k)) continue
            workingArgs[k] = v
            overwrittenKeys.add(k)
          }
        }

        if (typeof out.decision === 'string' && VALID_DECISIONS.has(out.decision)) {
          const rank = decisionRank(out.decision)
          if (rank > strictestRank) {
            strictestRank = rank
            if (out.decision === 'deny') {
              strictest = { kind: 'deny', reason: out.reason || `Blocked by hook "${entry.hookName}".` }
            } else if (out.decision === 'force_ask') {
              strictest = {
                kind: 'ask',
                forceAsk: true,
                reason: out.reason || `Confirmation required by hook "${entry.hookName}".`,
              }
            } else if (out.decision === 'ask') {
              strictest = {
                kind: 'ask',
                reason: out.reason || `Confirmation requested by hook "${entry.hookName}".`,
              }
            }
          }
        }
      }
    }
  }

  return {
    decision: strictest,
    overwrittenArgs: overwrittenKeys.size > 0 ? workingArgs : null,
    overwrittenKeys: Array.from(overwrittenKeys),
  }
}

export async function runPostToolUseHooks({ hooks, toolCall, error, commonPayload, logger, signal = null }) {
  let overwriteResult
  const payload = {
    ...commonPayload,
    hookEventName: 'PostToolUse',
    toolCall,
    ...(error ? { error: String(error) } : {}),
  }

  for (const entry of hooks) {
    if (signal?.aborted) break
    const groups = Array.isArray(entry.spec.PostToolUse) ? entry.spec.PostToolUse : []
    for (const group of groups) {
      if (signal?.aborted) break
      if (!matchesToolMatcher(group?.matcher, toolCall.name)) continue
      const handlers = Array.isArray(group?.hooks) ? group.hooks : []
      for (const handler of handlers) {
        if (signal?.aborted) break
        const out = await runCommandHook(handler, payload, entry, logger, signal)
        if (out && typeof out.overwriteResult === 'string') {
          overwriteResult = out.overwriteResult
        }
      }
    }
  }

  return { overwriteResult }
}

export async function runStopHooks({ hooks, commonPayload, terminationReason, continuationActive, logger, signal = null }) {
  const payload = {
    ...commonPayload,
    hookEventName: 'Stop',
    terminationReason: terminationReason || 'NO_TOOL_CALL',
    continuationActive: Boolean(continuationActive),
  }

  for (const entry of hooks) {
    if (signal?.aborted) break
    const handlers = Array.isArray(entry.spec.Stop) ? entry.spec.Stop : []
    for (const handler of handlers) {
      if (signal?.aborted) break
      const out = await runCommandHook(handler, payload, entry, logger, signal)
      if (out?.decision === 'continue') {
        return {
          shouldContinue: true,
          reason: typeof out.reason === 'string' && out.reason.trim()
            ? out.reason.trim()
            : `Stop hook "${entry.hookName}" requested continuation.`,
        }
      }
    }
  }

  return { shouldContinue: false, reason: '' }
}
