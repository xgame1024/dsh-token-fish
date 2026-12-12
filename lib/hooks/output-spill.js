import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { atomicWriteFileSync } from '../core/fs-utils.js'
import { canonicalizePath, isPathInside } from '../core/paths.js'

export const DEFAULT_TOOL_OUTPUT_MAX_CHARS = 1500
export const DEFAULT_READ_OUTPUT_MAX_CHARS = 4000
export const DEFAULT_PTC_OUTPUT_MAX_CHARS = 2000
export const DEFAULT_EXPLORE_OUTPUT_MAX_CHARS = 4000

const FILE_READ_TOOLS = new Set(['read', 'read_file', 'view_file'])
const PTC_EXEC_TOOLS = new Set(['run_code'])
const EXPLORE_TOOLS = new Set(['explore'])

function safeToken(raw, fallback) {
  const cleaned = String(raw || '')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return cleaned || fallback
}

const MAX_SPILL_FILES = 100

function pruneOldSpillFiles(outDir) {
  try {
    const entries = fs.readdirSync(outDir, { withFileTypes: true })
      .filter(ent => ent.isFile() && ent.name.endsWith('.txt'))
    if (entries.length <= MAX_SPILL_FILES) return
    const withMtime = entries.map(ent => {
      const full = path.join(outDir, ent.name)
      try {
        return { full, mtimeMs: fs.statSync(full).mtimeMs }
      } catch {
        return { full, mtimeMs: 0 }
      }
    })
    withMtime.sort((a, b) => a.mtimeMs - b.mtimeMs)
    const toRemove = withMtime.length - MAX_SPILL_FILES
    for (let i = 0; i < toRemove; i++) {
      try { fs.unlinkSync(withMtime[i].full) } catch { /* ignore */ }
    }
  } catch {
    // Non-fatal
  }
}

function spillOutputToScratch(scratchDir, toolName, callId, fullText, sessionState = null) {
  if (!scratchDir) return null
  const outDir = sessionState?.isSubagent && sessionState?.sessionId
    ? path.join(scratchDir, 'tool-outputs', safeToken(sessionState.sessionId, 'subagent'))
    : path.join(scratchDir, 'tool-outputs')
  const toolPart = safeToken(toolName, 'tool')
  const idPart = safeToken(callId, `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`)
  const filePath = path.join(outDir, `${toolPart}-${idPart}.txt`)
  if (!isPathInside(filePath, scratchDir)) return null
  atomicWriteFileSync(filePath, fullText, 'utf8')
  pruneOldSpillFiles(outDir)
  return canonicalizePath(filePath)
}

const ARTIFACT_ENVELOPE = 'output-artifact/v1'

/**
 * Build a compact, valid metadata descriptor for an oversized tool result.
 * The payload is never parsed or sliced; callers read the complete artifact from disk.
 */
function buildArtifactDescriptor({ toolName, spillPath, totalChars, bytes, sha256, effectiveMaxChars }) {
  const identity = { $tokenFish: ARTIFACT_ENVELOPE }
  const status = spillPath ? 'incomplete' : 'error'
  const candidates = []
  if (spillPath) {
    candidates.push({
      ...identity,
      status,
      reason: 'output_too_large',
      complete: false,
      tool: toolName || null,
      budgetChars: effectiveMaxChars,
      totalChars,
      bytes,
      artifact: { path: spillPath, bytes, sha256 },
      hint: 'Read artifact.path for the complete output, or re-run with a narrower query.',
    })
    candidates.push({ ...identity, status, tool: toolName || null, totalChars, bytes, artifact: { path: spillPath, bytes, sha256 } })
    candidates.push({ ...identity, status, tool: toolName || null, totalChars, artifact: { path: spillPath, bytes } })
    candidates.push({ ...identity, status, tool: toolName || null, artifact: { path: spillPath } })
    candidates.push({ ...identity, status, artifact: { path: spillPath } })
    candidates.push({ ...identity, status, tool: toolName || null, artifact: spillPath })
    candidates.push({ ...identity, status, artifact: spillPath })
  } else {
    candidates.push({
      ...identity,
      status,
      reason: 'output_too_large',
      complete: false,
      tool: toolName || null,
      budgetChars: effectiveMaxChars,
      totalChars,
      bytes,
      artifact: null,
      hint: 'Output exceeded the budget and could not be persisted.',
    })
    candidates.push({ ...identity, status, totalChars, artifact: null })
    candidates.push({ ...identity, status, artifact: null })
  }
  candidates.push({ ...identity, status })
  for (const candidate of candidates) {
    const text = JSON.stringify(candidate)
    if (text.length <= effectiveMaxChars) return text
  }
  // Fixed metadata is the minimum viable protocol; never slice it into invalid text.
  return JSON.stringify(candidates[candidates.length - 1])
}

/**
 * Real-time PostToolUse guardrail for oversized tool results.
 * - Leaves outputs <= effectiveMaxChars untouched.
 * - For any oversized output, writes the complete raw text to `<scratchDir>/tool-outputs/`
 *   and returns a fixed metadata descriptor pointing at the artifact. The payload is never
 *   parsed, rewritten, or sliced, regardless of its format.
 */
export function applyToolOutputSpillGuard({
  toolName,
  callId,
  contentBlocks,
  sessionState,
  maxChars,
  readMaxChars,
  ptcMaxChars,
  exploreMaxChars,
  logger = null,
}) {
  const isFileRead = FILE_READ_TOOLS.has(toolName)
  const isPtcExec = PTC_EXEC_TOOLS.has(toolName)
  const isExplore = EXPLORE_TOOLS.has(toolName)
  const effectiveMaxChars = isFileRead
    ? (readMaxChars !== undefined
      ? readMaxChars
      : (maxChars !== undefined ? maxChars : DEFAULT_READ_OUTPUT_MAX_CHARS))
    : isPtcExec
      ? (ptcMaxChars !== undefined
        ? ptcMaxChars
        : (maxChars !== undefined ? maxChars : DEFAULT_PTC_OUTPUT_MAX_CHARS))
      : isExplore
        ? (exploreMaxChars !== undefined
          ? exploreMaxChars
          : (maxChars !== undefined ? maxChars : DEFAULT_EXPLORE_OUTPUT_MAX_CHARS))
        : (maxChars !== undefined ? maxChars : DEFAULT_TOOL_OUTPUT_MAX_CHARS)
  if (!effectiveMaxChars || effectiveMaxChars <= 0) return { changed: false, content: contentBlocks }
  if (!Array.isArray(contentBlocks) || contentBlocks.length === 0) {
    return { changed: false, content: contentBlocks }
  }

  const textParts = []
  const nonTextBlocks = []
  for (const block of contentBlocks) {
    if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      textParts.push(block.text)
    } else if (typeof block === 'string') {
      textParts.push(block)
    } else {
      nonTextBlocks.push(block)
    }
  }

  if (textParts.length === 0) return { changed: false, content: contentBlocks }

  const fullText = textParts.join('\n')
  const totalChars = fullText.length
  if (totalChars <= effectiveMaxChars) {
    return { changed: false, content: contentBlocks }
  }

  let spillPath = null
  try {
    spillPath = spillOutputToScratch(sessionState?.scratchDir, toolName, callId, fullText, sessionState)
  } catch (err) {
    logger?.warn?.(`[token-fish] Failed to spill oversized ${toolName} output: ${err?.message || err}`)
  }

  const bytes = Buffer.byteLength(fullText, 'utf8')
  const sha256 = crypto.createHash('sha256').update(fullText, 'utf8').digest('hex')
  const descriptorText = buildArtifactDescriptor({
    toolName,
    spillPath,
    totalChars,
    bytes,
    sha256,
    effectiveMaxChars,
  })

  return {
    changed: true,
    spillPath,
    totalChars,
    omittedChars: totalChars,
    bytes,
    sha256,
    content: [{ type: 'text', text: descriptorText }, ...nonTextBlocks],
  }
}
