import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { ConfigManager } from '../lib/core/config.js'
import { PromptAssembler } from '../lib/prompt/assembler.js'
import { createTempDir, removeTempDir, writeFixture } from './helpers/tmp.js'

test('PromptAssembler: template override, single-pass substitution, FNV-1a string reuse, and subagent persona=none', () => {
  const root = createTempDir('tf-prompt-')
  try {
    const repo = path.join(root, 'repo')
    const dataRoot = path.join(root, 'data')
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true })

    writeFixture(
      path.join(dataRoot, 'prompts', 'default.md'),
      'LANG:\n{{language}}\n\nPERSONA:\n{{persona}}\n\nBODIES:\n{{rules.bodies}}\n\nINDEX:\n{{rules.index}}\n',
    )
    writeFixture(path.join(dataRoot, 'personas', 'fish.md'), 'Big Fatty Fish Persona')
    // Include literal {{persona}} inside a rule to verify zero double-interpolation
    writeFixture(path.join(repo, 'AGENTS.md'), 'Literal token {{persona}} must stay untouched.')

    const configManager = new ConfigManager(dataRoot)
    configManager.ensureBootstrap()
    const assembler = new PromptAssembler({ dataRoot, configManager })

    const first = assembler.assemble({ cwd: repo, cacheKey: 'k1' })
    const second = assembler.assemble({ cwd: repo, cacheKey: 'k1' })

    assert.equal(first.cacheHit, false)
    assert.equal(second.cacheHit, true)
    // Exact string instance reuse when hash matches
    assert.equal(first.text, second.text)
    assert.ok(first.text.includes('Big Fatty Fish Persona'))
    assert.ok(first.text.includes('Literal token {{persona}} must stay untouched.'))

    // Subagent gets no persona
    const sub = assembler.assemble({ cwd: repo, isSubagent: true, cacheKey: 'k-sub' })
    assert.equal(sub.persona.id, 'none')
    assert.ok(!sub.text.includes('Big Fatty Fish Persona'))

    // Switching persona invalidates cache and reports changed block
    const changed = assembler.assemble({ cwd: repo, personaOverride: 'none', cacheKey: 'k1' })
    assert.equal(changed.cacheHit, false)
    assert.ok(changed.changedBlocks.includes('persona'))

    // prompt_inspect summary / template / rendered
    const summary = assembler.inspect({ cwd: repo, show: 'summary' })
    assert.equal(summary.show, 'summary')
    assert.equal(summary.template.overridden, true)
    assert.ok(summary.rules.inlined.length >= 1)

    const tmpl = assembler.inspect({ cwd: repo, show: 'template' })
    assert.ok(tmpl.content.includes('{{rules.bodies}}'))
  } finally {
    removeTempDir(root)
  }
})
