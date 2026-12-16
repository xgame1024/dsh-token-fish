import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { applyToolOutputSpillGuard } from '../lib/hooks/output-spill.js'
import { createTempDir, removeTempDir, writeFixture } from './helpers/tmp.js'

test('output-spill: spills oversized pwsh output to scratchDir and returns head + tail + pointer', () => {
  const root = createTempDir('tf-spill-')
  try {
    const scratchDir = path.join(root, 'brain', 'sess-1', 'scratch')
    const headMarker = 'HEAD_START_' + 'A'.repeat(4500)
    const middle = 'MID_NOISE_' + 'M'.repeat(20000)
    const tailMarker = 'B'.repeat(1500) + '_TAIL_END'
    const huge = `${headMarker}${middle}${tailMarker}`
    const imageBlock = { type: 'image', url: 'data:image/png;base64,AAA' }

    const res = applyToolOutputSpillGuard({
      toolName: 'pwsh',
      args: { command: 'node dump.js' },
      callId: 'call_00_abc123',
      contentBlocks: [{ type: 'text', text: huge }, imageBlock],
      sessionState: { cwd: root, scratchDir },
      maxChars: 10000,
    })

    assert.equal(res.changed, true)
    assert.ok(res.spillPath)
    assert.equal(fs.existsSync(res.spillPath), true)
    assert.equal(fs.readFileSync(res.spillPath, 'utf8'), huge)
    assert.equal(res.content.length, 2)
    assert.deepEqual(res.content[1], imageBlock)

    const outText = res.content[0].text
    assert.ok(outText.length < 7000, `Expected compact output, got ${outText.length}`)
    assert.ok(outText.startsWith('HEAD_START_'))
    assert.ok(outText.endsWith('_TAIL_END'))
    assert.ok(outText.includes(res.spillPath))
  } finally {
    removeTempDir(root)
  }
})

test('output-spill: trims oversized read output pointing to existing source file without duplicating on disk', () => {
  const root = createTempDir('tf-spill-read-')
  try {
    const scratchDir = path.join(root, 'brain', 'sess-2', 'scratch')
    const srcFile = writeFixture(path.join(root, 'big.js'), 'X'.repeat(30000))

    const res = applyToolOutputSpillGuard({
      toolName: 'read',
      args: { path: srcFile },
      callId: 'call_read_1',
      contentBlocks: [{ type: 'text', text: '1: ' + 'X'.repeat(30000) }],
      sessionState: { cwd: root, scratchDir },
      maxChars: 10000,
    })

    assert.equal(res.changed, true)
    assert.equal(res.spillPath, null)
    assert.equal(fs.existsSync(path.join(scratchDir, 'tool-outputs')), false)
    assert.ok(res.content[0].text.includes(srcFile))
    assert.ok(res.content[0].text.includes('offset'))
    assert.ok(res.content[0].text.length <= 10000)
  } finally {
    removeTempDir(root)
  }
})

test('output-spill: read default cap is 18000, snaps to line boundaries, and reports exact omitted line range', () => {
  const root = createTempDir('tf-spill-read-lines-')
  try {
    const scratchDir = path.join(root, 'brain', 'sess-lines', 'scratch')
    const srcFile = writeFixture(path.join(root, 'module.js'), 'export const ok = true\n')

    // 15K read stays untouched under default 18000 cap
    const mediumLines = Array.from({ length: 240 }, (_, i) => `${i + 1}: const line_${i + 1} = "${'a'.repeat(40)}"`).join('\n')
    assert.ok(mediumLines.length > 10000 && mediumLines.length < 18000)
    const medRes = applyToolOutputSpillGuard({
      toolName: 'read',
      args: { file_path: srcFile },
      callId: 'r-med',
      contentBlocks: [{ type: 'text', text: mediumLines }],
      sessionState: { cwd: root, scratchDir },
    })
    assert.equal(medRes.changed, false)

    // 28K numbered read trims cleanly on line boundaries with exact omitted line numbers
    const hugeLines = Array.from({ length: 450 }, (_, i) => `${i + 1}: const item_${i + 1} = "${'x'.repeat(45)}"`).join('\n')
    assert.ok(hugeLines.length > 22000)
    const hugeRes = applyToolOutputSpillGuard({
      toolName: 'read',
      args: { file_path: srcFile },
      callId: 'r-huge',
      contentBlocks: [{ type: 'text', text: hugeLines }],
      sessionState: { cwd: root, scratchDir },
    })
    assert.equal(hugeRes.changed, true)
    assert.equal(hugeRes.spillPath, null)
    const out = hugeRes.content[0].text
    assert.ok(out.length <= 18000, `Expected <= 18000, got ${out.length}`)
    const m = out.match(/\(omitted lines (\d+)-(\d+)\)/)
    assert.ok(m, `Expected exact omitted line range in notice, got: ${out.slice(out.indexOf('Token Fish') - 20, out.indexOf('Token Fish') + 180)}`)
    const omittedStart = Number(m[1])
    const omittedEnd = Number(m[2])
    assert.ok(omittedEnd > omittedStart)
    assert.ok(out.includes(`offset: ${omittedStart}`))
    // Verify clean line boundary (line before omittedStart ends intact with quote)
    assert.ok(out.includes(`${omittedStart - 1}: const item_${omittedStart - 1} = "${'x'.repeat(45)}"`))
    assert.ok(out.includes(`${omittedEnd + 1}: const item_${omittedEnd + 1} = "${'x'.repeat(45)}"`))

    // Small read cap forcing secondary shrink MUST rebuild notice with accurate omitted line range & count
    const smallCapRes = applyToolOutputSpillGuard({
      toolName: 'read',
      args: { file_path: srcFile },
      callId: 'r-small-shrink',
      contentBlocks: [{ type: 'text', text: `<path>${srcFile}</path>\n<content>\n${hugeLines}\n</content>` }],
      sessionState: { cwd: root, scratchDir },
      readMaxChars: 1200,
    })
    assert.equal(smallCapRes.changed, true)
    const smallOut = smallCapRes.content[0].text
    assert.ok(smallOut.length <= 1200, `Expected <= 1200, got ${smallOut.length}`)
    const sm = smallOut.match(/trimmed (\d+) of (\d+) chars \(omitted lines (\d+)-(\d+)\)/)
    assert.ok(sm, `Expected rebuilt notice with exact omitted lines, got: ${smallOut}`)
    assert.equal(Number(sm[1]), smallCapRes.omittedChars)
    const sStart = Number(sm[3])
    const sEnd = Number(sm[4])
    assert.ok(smallOut.includes(`${sStart - 1}: const item_${sStart - 1}`))
    assert.ok(smallOut.includes(`${sEnd + 1}: const item_${sEnd + 1}`))

    // run_code default cap is 12000 and spills oversized output to scratchDir
    const ptcOk = applyToolOutputSpillGuard({
      toolName: 'run_code',
      args: { code: 'inspect("ok")' },
      callId: 'rc-ok',
      contentBlocks: [{ type: 'text', text: 'P'.repeat(10000) }],
      sessionState: { cwd: root, scratchDir },
    })
    assert.equal(ptcOk.changed, false)

    const ptcHuge = applyToolOutputSpillGuard({
      toolName: 'run_code',
      args: { code: 'inspect(huge)' },
      callId: 'rc-huge',
      contentBlocks: [{ type: 'text', text: 'P'.repeat(15000) }],
      sessionState: { cwd: root, scratchDir },
    })
    assert.equal(ptcHuge.changed, true)
    assert.ok(ptcHuge.spillPath && ptcHuge.spillPath.includes('run_code-rc-huge'))
    assert.equal(fs.readFileSync(ptcHuge.spillPath, 'utf8'), 'P'.repeat(15000))
    assert.ok(ptcHuge.content[0].text.length <= 12000)
  } finally {
    removeTempDir(root)
  }
})

test('output-spill: skips small outputs, disabled maxChars=0, and non-eligible tools', () => {
  const root = createTempDir('tf-spill-skip-')
  try {
    const scratchDir = path.join(root, 'scratch')
    const blocks = [{ type: 'text', text: 'Z'.repeat(5000) }]

    const small = applyToolOutputSpillGuard({
      toolName: 'pwsh',
      args: {},
      callId: 'c1',
      contentBlocks: blocks,
      sessionState: { cwd: root, scratchDir },
      maxChars: 10000,
    })
    assert.equal(small.changed, false)

    const disabled = applyToolOutputSpillGuard({
      toolName: 'pwsh',
      args: {},
      callId: 'c2',
      contentBlocks: [{ type: 'text', text: 'Z'.repeat(25000) }],
      sessionState: { cwd: root, scratchDir },
      maxChars: 0,
    })
    assert.equal(disabled.changed, false)

    const ineligible = applyToolOutputSpillGuard({
      toolName: 'edit',
      args: {},
      callId: 'c3',
      contentBlocks: [{ type: 'text', text: 'Z'.repeat(25000) }],
      sessionState: { cwd: root, scratchDir },
      maxChars: 10000,
    })
    assert.equal(ineligible.changed, false)

    // Differentiated defaults: pwsh trimmed at 6000 while read allows up to 8000
    const src7k = writeFixture(path.join(root, 'med.js'), 'M'.repeat(7000))
    const pwsh7k = applyToolOutputSpillGuard({
      toolName: 'pwsh',
      args: {},
      callId: 'c4',
      contentBlocks: [{ type: 'text', text: 'M'.repeat(7000) }],
      sessionState: { cwd: root, scratchDir },
      maxChars: 6000,
      readMaxChars: 8000,
    })
    assert.equal(pwsh7k.changed, true)
    assert.ok(pwsh7k.content[0].text.length < 4200)

    const read7k = applyToolOutputSpillGuard({
      toolName: 'read',
      args: { path: src7k },
      callId: 'c5',
      contentBlocks: [{ type: 'text', text: 'M'.repeat(7000) }],
      sessionState: { cwd: root, scratchDir },
      maxChars: 6000,
      readMaxChars: 8000,
    })
    assert.equal(read7k.changed, false)
  } finally {
    removeTempDir(root)
  }
})
