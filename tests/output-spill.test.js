import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { applyToolOutputSpillGuard } from '../lib/hooks/output-spill.js'
import { createTempDir, removeTempDir } from './helpers/tmp.js'

function parseDescriptor(res) {
  return JSON.parse(res.content[0].text)
}

test('output-spill: oversized output is preserved verbatim and replaced by an artifact descriptor', () => {
  const root = createTempDir('tf-spill-artifact-')
  try {
    const scratchDir = path.join(root, 'scratch')
    const raw = `HEAD\n${'payload-中文-'.repeat(400)}\nTAIL`
    const imageBlock = { type: 'image', url: 'data:image/png;base64,AAA' }
    const res = applyToolOutputSpillGuard({
      toolName: 'hithink_finance',
      callId: 'call-1',
      contentBlocks: [{ type: 'text', text: raw }, imageBlock],
      sessionState: { cwd: root, scratchDir },
      maxChars: 1000,
    })
    assert.equal(res.changed, true)
    assert.ok(res.spillPath && fs.existsSync(res.spillPath))
    assert.equal(fs.readFileSync(res.spillPath, 'utf8'), raw)
    assert.equal(res.totalChars, raw.length)
    assert.equal(res.bytes, Buffer.byteLength(raw, 'utf8'))
    const descriptor = parseDescriptor(res)
    assert.equal(descriptor.$tokenFish, 'output-artifact/v1')
    assert.equal(descriptor.status, 'incomplete')
    assert.equal(descriptor.complete, false)
    assert.equal(descriptor.tool, 'hithink_finance')
    assert.equal(descriptor.totalChars, raw.length)
    assert.equal(descriptor.artifact.path, res.spillPath)
    assert.equal(descriptor.artifact.bytes, Buffer.byteLength(raw, 'utf8'))
    assert.equal(descriptor.artifact.sha256, crypto.createHash('sha256').update(raw, 'utf8').digest('hex'))
    assert.deepEqual(res.content.slice(1), [imageBlock])
    assert.ok(!res.content[0].text.includes('HEAD'))
    assert.ok(!res.content[0].text.includes('Token Fish trimmed'))
  } finally {
    removeTempDir(root)
  }
})

test('output-spill: applies to every tool, including tools outside the old preview whitelist', () => {
  const root = createTempDir('tf-spill-any-tool-')
  try {
    const scratchDir = path.join(root, 'scratch')
    for (const toolName of ['edit', 'memory', 'hithink_finance', 'run_code']) {
      const raw = `${toolName}:${'x'.repeat(3000)}`
      const res = applyToolOutputSpillGuard({
        toolName,
        callId: `call-${toolName}`,
        contentBlocks: [{ type: 'text', text: raw }],
        sessionState: { cwd: root, scratchDir },
        maxChars: 500,
      })
      assert.equal(res.changed, true, toolName)
      assert.equal(fs.readFileSync(res.spillPath, 'utf8'), raw)
      const descriptor = parseDescriptor(res)
      assert.equal(descriptor.tool, toolName)
      assert.equal(descriptor.artifact.path, res.spillPath)
    }
  } finally {
    removeTempDir(root)
  }
})

test('output-spill: leaves outputs within budget untouched, including disabled maxChars=0 and textless results', () => {
  const root = createTempDir('tf-spill-skip-')
  try {
    const scratchDir = path.join(root, 'scratch')
    const small = applyToolOutputSpillGuard({
      toolName: 'pwsh',
      callId: 'c1',
      contentBlocks: [{ type: 'text', text: 'Z'.repeat(1000) }],
      sessionState: { cwd: root, scratchDir },
      maxChars: 10000,
    })
    assert.equal(small.changed, false)

    const disabled = applyToolOutputSpillGuard({
      toolName: 'pwsh',
      callId: 'c2',
      contentBlocks: [{ type: 'text', text: 'Z'.repeat(25000) }],
      sessionState: { cwd: root, scratchDir },
      maxChars: 0,
    })
    assert.equal(disabled.changed, false)

    const textless = applyToolOutputSpillGuard({
      toolName: 'pwsh',
      callId: 'c3',
      contentBlocks: [{ type: 'image', url: 'data:image/png;base64,AAA' }],
      sessionState: { cwd: root, scratchDir },
      maxChars: 10,
    })
    assert.equal(textless.changed, false)
  } finally {
    removeTempDir(root)
  }
})

test('output-spill: keeps per-tool default and explicit budgets', () => {
  const root = createTempDir('tf-spill-budgets-')
  try {
    const scratchDir = path.join(root, 'scratch')
    const run = (toolName, text, extra = {}) => applyToolOutputSpillGuard({
      toolName,
      callId: `${toolName}-${text.length}`,
      contentBlocks: [{ type: 'text', text }],
      sessionState: { cwd: root, scratchDir },
      ...extra,
    })

    assert.equal(run('read', 'R'.repeat(3000)).changed, false, 'default read budget is 4000')
    assert.equal(run('read', 'R'.repeat(5000)).changed, true)
    assert.equal(run('run_code', 'P'.repeat(1500)).changed, false, 'default PTC budget is 2000')
    assert.equal(run('run_code', 'P'.repeat(2500)).changed, true)
    assert.equal(run('explore', 'E'.repeat(3000)).changed, false, 'default explore budget is 4000')
    assert.equal(run('explore', 'E'.repeat(5000)).changed, true)
    assert.equal(run('pwsh', 'T'.repeat(1000)).changed, false, 'default tool budget is 1500')
    assert.equal(run('pwsh', 'T'.repeat(2000)).changed, true)

    assert.equal(run('pwsh', 'T'.repeat(7000), { maxChars: 6000, readMaxChars: 8000 }).changed, true)
    assert.equal(run('read', 'R'.repeat(7000), { maxChars: 6000, readMaxChars: 8000 }).changed, false)
    assert.equal(run('run_code', 'P'.repeat(7000), { ptcMaxChars: 8000 }).changed, false)
    assert.equal(run('explore', 'E'.repeat(7000), { exploreMaxChars: 8000 }).changed, false)
  } finally {
    removeTempDir(root)
  }
})

test('output-spill: artifact descriptor stays valid JSON under a tight budget', () => {
  const root = createTempDir('tf-spill-tiny-')
  try {
    const scratchDir = path.join(root, 'scratch')
    const raw = 'y'.repeat(2000)
    const res = applyToolOutputSpillGuard({
      toolName: 'pwsh',
      callId: 'tiny',
      contentBlocks: [{ type: 'text', text: raw }],
      sessionState: { cwd: root, scratchDir },
      maxChars: 200,
    })
    assert.equal(res.changed, true)
    assert.ok(res.content[0].text.length <= 200, `got ${res.content[0].text.length}`)
    const descriptor = parseDescriptor(res)
    assert.equal(descriptor.$tokenFish, 'output-artifact/v1')
    assert.equal(descriptor.status, 'incomplete')
    assert.equal(fs.readFileSync(res.spillPath, 'utf8'), raw)
  } finally {
    removeTempDir(root)
  }
})

test('output-spill: spill failure still returns a valid error descriptor without slicing payload', () => {
  const root = createTempDir('tf-spill-fail-')
  try {
    const raw = 'Q'.repeat(5000)
    const res = applyToolOutputSpillGuard({
      toolName: 'hithink_finance',
      callId: 'fail',
      contentBlocks: [{ type: 'text', text: raw }],
      sessionState: { cwd: root },
      maxChars: 500,
    })
    assert.equal(res.changed, true)
    assert.equal(res.spillPath, null)
    const descriptor = parseDescriptor(res)
    assert.equal(descriptor.$tokenFish, 'output-artifact/v1')
    assert.equal(descriptor.status, 'error')
    assert.equal(descriptor.artifact, null)
    assert.equal(descriptor.totalChars, raw.length)
    assert.ok(!res.content[0].text.includes('QQQQ'))
  } finally {
    removeTempDir(root)
  }
})

test('output-spill: subagent artifacts are isolated under their sessionId', () => {
  const root = createTempDir('tf-spill-subagent-')
  try {
    const scratchDir = path.join(root, 'scratch')
    const res = applyToolOutputSpillGuard({
      toolName: 'pwsh',
      callId: 'sub',
      contentBlocks: [{ type: 'text', text: 'S'.repeat(3000) }],
      sessionState: { cwd: root, scratchDir, isSubagent: true, sessionId: 'sub-42' },
      maxChars: 200,
    })
    assert.equal(res.changed, true)
    assert.ok(res.spillPath.includes('sub-42'))
    assert.ok(fs.existsSync(res.spillPath))
  } finally {
    removeTempDir(root)
  }
})
