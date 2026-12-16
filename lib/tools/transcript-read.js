import { readTranscript } from '../brain/transcript.js'
import { toLosslessJson } from '../core/fs-utils.js'

export function createTranscriptReadTool({ dshHome, sessionStates, scopeOf }) {
  return {
    name: 'transcript_read',
    description:
      'Read and filter native session transcripts (.jsonl/.json/.zst/.zstd). Use mode="scan" first for a compact seq index, then mode="full" on targeted seqs or ranges. Supports cross-session lookup via sessionId.',
    parameters: {
      sessionId: {
        type: 'string',
        description: 'Target session ID (defaults to the current session).',
      },
      mode: {
        type: 'string',
        enum: ['scan', 'full'],
        description: 'scan: compact seq index with truncation markers; full: untruncated events (capped).',
      },
      filter: {
        type: 'string',
        enum: ['all', 'error', 'user', 'tool', 'subagent'],
        description: 'Event category filter for scan mode (default: all).',
      },
      query: {
        type: 'string',
        description: 'Case-insensitive keyword substring filter.',
      },
      seqs: {
        type: 'array',
        items: { type: 'number' },
        description: 'Exact sequence numbers to fetch in full mode.',
      },
      fromSeq: {
        type: 'number',
        description: 'Inclusive start seq for scan pagination or full mode range.',
      },
      toSeq: {
        type: 'number',
        description: 'Inclusive end seq for scan pagination or full mode range.',
      },
      limit: {
        type: 'number',
        description: 'Max entries (scan default 30 / max 100; full default 8 / max 20).',
      },
      maxCharsPerEvent: {
        type: 'number',
        description: 'Max chars per event in full mode (default 4000, max 20000).',
      },
      includeRaw: {
        type: 'boolean',
        description: 'Include raw event JSON in full mode (default false).',
      },
    },
    output: {
      schema: { type: 'json', description: 'Transcript scan index or full event payload, or error object.' },
      render(_args, value) {
        if (!value?.ok) {
          return [{ type: 'text', text: `Error: ${value?.error || 'transcript_read failed'}` }]
        }
        if (value.mode === 'full') {
          const header = [
            `Transcript FULL (${value.sessionId}) — ${value.filePath}`,
            `Returned ${value.events.length}/${value.totalMatched} matched (total ${value.totalEvents})${value.capped ? ' [capped]' : ''}`,
          ].join('\n')
          const body = value.events
            .map(ev => {
              const tags = [
                `#${ev.seq}`,
                ev.type,
                ev.role ? `role=${ev.role}` : '',
                ev.toolName ? `tool=${ev.toolName}` : '',
                ev.isError ? 'ERROR' : '',
                ev.truncated ? `[truncated from ${ev.totalChars} chars]` : '',
              ].filter(Boolean).join(' ')
              return `--- ${tags} ---\n${ev.text || JSON.stringify(ev.raw)}`
            })
            .join('\n\n')
          return [{ type: 'text', text: `${header}\n\n${body}` }]
        }

        const header = [
          `Transcript SCAN (${value.sessionId}) — ${value.filePath}`,
          `Matched ${value.totalMatched}/${value.totalEvents} events${value.truncatedList ? ` (showing first ${value.entries.length})` : ''}`,
        ].join('\n')
        const lines = value.entries.map(e => {
          const meta = [
            `[${e.seq}]`,
            e.type,
            e.toolName ? `(${e.toolName})` : '',
            e.isError ? '[ERR]' : '',
            e.isSubagent ? '[SUB]' : '',
          ].filter(Boolean).join(' ')
          const trunc = e.truncated ? ` [truncated, ${e.totalChars} chars]` : ''
          return `${meta}: ${e.preview}${trunc}`
        })
        return [{ type: 'text', text: `${header}\n\n${lines.join('\n') || '(no matching events)'}` }]
      },
    },
    execute(args = {}, exec = {}) {
      const scope = exec?.agent?.ctx ? scopeOf?.(exec.agent.ctx) : null
      const state = sessionStates.resolve(scope, exec?.agent)
      const sessionId = args.sessionId || state?.sessionId || exec?.agent?.session?.id
      return toLosslessJson(readTranscript({
        dshHome,
        sessionId,
        mode: args.mode || 'scan',
        filter: args.filter || 'all',
        query: args.query || '',
        seqs: args.seqs,
        fromSeq: args.fromSeq,
        toSeq: args.toSeq,
        limit: args.limit,
        maxCharsPerEvent: args.maxCharsPerEvent,
        includeRaw: Boolean(args.includeRaw),
      }))
    },
  }
}
