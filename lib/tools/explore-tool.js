import fs from 'node:fs'
import path from 'node:path'

const MAX_EVIDENCE_DEFAULT = 8
const MAX_EVIDENCE_LIMIT = 20
const DEFAULT_PRESET = 'token-fish-search'
const DEFAULT_TIMEOUT_MS = 180000

function clampInt(value, min, max, fallback) {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.floor(n)))
}

function buildPrompt({ question, scopeLabel, maxEvidence }) {
  return [
    `Task: ${question}`,
    `Scope: ${scopeLabel}`,
    `Evidence limit: ${maxEvidence} items`,
    'Requirements: locate before answering; start with a 1-5 line conclusion, then list evidence as `path:line — one-line justification`; do not paste large code blocks; if not found, say so and list the areas you checked.',
  ].join('\n')
}

function extractText(blocks) {
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const block of blocks) {
    if (typeof block === 'string') parts.push(block)
    else if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n').trim()
}

export function createExploreTool({ configManager, getSubagents, logger = null }) {
  return {
    name: 'explore',
    description:
      'Delegate a broad, multi-file code investigation to an isolated read-only search sub-agent and return only its distilled answer (conclusion + `path:line` evidence); raw file contents stay out of your context. Synchronous: waits for the sub-agent, may take tens of seconds. Use when you do not know exact paths/names; prefer direct grep/read for known targets.',
    parameters: {
      question: { type: 'string', required: true, description: 'What to find out; be specific (include the expected answer shape).' },
      scope: { type: 'string', description: 'Optional directory or file (relative to cwd) to limit the search.' },
      max_evidence: { type: 'number', description: 'Max evidence items to request (default 8, max 20).' },
    },
    output: {
      schema: { type: 'json', description: 'Explore result payload: { ok, answer, childId } on success; { ok:false, error, stopReason?, diagnostic?, partial? } on failure.' },
      render(_args, value) {
        if (value?.ok) {
          const answer = String(value.answer || '').trim()
          return [{ type: 'text', text: answer || '(explore returned an empty answer)' }]
        }
        const reason = value?.stopReason && value.stopReason !== 'error' ? ` (${value.stopReason})` : ''
        const detail = value?.diagnostic || value?.error || 'unknown failure'
        let text = `explore failed${reason}: ${detail}`
        if (value?.partial) text += `\n\nPartial output before failure:\n${String(value.partial).slice(0, 1000)}`
        return [{ type: 'text', text }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args = {}, exec = {}) {
      const config = configManager?.getConfig?.() ?? {}
      if (config.exploreEnabled === false) {
        return { ok: false, error: 'explore is disabled (config exploreEnabled=false); use grep/glob/read directly.' }
      }
      const question = String(args?.question ?? '').trim()
      if (!question) return { ok: false, error: 'question is required' }
      const parent = exec?.agent
      if (!parent) return { ok: false, error: 'explore requires a calling agent (exec.agent is unavailable)' }
      const subagents = typeof getSubagents === 'function' ? getSubagents() : undefined
      if (!subagents || typeof subagents.startActivation !== 'function') {
        return { ok: false, error: 'subagent service (ctx.subagents) is unavailable in this host; use grep/glob/read directly.' }
      }

      const parentCwd = parent?.session?.header?.cwd || process.cwd()
      let scopeDir = parentCwd
      let scopeLabel = 'entire workspace'
      const scopeArg = typeof args?.scope === 'string' ? args.scope.trim() : ''
      if (scopeArg) {
        const resolved = path.resolve(parentCwd, scopeArg)
        if (!fs.existsSync(resolved)) return { ok: false, error: `scope path not found: ${scopeArg}` }
        let isDir = false
        try { isDir = fs.statSync(resolved).isDirectory() } catch { isDir = false }
        scopeDir = isDir ? resolved : path.dirname(resolved)
        scopeLabel = scopeArg
      }

      const maxEvidence = clampInt(args?.max_evidence, 1, MAX_EVIDENCE_LIMIT, MAX_EVIDENCE_DEFAULT)
      const timeoutMs = Number.isFinite(config.exploreTimeoutMs) && config.exploreTimeoutMs > 0
        ? Math.floor(config.exploreTimeoutMs)
        : DEFAULT_TIMEOUT_MS
      const controller = new AbortController()
      let timedOut = false
      const onAbort = () => { try { controller.abort() } catch { /* ignore */ } }
      if (exec?.signal) {
        if (exec.signal.aborted) return { ok: false, error: 'explore aborted before start', stopReason: 'aborted' }
        exec.signal.addEventListener('abort', onAbort, { once: true })
      }
      const timer = setTimeout(() => { timedOut = true; onAbort() }, timeoutMs)
      let started
      try {
        started = await subagents.startActivation({
          provider: 'spawn',
          agentPreset: config.explorePreset || DEFAULT_PRESET,
          prompt: [{ type: 'text', text: buildPrompt({ question, scopeLabel, maxEvidence }) }],
          parent,
          signal: controller.signal,
          cwd: scopeDir,
          label: 'explore',
          delivery: 'caller',
          maxDepth: 1,
        })
        const result = await started.result
        const answer = extractText(result?.output)
        if (result?.stopReason !== 'completed') {
          const payload = { ok: false, stopReason: String(result?.stopReason || 'error') }
          if (result?.diagnostic) payload.diagnostic = String(result.diagnostic).slice(0, 4096)
          if (timedOut) payload.error = `explore timed out after ${timeoutMs}ms`
          if (answer) payload.partial = answer
          return payload
        }
        const okPayload = { ok: true, answer }
        if (started.childId) okPayload.childId = String(started.childId)
        return okPayload
      } catch (err) {
        if (timedOut) return { ok: false, stopReason: 'aborted', error: `explore timed out after ${timeoutMs}ms` }
        const message = err?.message || String(err)
        logger?.warn?.(`[token-fish] explore failed: ${message}`)
        return { ok: false, error: `explore failed: ${message}`, stopReason: 'error' }
      } finally {
        clearTimeout(timer)
        if (exec?.signal) exec.signal.removeEventListener('abort', onAbort)
        try { await started?.dispose?.() } catch { /* ignore */ }
      }
    },
  }
}
