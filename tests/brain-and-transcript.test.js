import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import zlib from 'node:zlib'
import { SessionStateManager } from '../lib/brain/session-state.js'
import { readTranscript } from '../lib/brain/transcript.js'
import { SessionStore } from '../lib/core/config.js'
import { createTempDir, removeTempDir, writeFixture } from './helpers/tmp.js'

test('SessionStateManager: root vs subagent scratchDir sharing and persona isolation', () => {
  const root = createTempDir('tf-brain-')
  try {
    const dataRoot = path.join(root, 'data')
    const sessionStore = new SessionStore(dataRoot)
    sessionStore.setSessionPersona('root-1', 'custom-mentor')
    const mgr = new SessionStateManager({ dataRoot, sessionStore })

    const rootScope = {}
    const rootState = mgr.bind(rootScope, {
      session: { id: 'root-1', header: { cwd: root } },
      options: { model: 'deepseek-reasoner' },
    })
    assert.equal(rootState.isSubagent, false)
    assert.equal(rootState.personaOverride, 'custom-mentor')
    assert.equal(fs.existsSync(rootState.brainDir), true)
    assert.equal(fs.existsSync(rootState.scratchDir), true)

    const subScope = {}
    const subState = mgr.bind(subScope, {
      session: {
        id: 'sub-1',
        header: {
          cwd: root,
          origin: 'subagent',
          delegationDepth: 1,
          rootSessionId: 'root-1',
          parentSessionId: 'root-1',
        },
      },
    })
    assert.equal(subState.isSubagent, true)
    assert.equal(subState.personaOverride, undefined)
    assert.equal(subState.scratchDir, rootState.scratchDir)
    assert.equal(mgr.resolve(subScope), subState)
  } finally {
    removeTempDir(root)
  }
})

test('transcript_read: decodes .jsonl, .json, and .jsonl.zstd with scan filtering and full range cap', () => {
  const root = createTempDir('tf-transcript-')
  try {
    const dshHome = path.join(root, 'dsh')
    const events = [
      { seq: 1, role: 'user', content: 'Please inspect the database connection leak' },
      { seq: 2, type: 'tool_result', toolName: 'read', content: 'A'.repeat(400) },
      { seq: 3, type: 'tool_result', toolName: 'bash', isError: true, error: 'exit code 1: ECONNREFUSED' },
      { seq: 4, type: 'subagent', toolName: 'subagent', content: 'Delegated researcher finished' },
      { seq: 5, role: 'assistant', content: 'Root cause identified in pool.js' },
    ]
    const jsonlText = events.map(e => JSON.stringify(e)).join('\n') + '\n'

    // 1. Plain .jsonl in subdirectory
    writeFixture(path.join(dshHome, 'sessions', 'session-s-plain', 'session.jsonl'), jsonlText)
    const scanErr = readTranscript({ dshHome, sessionId: 's-plain', mode: 'scan', filter: 'error' })
    assert.equal(scanErr.ok, true)
    assert.equal(scanErr.totalEvents, 5)
    assert.equal(scanErr.entries.length, 1)
    assert.equal(scanErr.entries[0].seq, 3)

    const scanAll = readTranscript({ dshHome, sessionId: 's-plain', mode: 'scan', filter: 'all', previewChars: 50 })
    assert.equal(scanAll.entries[1].truncated, true)
    assert.equal(scanAll.entries[1].totalChars, 400)

    const scanSub = readTranscript({ dshHome, sessionId: 's-plain', mode: 'scan', filter: 'subagent' })
    assert.equal(scanSub.entries.length, 1)
    assert.equal(scanSub.entries[0].seq, 4)

    const fullPick = readTranscript({ dshHome, sessionId: 's-plain', mode: 'full', seqs: [2, 3] })
    assert.equal(fullPick.ok, true)
    assert.equal(fullPick.events.length, 2)
    assert.equal(fullPick.events[0].text.length, 400)
    assert.equal(fullPick.events[0].raw, undefined, 'full mode omits raw by default to save tokens')

    const fullWithRaw = readTranscript({ dshHome, sessionId: 's-plain', mode: 'full', seqs: [2], includeRaw: true })
    assert.ok(fullWithRaw.events[0].raw && fullWithRaw.events[0].raw.seq === 2)

    // Verify per-event truncation cap in full mode
    writeFixture(
      path.join(dshHome, 'sessions', 'session-s-huge', 'session.jsonl'),
      JSON.stringify({ seq: 1, type: 'tool_result', toolName: 'read', content: 'H'.repeat(8000) }) + '\n',
    )
    const fullTrunc = readTranscript({
      dshHome,
      sessionId: 's-huge',
      mode: 'full',
      seqs: [1],
      maxCharsPerEvent: 1000,
    })
    assert.equal(fullTrunc.ok, true)
    assert.equal(fullTrunc.events[0].truncated, true)
    assert.equal(fullTrunc.events[0].totalChars, 8000)
    assert.ok(fullTrunc.events[0].text.length < 1200)
    assert.ok(fullTrunc.events[0].text.includes('truncated 7000 chars'))

    const fullRangeCap = readTranscript({ dshHome, sessionId: 's-plain', mode: 'full', fromSeq: 1, toSeq: 5, limit: 2 })
    assert.equal(fullRangeCap.events.length, 2)
    assert.equal(fullRangeCap.capped, true)

    // 2. Zstandard compressed .jsonl.zstd (using Node >=22.15 built-in zstdCompressSync)
    if (typeof zlib.zstdCompressSync === 'function') {
      const zstDir = path.join(dshHome, 'sessions', 's-zstd')
      fs.mkdirSync(zstDir, { recursive: true })
      fs.writeFileSync(path.join(zstDir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(jsonlText)))
      const zstScan = readTranscript({ dshHome, sessionId: 's-zstd', mode: 'scan', query: 'pool.js' })
      assert.equal(zstScan.ok, true)
      assert.equal(zstScan.entries.length, 1)
      assert.equal(zstScan.entries[0].seq, 5)
    }

    // 3. Plain .json transcript
    writeFixture(
      path.join(dshHome, 'sessions', 's-json.json'),
      JSON.stringify({ events: [{ role: 'user', content: 'hello json' }] }),
    )
    const jsonScan = readTranscript({ dshHome, sessionId: 's-json', mode: 'scan', filter: 'user' })
    assert.equal(jsonScan.ok, true)
    assert.equal(jsonScan.entries.length, 1)
    assert.equal(jsonScan.entries[0].preview, 'hello json')
  } finally {
    removeTempDir(root)
  }
})
