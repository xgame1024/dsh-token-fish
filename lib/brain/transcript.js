import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

const LOG_EXT_RE = /\.(?:jsonl|json|jsonl\.zst|jsonl\.zstd|zst|zstd)$/i
const ZSTD_EXT_RE = /\.zstd?$/i
const ZSTD_MAGIC = 0xFD2FB528
const ZSTD_SKIPPABLE_MAGIC_MIN = 0x184D2A50
const ZSTD_SKIPPABLE_MAGIC_MAX = 0x184D2A5F

/**
 * Scan concatenated RFC 8878 Zstandard frames (used by DSH v4 `session.v4.jsonl.zstd`).
 */
export function scanZstdFrames(buffer) {
  const frames = []
  let offset = 0

  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    const magic = buffer.readUInt32LE(offset)

    // Skippable frame
    if (magic >= ZSTD_SKIPPABLE_MAGIC_MIN && magic <= ZSTD_SKIPPABLE_MAGIC_MAX) {
      if (buffer.length - offset < 8) return { frames, tornStart: start }
      const skipSize = buffer.readUInt32LE(offset + 4)
      if (buffer.length - offset < 8 + skipSize) return { frames, tornStart: start }
      offset += 8 + skipSize
      continue
    }

    if (magic !== ZSTD_MAGIC) {
      throw new Error(`Invalid Zstandard frame magic at byte ${offset}`)
    }
    offset += 4

    if (offset >= buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 0x18) !== 0) {
      throw new Error(`Invalid Zstandard reserved frame-header bit at byte ${offset - 1}`)
    }

    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0
      ? (singleSegment ? 1 : 0)
      : (1 << contentSizeFlag)
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start }
    offset += remainingHeaderBytes

    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 0x03
      const blockSize = blockHeader >>> 3
      if (blockType === 0x03) {
        throw new Error(`Invalid Zstandard reserved block type at byte ${offset - 3}`)
      }
      const payloadBytes = blockType === 0x01 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start }
      offset += payloadBytes
      if (lastBlock) break
    }

    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset })
  }

  return { frames }
}

export function decompressZstdConcat(buf) {
  const { frames, tornStart } = scanZstdFrames(buf)
  const chunks = []
  for (const { start, end } of frames) {
    chunks.push(zlib.zstdDecompressSync(buf.subarray(start, end)))
  }
  if (tornStart !== undefined && tornStart < buf.length && zlib.constants?.ZSTD_e_flush !== undefined) {
    try {
      const recovered = zlib.zstdDecompressSync(buf.subarray(tornStart), {
        finishFlush: zlib.constants.ZSTD_e_flush,
      })
      if (recovered?.length) chunks.push(recovered)
    } catch {
      // Ignore unrecoverable torn trailing frame
    }
  }
  return Buffer.concat(chunks).toString('utf8')
}

function stripLogExt(fileName) {
  return String(fileName || '').replace(
    /(?:\.v\d+)?\.(?:jsonl\.zstd|jsonl\.zst|jsonl|json\.zstd|json\.zst|json|zstd|zst)$/i,
    '',
  )
}

function scoreNameMatch(name, sessionId) {
  const bareId = sessionId.startsWith('session-') ? sessionId.slice('session-'.length) : sessionId
  const candidates = bareId && bareId !== sessionId
    ? [sessionId, bareId, `session-${bareId}`]
    : [sessionId, `session-${sessionId}`]

  if (candidates.includes(name)) return 2
  const stem = stripLogExt(name)
  if (candidates.includes(stem)) return 2
  return 0
}

function collectSessionLogFiles(sessionsRoot, sessionId) {
  const sid = String(sessionId || '').trim()
  if (!sessionsRoot || !sid || sid === '.' || sid === '..' || !fs.existsSync(sessionsRoot)) return []
  const matches = []

  const walk = (dir, depth, parentDirMatched) => {
    if (depth > 3) return
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }

    for (const ent of entries) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) {
        // Only direct session directory exact match marks its immediate log files;
        // never propagate fuzzy ancestor/project directory matches.
        const exactDirRank = scoreNameMatch(ent.name, sid)
        walk(full, depth + 1, exactDirRank)
      } else if (ent.isFile() && LOG_EXT_RE.test(ent.name)) {
        const fileRank = scoreNameMatch(ent.name, sid)
        const rank = Math.max(parentDirMatched, fileRank)
        if (rank > 0) {
          try {
            const st = fs.statSync(full)
            matches.push({ path: full, rank, mtimeMs: st.mtimeMs, size: st.size })
          } catch {
            // ignore
          }
        }
      }
    }
  }

  walk(sessionsRoot, 0, 0)
  matches.sort((a, b) => b.rank - a.rank || b.mtimeMs - a.mtimeMs)
  return matches
}

export function locateSessionTranscript(dshHome, sessionId) {
  const sessionsRoot = path.join(dshHome, 'sessions')
  const files = collectSessionLogFiles(sessionsRoot, sessionId)
  return files[0]?.path || null
}

export function decodeTranscriptFile(filePath) {
  let rawText
  if (ZSTD_EXT_RE.test(filePath)) {
    const buf = fs.readFileSync(filePath)
    if (typeof zlib.zstdDecompressSync === 'function') {
      rawText = decompressZstdConcat(buf)
    } else {
      rawText = execFileSync('zstd', ['-dc', filePath], {
        maxBuffer: 64 * 1024 * 1024,
        encoding: 'utf8',
      })
    }
  } else {
    rawText = fs.readFileSync(filePath, 'utf8')
  }

  if (rawText.charCodeAt(0) === 0xfeff) {
    rawText = rawText.slice(1)
  }

  const trimmed = rawText.trim()
  if (!trimmed) return []

  if (/\.json(?:\.zstd?)?$/i.test(filePath)) {
    const parsed = JSON.parse(trimmed)
    const arr = Array.isArray(parsed)
      ? parsed
      : (Array.isArray(parsed?.events) ? parsed.events
        : (Array.isArray(parsed?.messages) ? parsed.messages
          : (Array.isArray(parsed?.entries) ? parsed.entries : [parsed])))
    return arr.map((ev, idx) => normalizeEvent(ev, idx + 1))
  }

  const events = []
  const lines = rawText.split(/\r?\n/)
  let lineIdx = 0
  for (const line of lines) {
    const t = line.trim()
    if (!t) continue
    lineIdx++
    try {
      const parsed = JSON.parse(t)
      events.push(normalizeEvent(parsed, lineIdx))
    } catch {
      // Skip corrupted/partial trailing line
    }
  }
  return events
}

function extractText(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value
      .map(block => {
        if (typeof block === 'string') return block
        if (block && typeof block === 'object') {
          if (typeof block.text === 'string') return block.text
          if (typeof block.content === 'string') return block.content
          if (block.type === 'tool_use' || block.type === 'tool_call' || block.type === 'tool-call') {
            const name = block.name || block.toolName || 'tool'
            const toolArgs = block.input ?? block.arguments ?? block.args ?? {}
            return `[call ${name}] ${typeof toolArgs === 'string' ? toolArgs : JSON.stringify(toolArgs)}`
          }
          return JSON.stringify(block)
        }
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  if (typeof value === 'object') {
    if (typeof value.text === 'string') return value.text
    if (value.content !== undefined) return extractText(value.content)
    if (typeof value.message === 'string') return value.message
    if (value.message !== undefined) return extractText(value.message)
    return JSON.stringify(value)
  }
  return String(value)
}

function normalizeEvent(raw, fallbackSeq) {
  const obj = raw && typeof raw === 'object' ? raw : { text: String(raw) }
  const data = obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data) ? obj.data : null
  const seq = typeof obj.seq === 'number' && Number.isFinite(obj.seq)
    ? obj.seq
    : (obj.type === 'session' ? 0 : fallbackSeq)
  const type = String(obj.type || obj.kind || obj.role || 'event')
  const typeLower = type.toLowerCase()

  const inferredRole =
    type === 'user/message' ? 'user'
      : type === 'assistant/message' ? 'assistant'
        : type === 'system/message' ? 'system'
          : type === 'developer/message' ? 'developer'
            : type === 'tool/result' ? 'tool'
              : ''
  const role = String(obj.role || obj.message?.role || data?.role || data?.message?.role || inferredRole)

  const toolName = String(
    obj.toolName ||
    obj.name ||
    obj.tool?.name ||
    obj.tool ||
    data?.toolName ||
    data?.name ||
    data?.message?.toolName ||
    data?.message?.name ||
    (type.startsWith('tool/ptc-dispatch') ? 'run_code' : ''),
  )

  const isError = Boolean(
    obj.isError ||
    obj.error ||
    data?.isError ||
    data?.error ||
    data?.message?.isError ||
    (type === 'turn/end' && data?.reason?.kind === 'error') ||
    typeLower.includes('error'),
  )
  const isSubagent = Boolean(
    obj.subagent ||
    obj.origin === 'subagent' ||
    data?.origin === 'subagent' ||
    toolName === 'subagent' ||
    toolName === 'subagent_fork' ||
    typeLower.includes('subagent') ||
    type.startsWith('tool-workflow/'),
  )
  const isUser = role === 'user' || type === 'user' || type === 'user_message' || type === 'user/message'
  const isTool = Boolean(
    toolName ||
    role === 'tool' ||
    typeLower.includes('tool'),
  )

  let primaryText
  if (type === 'session') {
    primaryText = `session ${obj.id || ''} (v${obj.version ?? '?'}, cwd=${obj.cwd || ''})`.trim()
  } else if (type === 'tool/call' && data) {
    const argStr = typeof data.arguments === 'string'
      ? data.arguments
      : JSON.stringify(data.arguments ?? {})
    primaryText = `[call ${data.name || toolName || 'tool'}] ${argStr}`
  } else if (type === 'turn/end' && data?.reason) {
    const errPart = data.reason.error ? ` — ${extractText(data.reason.error)}` : ''
    primaryText = `turn ${data.turn ?? ''} ended: ${data.reason.kind || 'unknown'}${errPart}`.trim()
  } else {
    primaryText = extractText(
      obj.content ??
      obj.message?.content ??
      data?.content ??
      data?.message?.content ??
      obj.text ??
      data?.text ??
      obj.reason ??
      data?.reason ??
      obj.error ??
      data?.error ??
      obj.result ??
      data?.result ??
      '',
    )
  }

  return {
    seq,
    type,
    role,
    toolName,
    isError,
    isSubagent,
    isUser,
    isTool,
    text: primaryText,
    raw: obj,
  }
}

function matchesFilter(ev, filter, queryLower) {
  if (filter === 'error' && !ev.isError) return false
  if (filter === 'user' && !ev.isUser) return false
  if (filter === 'tool' && !ev.isTool) return false
  if (filter === 'subagent' && !ev.isSubagent) return false

  if (queryLower) {
    const haystack = `${ev.type} ${ev.role} ${ev.toolName} ${ev.text}`.toLowerCase()
    if (!haystack.includes(queryLower)) return false
  }
  return true
}

export function readTranscript({
  dshHome,
  sessionId,
  mode = 'scan',
  filter = 'all',
  query = '',
  seqs,
  fromSeq,
  toSeq,
  limit,
  previewChars = 140,
  maxCharsPerEvent = 4000,
  maxTotalChars = 16000,
  includeRaw = false,
}) {
  if (!sessionId) {
    return { ok: false, error: 'Missing sessionId for transcript_read.' }
  }

  const filePath = locateSessionTranscript(dshHome, sessionId)
  if (!filePath) {
    return {
      ok: false,
      error: `No transcript found for session "${sessionId}" under ${path.join(dshHome, 'sessions')}.`,
    }
  }

  let events
  try {
    events = decodeTranscriptFile(filePath)
  } catch (err) {
    return {
      ok: false,
      error: `Failed to decode transcript "${filePath}": ${err?.message || String(err)}`,
    }
  }
  const queryLower = String(query || '').trim().toLowerCase()
  const hasFrom = fromSeq !== undefined && fromSeq !== null && fromSeq !== ''
  const hasTo = toSeq !== undefined && toSeq !== null && toSeq !== ''
  const parsedFrom = hasFrom ? Number(fromSeq) : -Infinity
  const parsedTo = hasTo ? Number(toSeq) : Infinity
  if ((hasFrom && !Number.isFinite(parsedFrom)) || (hasTo && !Number.isFinite(parsedTo))) {
    return {
      ok: false,
      error: `Invalid seq range: fromSeq=${String(fromSeq)}, toSeq=${String(toSeq)}.`,
    }
  }

  if (mode === 'full') {
    const maxItems = Math.min(Math.max(1, Number(limit) || 8), 20)
    const perEventCap = Math.min(Math.max(200, Number(maxCharsPerEvent) || 4000), 20000)
    const totalCap = Math.min(Math.max(perEventCap, Number(maxTotalChars) || 16000), 40000)

    let selected
    if (Array.isArray(seqs)) {
      const seqSet = new Set(seqs.map(Number).filter(Number.isFinite))
      selected = seqSet.size > 0 ? events.filter(ev => seqSet.has(ev.seq)) : []
    } else if (hasFrom || hasTo) {
      selected = events.filter(ev => ev.seq >= parsedFrom && ev.seq <= parsedTo)
    } else {
      selected = events
    }

    if (filter !== 'all' || queryLower) {
      selected = selected.filter(ev => matchesFilter(ev, filter, queryLower))
    }

    const totalMatched = selected.length
    const outEvents = []
    let usedChars = 0
    let hitCap = false

    for (const ev of selected) {
      if (outEvents.length >= maxItems) {
        hitCap = true
        break
      }
      const rawText = ev.text || JSON.stringify(ev.raw ?? {})
      const totalChars = rawText.length
      let text = rawText
      let truncated = false

      const remaining = totalCap - usedChars
      if (outEvents.length > 0 && remaining < 200) {
        hitCap = true
        break
      }

      const effectiveCap = Math.min(perEventCap, Math.max(200, remaining))
      if (text.length > effectiveCap) {
        const head = Math.floor(effectiveCap * 0.75)
        const tail = Math.max(0, effectiveCap - head)
        text = `${text.slice(0, head)}\n...[truncated ${totalChars - effectiveCap} chars]...\n${text.slice(text.length - tail)}`
        truncated = true
      }
      usedChars += text.length

      outEvents.push({
        seq: ev.seq,
        type: ev.type,
        ...(ev.role ? { role: ev.role } : {}),
        ...(ev.toolName ? { toolName: ev.toolName } : {}),
        ...(ev.isError ? { isError: true } : {}),
        text,
        ...(truncated ? { truncated: true, totalChars } : {}),
        ...(includeRaw ? { raw: ev.raw } : {}),
      })
    }

    return {
      ok: true,
      mode: 'full',
      sessionId,
      filePath,
      totalEvents: events.length,
      totalMatched,
      capped: hitCap || totalMatched > outEvents.length,
      events: outEvents,
    }
  }

  // Default: compact 'scan' mode (supports optional fromSeq / toSeq pagination)
  const maxItems = Math.min(Math.max(1, Number(limit) || 30), 100)
  const matched = events.filter(
    ev => ev.seq >= parsedFrom && ev.seq <= parsedTo && matchesFilter(ev, filter, queryLower),
  )
  const slice = matched.slice(0, maxItems)

  return {
    ok: true,
    mode: 'scan',
    sessionId,
    filePath,
    totalEvents: events.length,
    totalMatched: matched.length,
    truncatedList: matched.length > slice.length,
    entries: slice.map(ev => {
      const clean = ev.text.replace(/\s+/g, ' ').trim()
      const truncated = clean.length > previewChars
      const preview = truncated ? `${clean.slice(0, previewChars)}…` : clean
      return {
        seq: ev.seq,
        type: ev.type,
        ...(ev.role ? { role: ev.role } : {}),
        ...(ev.toolName ? { toolName: ev.toolName } : {}),
        ...(ev.isError ? { isError: true } : {}),
        ...(ev.isSubagent ? { isSubagent: true } : {}),
        preview,
        truncated,
        totalChars: clean.length,
      }
    }),
  }
}
