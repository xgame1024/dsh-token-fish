import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { atomicWriteFileSync } from '../core/fs-utils.js'
import { canonicalizePath, isPathInside } from '../core/paths.js'
import { extractTargetPath } from './data-root-guard.js'

export const DEFAULT_TOOL_OUTPUT_MAX_CHARS = 6000
export const DEFAULT_READ_OUTPUT_MAX_CHARS = 18000
export const DEFAULT_PTC_OUTPUT_MAX_CHARS = 12000

export const SPILL_ELIGIBLE_TOOLS = new Set([
  'pwsh',
  'bash',
  'terminal_send',
  'run_code',
  'read',
  'read_file',
  'view_file',
  'grep',
  'glob',
  'web_fetch',
  'fetch',
])

const FILE_READ_TOOLS = new Set(['read', 'read_file', 'view_file'])
const PTC_EXEC_TOOLS = new Set(['run_code'])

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

function snapHeadToLineBoundary(text, maxLen) {
  if (maxLen <= 0) return ''
  const raw = text.slice(0, maxLen)
  const lastNl = raw.lastIndexOf('\n')
  if (lastNl >= Math.floor(maxLen * 0.5)) {
    return raw.slice(0, lastNl)
  }
  return raw
}

function snapTailToLineBoundary(text, maxLen) {
  if (maxLen <= 0) return ''
  const raw = text.slice(text.length - maxLen)
  const firstNl = raw.indexOf('\n')
  if (firstNl !== -1 && raw.length - firstNl - 1 >= Math.floor(maxLen * 0.5)) {
    return raw.slice(firstNl + 1)
  }
  return raw
}

function extractNumberedLines(text) {
  const nums = []
  for (const m of text.matchAll(/^(\d+): /gm)) {
    nums.push(Number(m[1]))
  }
  return nums
}

function extractOmittedLineRange(headText, tailText) {
  const contentMarker = '<content>\n'
  const markerIdx = headText.indexOf(contentMarker)
  const scopedHead = markerIdx !== -1 ? headText.slice(markerIdx + contentMarker.length) : headText
  const scopedTail = tailText.replace(/\n?<\/content>\s*$/, '')

  const headNums = extractNumberedLines(scopedHead)
  const tailNums = extractNumberedLines(scopedTail)
  if (headNums.length === 0 || tailNums.length === 0) return null

  // Pick the last monotonically advancing line number in head (guards against embedded "1: ..." prose)
  let lastHeadLine = headNums[0]
  for (let i = 1; i < headNums.length; i++) {
    if (headNums[i] > lastHeadLine) {
      lastHeadLine = headNums[i]
    }
  }

  // Pick the first tail line number greater than lastHeadLine + 1 that aligns with subsequent tail lines if present
  let firstTailLine = null
  for (let i = 0; i < tailNums.length; i++) {
    const candidate = tailNums[i]
    if (candidate <= lastHeadLine + 1) continue
    if (i + 1 < tailNums.length && tailNums[i + 1] !== candidate + 1) continue
    firstTailLine = candidate
    break
  }

  if (Number.isInteger(lastHeadLine) && Number.isInteger(firstTailLine) && firstTailLine > lastHeadLine + 1) {
    return { start: lastHeadLine + 1, end: firstTailLine - 1 }
  }
  return null
}

/**
 * Real-time PostToolUse hard guardrail for oversized tool results.
 * - Leaves outputs <= maxChars untouched.
 * - For oversized transient outputs (pwsh/bash/run_code/grep/glob/web_fetch), spills the full text
 *   to `<scratchDir>/tool-outputs/<tool>-<callId>.txt` and returns head + tail + file pointer.
 * - For oversized file reads (`read`), points directly to the existing source file instead of
 *   duplicating it on disk, prompting targeted `grep` + `read(offset, limit)` follow-ups.
 */
export function applyToolOutputSpillGuard({
  toolName,
  args,
  callId,
  contentBlocks,
  sessionState,
  maxChars,
  readMaxChars,
  ptcMaxChars,
  logger = null,
}) {
  const isFileRead = FILE_READ_TOOLS.has(toolName)
  const isPtcExec = PTC_EXEC_TOOLS.has(toolName)
  const effectiveMaxChars = isFileRead
    ? (readMaxChars !== undefined
      ? readMaxChars
      : (maxChars !== undefined ? maxChars : DEFAULT_READ_OUTPUT_MAX_CHARS))
    : isPtcExec
      ? (ptcMaxChars !== undefined
        ? ptcMaxChars
        : (maxChars !== undefined ? maxChars : DEFAULT_PTC_OUTPUT_MAX_CHARS))
      : (maxChars !== undefined ? maxChars : DEFAULT_TOOL_OUTPUT_MAX_CHARS)
  if (!effectiveMaxChars || effectiveMaxChars <= 0) return { changed: false, content: contentBlocks }
  if (!SPILL_ELIGIBLE_TOOLS.has(toolName)) return { changed: false, content: contentBlocks }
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

  const headRatio = isFileRead ? 0.70 : 0.45
  const tailRatio = 0.15
  let headChars = Math.min(Math.floor(effectiveMaxChars * headRatio), Math.max(0, effectiveMaxChars - 80))
  let tailChars = Math.min(Math.floor(effectiveMaxChars * tailRatio), Math.max(0, effectiveMaxChars - headChars - 80))
  if (effectiveMaxChars >= 600) {
    headChars = Math.max(200, headChars)
    tailChars = Math.max(100, tailChars)
  }
  const keptChars = headChars + tailChars
  if (effectiveMaxChars >= 600 && totalChars <= keptChars + 200) {
    return { changed: false, content: contentBlocks }
  }

  const existingReadPath = isFileRead ? extractTargetPath(args, sessionState?.cwd) : null
  const hasExistingReadFile = Boolean(existingReadPath && fs.existsSync(existingReadPath))
  let spillPath = null
  if (!hasExistingReadFile) {
    try {
      spillPath = spillOutputToScratch(sessionState?.scratchDir, toolName, callId, fullText, sessionState)
    } catch (err) {
      logger?.warn?.(`[token-fish] Failed to spill oversized ${toolName} output: ${err?.message || err}`)
    }
  }

  const buildNotice = (hSlice, tSlice, omittedChars) => {
    if (hasExistingReadFile) {
      const range = extractOmittedLineRange(hSlice, tSlice)
      const rangeHint = range
        ? ` (omitted lines ${range.start}-${range.end}) from \`${existingReadPath}\` — inspect with \`read\` (\`offset: ${range.start}\`, \`limit\`) or \`grep\``
        : ` from \`${existingReadPath}\` — inspect targeted slices with \`grep\` + \`read\` (\`offset\`/\`limit\`)`
      return `\n\n...[Token Fish trimmed ${omittedChars} of ${totalChars} chars${rangeHint}]...\n\n`
    }
    return spillPath
      ? `\n\n...[Token Fish trimmed ${omittedChars} of ${totalChars} chars; full output saved to \`${spillPath}\` — inspect with \`grep\` or \`read\` (\`offset\`/\`limit\`)]...\n\n`
      : `\n\n...[Token Fish trimmed ${omittedChars} of ${totalChars} chars from \`${toolName}\` output]...\n\n`
  }

  let headSlice = isFileRead ? snapHeadToLineBoundary(fullText, headChars) : fullText.slice(0, headChars)
  let tailSlice = tailChars > 0
    ? (isFileRead ? snapTailToLineBoundary(fullText, tailChars) : fullText.slice(totalChars - tailChars))
    : ''
  let omitted = Math.max(0, totalChars - headSlice.length - tailSlice.length)
  let notice = buildNotice(headSlice, tailSlice, omitted)

  if (headSlice.length + tailSlice.length + notice.length > effectiveMaxChars) {
    const remainingForContent = Math.max(0, effectiveMaxChars - notice.length)
    let compactNoticeMode = false
    if (remainingForContent === 0) {
      compactNoticeMode = true
      notice = `\n...[trimmed ${totalChars} chars]...\n`.slice(0, effectiveMaxChars)
      headChars = Math.floor(Math.max(0, effectiveMaxChars - notice.length) * 0.7)
      tailChars = Math.max(0, effectiveMaxChars - notice.length - headChars)
    } else {
      headChars = Math.floor(remainingForContent * (isFileRead ? 0.80 : 0.75))
      tailChars = Math.max(0, remainingForContent - headChars)
    }
    headSlice = isFileRead ? snapHeadToLineBoundary(fullText, headChars) : fullText.slice(0, headChars)
    tailSlice = tailChars > 0
      ? (isFileRead ? snapTailToLineBoundary(fullText, tailChars) : fullText.slice(totalChars - tailChars))
      : ''
    omitted = Math.max(0, totalChars - headSlice.length - tailSlice.length)
    if (!compactNoticeMode) {
      notice = buildNotice(headSlice, tailSlice, omitted)
      // If rebuilt notice grew slightly (e.g. extra digit or line range), trim slices once more and refresh notice
      const overflow = headSlice.length + tailSlice.length + notice.length - effectiveMaxChars
      if (overflow > 0) {
        const nextBudget = Math.max(0, effectiveMaxChars - notice.length)
        if (nextBudget === 0) {
          notice = `\n...[trimmed ${totalChars} chars]...\n`.slice(0, effectiveMaxChars)
          headSlice = ''
          tailSlice = ''
        } else {
          const nextHeadLen = Math.floor(nextBudget * (isFileRead ? 0.80 : 0.75))
          const nextTailLen = Math.max(0, nextBudget - nextHeadLen)
          headSlice = isFileRead ? snapHeadToLineBoundary(fullText, nextHeadLen) : fullText.slice(0, nextHeadLen)
          tailSlice = nextTailLen > 0
            ? (isFileRead ? snapTailToLineBoundary(fullText, nextTailLen) : fullText.slice(totalChars - nextTailLen))
            : ''
        }
        omitted = Math.max(0, totalChars - headSlice.length - tailSlice.length)
        if (nextBudget > 0) {
          const refreshed = buildNotice(headSlice, tailSlice, omitted)
          if (headSlice.length + tailSlice.length + refreshed.length <= effectiveMaxChars) {
            notice = refreshed
          }
        }
      }
    }
  }

  const trimmedText = `${headSlice}${notice}${tailSlice}`
  return {
    changed: true,
    spillPath,
    totalChars,
    omittedChars: omitted,
    content: [{ type: 'text', text: trimmedText }, ...nonTextBlocks],
  }
}
