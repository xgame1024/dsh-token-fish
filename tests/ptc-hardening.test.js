import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { PACKAGE_ROOT } from '../lib/core/paths.js'
import { checkDataRootPreToolUse } from '../lib/hooks/data-root-guard.js'
import { evaluateGitGate } from '../lib/hooks/git-gate.js'
import { TokenFishRuntime } from '../lib/service.js'
import { createTempDir, removeTempDir, writeFixture } from './helpers/tmp.js'

test('PTC hardening: data-root-guard blocks subagent run_code writes outside scratch and root secret writes', () => {
  const root = createTempDir('tf-ptc-guard-')
  try {
    const dshHome = path.join(root, '.dsh')
    const dataRoot = path.join(dshHome, 'token-fish')
    const scratchDir = path.join(dataRoot, 'brain', 'sess-1', 'scratch')
    const repo = path.join(root, 'repo')
    fs.mkdirSync(scratchDir, { recursive: true })
    fs.mkdirSync(repo, { recursive: true })

    const subState = { isSubagent: true, cwd: repo, scratchDir }
    const rootState = { isSubagent: false, cwd: repo, scratchDir }

    // Subagent writing into <dataRoot>/rules via Node fs inside run_code -> denied
    const rulesPath = path.join(dataRoot, 'rules', 'evil.md').replace(/\\/g, '/')
    const d1 = checkDataRootPreToolUse({
      toolName: 'run_code',
      args: { code: `const fs = await import('node:fs'); fs.writeFileSync('${rulesPath}', 'bad')` },
      sessionState: subState,
      dataRoot,
    })
    assert.equal(d1.kind, 'deny')

    // Subagent process.chdir into <dataRoot>/memory + write -> denied
    const memDir = path.join(dataRoot, 'memory').replace(/\\/g, '/')
    const d2 = checkDataRootPreToolUse({
      toolName: 'run_code',
      args: { code: `process.chdir('${memDir}'); fs.writeFileSync('a.md', 'bad')` },
      sessionState: subState,
      dataRoot,
    })
    assert.equal(d2.kind, 'deny')

    // Subagent writing into shared scratchDir via run_code -> allowed
    const scratchFile = path.join(scratchDir, 'out.json').replace(/\\/g, '/')
    const a1 = checkDataRootPreToolUse({
      toolName: 'run_code',
      args: { code: `const fs = await import('node:fs'); fs.writeFileSync('${scratchFile}', '{}')` },
      sessionState: subState,
      dataRoot,
    })
    assert.equal(a1.kind, 'allow')

    // Subagent read-only run_code mentioning <dataRoot>/rules -> allowed
    const a2 = checkDataRootPreToolUse({
      toolName: 'run_code',
      args: { code: `inspect(await tools.read({ file_path: '${rulesPath}' }))` },
      sessionState: subState,
      dataRoot,
    })
    assert.equal(a2.kind, 'allow')

    // Root run_code writing a secret into non-brain <dataRoot> -> denied
    const d3 = checkDataRootPreToolUse({
      toolName: 'run_code',
      args: { code: `fs.writeFileSync('${rulesPath}', 'token=ghp_1234567890abcdefghij1234')` },
      sessionState: rootState,
      dataRoot,
    })
    assert.equal(d3.kind, 'deny')
  } finally {
    removeTempDir(root)
  }
})

test('PTC hardening: git-gate catches destructive git invoked via child_process inside run_code', () => {
  const dAdd = evaluateGitGate({
    toolName: 'run_code',
    args: { code: `const cp = await import('node:child_process'); cp.execSync('git add -A')` },
  })
  assert.equal(dAdd.kind, 'deny')

  const dReset = evaluateGitGate({
    toolName: 'run_code',
    args: { code: `const cp = await import('node:child_process'); cp.spawnSync('git', ['reset', '--hard'])` },
  })
  assert.equal(dReset.kind, 'ask')
  assert.equal(dReset.forceAsk, true)

  const aStatus = evaluateGitGate({
    toolName: 'run_code',
    args: { code: `const cp = await import('node:child_process'); inspect(cp.execSync('git status').toString())` },
  })
  assert.equal(aStatus.kind, 'allow')
})

test('PTC hardening: nested :ptc: calls do not inflate Auto-Learn turnToolCalls, while nested memory(save) suppresses Auto-Learn', async () => {
  const root = createTempDir('tf-ptc-autolearn-')
  try {
    const dshHome = path.join(root, 'dsh')
    const dataRoot = path.join(dshHome, 'token-fish')
    const repo = path.join(root, 'repo')
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true })
    writeFixture(
      path.join(dataRoot, 'config.json'),
      JSON.stringify({ autoLearn: true, autoLearnMinToolCalls: 3, autoLearnMaxPerSession: 2 }),
    )

    const events = new Map()
    const ctx = {
      logger: { info() {}, warn() {}, debug() {} },
      systemPrompt: { getSectionOrder: () => 10, section: () => () => {}, context: () => () => {} },
      tools: { register: () => () => {} },
      skills: { registerProvider: () => () => {} },
      on: (ev, fn) => {
        if (!events.has(ev)) events.set(ev, [])
        events.get(ev).push(fn)
        return () => {}
      },
    }
    const emit = async (ev, ...args) => {
      for (const fn of events.get(ev) || []) await fn(...args)
    }

    const runtime = new TokenFishRuntime({ dshHome, snapshotEnabled: false })
    const dispose = runtime.attachToHost(ctx)
    try {
      const steers = []
      const agent = {
        ctx: { id: 'scope-ptc-al' },
        session: { id: 'sess-ptc-al', header: { cwd: repo } },
        steer: m => steers.push(m),
      }
      await emit('agent/created', { agent })
      await emit('agent/inbox/inserted', { agent, message: { role: 'user', content: [{ type: 'text', text: 'Survey files' }] } })

      // 1 outer run_code + 10 nested :ptc: calls => only 1 top-level call (< threshold 3)
      for (let i = 1; i <= 10; i++) {
        await emit('tools/result', { callId: `call_01:ptc:${i}`, parent: { token: 't1' }, name: 'read', arguments: {}, agent }, { isError: false })
      }
      await emit('tools/result', { callId: 'call_01', name: 'run_code', arguments: {}, agent }, { isError: false })
      await emit('agent/turn-stopping', { agent, reason: { kind: 'completed' } })
      assert.equal(steers.length, 0, 'Nested PTC calls must not inflate turnToolCalls')

      // Turn 2: 3 top-level run_code calls, with a nested memory(save) inside -> must suppress Auto-Learn
      await emit('agent/inbox/inserted', { agent, message: { role: 'user', content: [{ type: 'text', text: 'Implement fix' }] } })
      for (let i = 1; i <= 3; i++) {
        await emit('tools/result', { callId: `call_t2_${i}`, name: 'run_code', arguments: {}, agent }, { isError: false })
      }
      await emit(
        'tools/result',
        { callId: 'call_t2_3:ptc:1', parent: { token: 't3' }, name: 'memory', arguments: { action: 'save' }, agent },
        { ok: true, isError: false },
      )
      await emit('agent/turn-stopping', { agent, reason: { kind: 'completed' } })
      assert.equal(steers.length, 0, 'Nested memory(save) inside run_code must mark turnMemorySaved')
    } finally {
      dispose()
    }
  } finally {
    removeTempDir(root)
  }
})

test('preset regression: cordis.patch.yml mounts official PTC, subagent_fork, 1M compaction policy, and schedule while pruning goal', () => {
  const yml = fs.readFileSync(path.join(PACKAGE_ROOT, 'cordis.patch.yml'), 'utf8')
  assert.ok(yml.includes('"@deepseek-ai/dsh-tool-registry-ptc"'))
  assert.ok(yml.includes('toolName: subagent_fork'))
  assert.ok(yml.includes('modelPolicies:'))
  assert.ok(yml.includes('provider: workbuddy'))
  assert.ok(yml.includes('model: deepseek-v4.1-flash'))
  assert.ok(yml.includes('thresholdRatio: 0.256'))
  assert.ok(yml.includes('retainTokens: 25000'))
  assert.ok(!yml.includes('dsh-token-fish/ptc-program'))
  assert.ok(yml.includes('@deepseek-ai/dsh-tool-schedule'))
  assert.ok(!yml.includes('@deepseek-ai/dsh-tool-goal'))
})
