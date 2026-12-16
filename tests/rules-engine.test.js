import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { DEFAULT_RULES_BUDGET_TOKENS, estimateTokens } from '../lib/core/tokens.js'
import { discoverRules, RULE_FILE_MAX_BYTES } from '../lib/rules/discovery.js'
import { projectRules, renderRuleBodies, renderRuleIndex } from '../lib/rules/projection.js'
import { createTempDir, removeTempDir, writeFixture } from './helpers/tmp.js'

test('rules: 5-tier discovery, @[label](path) cycle-safe expansion, and 24KB line cap', () => {
  const root = createTempDir('tf-rules-')
  try {
    const repo = path.join(root, 'repo')
    const sub = path.join(repo, 'pkg')
    const dataRoot = path.join(root, 'data')
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true })
    fs.mkdirSync(sub, { recursive: true })

    // Workspace standalone AGENTS.md with include & cycle test
    writeFixture(path.join(sub, 'inc-a.md'), 'Included A\n@[B](./inc-b.md)\n')
    writeFixture(path.join(sub, 'inc-b.md'), 'Included B\n@[CycleBack](./inc-a.md)\n')
    writeFixture(path.join(sub, 'AGENTS.md'), '# Sub Agents\n@[A](./inc-a.md)\n')

    // Oversized workspace rule (> 24KB)
    const hugeLines = Array.from({ length: 600 }, (_, i) => `Line ${i}: ${'x'.repeat(60)}`).join('\n')
    writeFixture(path.join(repo, '.agents', 'rules', 'huge.md'), `---\nname: huge-rule\ntrigger: always_on\n---\n${hugeLines}`)

    // Model-decision & glob rules in project/user/bundle tiers
    writeFixture(
      path.join(dataRoot, 'rules', 'projects', 'repo-123456', 'proj.md'),
      '---\nname: proj-md\ntrigger: model_decision\ndescription: Project DB conventions\n---\nUse prepared statements.',
    )
    writeFixture(
      path.join(dataRoot, 'rules', 'user', 'ts-only.md'),
      '---\nname: ts-glob\ntrigger: glob\nglobs: ["**/*.ts"]\n---\nStrict TS types.',
    )

    const bundleDir = path.join(root, 'my-bundle')
    writeFixture(path.join(bundleDir, 'rules', 'AGENTS.md'), 'Bundle default always-on rule.')

    const rules = discoverRules({
      cwd: sub,
      dataRoot,
      repoId: 'repo-123456',
      enabledBundles: [{ name: 'b1', rulesDir: path.join(bundleDir, 'rules') }],
    })

    const subAgents = rules.find(r => r.filePath.endsWith(path.join('pkg', 'AGENTS.md')))
    assert.ok(subAgents)
    assert.equal(subAgents.trigger, 'always_on')
    assert.ok(subAgents.body.includes('Included A'))
    assert.ok(subAgents.body.includes('Included B'))
    assert.ok(subAgents.body.includes('Include skipped (cycle)'))

    const huge = rules.find(r => r.name === 'huge-rule')
    assert.ok(huge)
    assert.equal(huge.truncated, true)
    assert.ok(huge.bytes <= RULE_FILE_MAX_BYTES)
    assert.equal(huge.tokens, estimateTokens(huge.body))

    const proj = rules.find(r => r.name === 'proj-md')
    assert.equal(proj.trigger, 'model_decision')
    const tsGlob = rules.find(r => r.name === 'ts-glob')
    assert.equal(tsGlob.trigger, 'glob')
    assert.deepEqual(tsGlob.globs, ['**/*.ts'])
    const bundleRule = rules.find(r => r.tier === 'bundle')
    assert.equal(bundleRule.trigger, 'always_on')
  } finally {
    removeTempDir(root)
  }
})

test('estimateTokens: accurately distinguishes ASCII prose, code punctuation, CJK, and emoji', () => {
  assert.equal(estimateTokens(''), 0)
  assert.equal(estimateTokens('a'.repeat(40)), 10) // 4 ASCII chars per token
  assert.equal(estimateTokens('{}[]();:'), 4)       // 2 punctuation symbols per token
  assert.equal(estimateTokens('中文规则测试'), 6)     // 1 token per CJK char (18 UTF-8 bytes != 18)
  assert.equal(estimateTokens('🐟🚀'), 2)            // surrogate-pair safe: 1 token per emoji
  assert.equal(DEFAULT_RULES_BUDGET_TOKENS, 20000)
})

test('rules projection: enforces token budget by demoting whole rules, exempting builtin, and honoring config overrides', () => {
  const makeRule = (overrides) => {
    const body = overrides.body || 'x'.repeat(overrides.bytes || 100)
    return {
      id: `t:${overrides.name}`,
      name: overrides.name,
      baseName: overrides.name,
      tier: overrides.tier || 'user',
      tierRank: overrides.tierRank || 3,
      order: overrides.order ?? 0,
      bundleName: null,
      isBuiltin: Boolean(overrides.isBuiltin),
      filePath: `/abs/${overrides.name}.md`,
      trigger: overrides.trigger || 'always_on',
      description: overrides.description || `${overrides.name} desc`,
      globs: overrides.globs || [],
      body,
      bytes: overrides.bytes ?? Buffer.byteLength(body, 'utf8'),
      tokens: overrides.tokens ?? estimateTokens(body),
      truncated: false,
    }
  }

  const rules = [
    makeRule({ name: 'ws-a', tier: 'workspace', order: 1, tokens: 60, bytes: 240 }),
    makeRule({ name: 'user-b', tier: 'user', order: 2, tokens: 60, bytes: 240 }),
    makeRule({ name: 'bundle-promoted', tier: 'bundle', order: 3, trigger: 'model_decision', tokens: 50, bytes: 200 }),
    makeRule({ name: 'disabled-one', tier: 'user', order: 4, tokens: 20, bytes: 80 }),
    makeRule({ name: 'on-demand', tier: 'user', order: 5, trigger: 'model_decision', tokens: 30, bytes: 120 }),
    makeRule({ name: 'glob-one', tier: 'user', order: 6, trigger: 'glob', globs: ['*.sql'], tokens: 30, bytes: 120 }),
    makeRule({ name: 'builtin-core', tier: 'plugin', order: 7, isBuiltin: true, tokens: 500, bytes: 2000 }),
  ]

  // Budget = 110 tokens: bundle-promoted (explicit alwaysOnRules, 50) + ws-a (60) = 110 -> fits!
  // user-b (60) would exceed 110 -> demoted whole to index!
  // builtin-core (500) -> exempt, always inlined!
  const proj = projectRules(rules, {
    rulesBudget: 110,
    alwaysOnRules: ['bundle-promoted'],
    disableRules: ['disabled-one'],
  })

  assert.equal(proj.rulesBudgetUnit, 'tokens')
  assert.deepEqual(proj.inlinedBuiltin.map(r => r.name), ['builtin-core'])
  assert.deepEqual(proj.inlinedNonBuiltin.map(r => r.name), ['bundle-promoted', 'ws-a'])
  assert.deepEqual(proj.demoted.map(r => r.name), ['user-b'])
  assert.deepEqual(proj.onDemand.map(r => r.name), ['on-demand'])
  assert.deepEqual(proj.globRules.map(r => r.name), ['glob-one'])
  assert.deepEqual(proj.disabled.map(r => r.name), ['disabled-one'])
  assert.equal(proj.nonBuiltinTokensUsed, 110)
  assert.equal(proj.nonBuiltinBytesUsed, 440)
  assert.equal(proj.builtinTokens, 500)

  // Verify CJK rule is budgeted by tokens rather than raw UTF-8 bytes
  const cjkBody = '规'.repeat(100) // 100 tokens, 300 UTF-8 bytes
  const cjkProj = projectRules(
    [makeRule({ name: 'cjk-rule', tier: 'workspace', order: 1, body: cjkBody })],
    { rulesBudget: 120 },
  )
  assert.equal(cjkProj.inlinedNonBuiltin.length, 1)
  assert.equal(cjkProj.demoted.length, 0)
  assert.equal(cjkProj.nonBuiltinTokensUsed, 100)
  assert.equal(cjkProj.nonBuiltinBytesUsed, 300)

  const bodies = renderRuleBodies(proj)
  assert.ok(bodies.includes('builtin-core'))
  assert.ok(bodies.includes('bundle-promoted'))
  assert.ok(!bodies.includes('user-b'))

  const index = renderRuleIndex(proj)
  assert.ok(index.includes('/abs/user-b.md'))
  assert.ok(index.includes('[demoted: budget]'))
  assert.ok(index.includes('/abs/on-demand.md'))
})
