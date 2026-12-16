import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { deriveRepoId } from '../lib/core/paths.js'
import { saveMemory } from '../lib/memory/store.js'
import { TokenFishRuntime } from '../lib/service.js'
import { createTempDir, removeTempDir, writeFixture } from './helpers/tmp.js'

function createMockHost() {
  const events = new Map()
  const promptContexts = []
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    systemPrompt: {
      getSectionOrder: () => 10,
      section: () => () => {},
      context: block => {
        promptContexts.push(block)
        return () => {}
      },
    },
    tools: { register: () => () => {} },
    skills: { registerProvider: () => () => {} },
    on: (ev, fn) => {
      if (!events.has(ev)) events.set(ev, [])
      events.get(ev).push(fn)
      return () => {}
    },
  }
  return {
    ctx,
    promptContexts,
    async emit(ev, ...args) {
      for (const fn of events.get(ev) || []) await fn(...args)
    },
  }
}

test('session-context: snapshots project memory titles at session start without breaking mid-session cache', async () => {
  const root = createTempDir('tf-memidx-')
  try {
    const dshHome = path.join(root, 'dsh')
    const dataRoot = path.join(dshHome, 'token-fish')
    const repo = path.join(root, 'my-repo')
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true })
    const repoId = deriveRepoId(repo)

    saveMemory({
      dataRoot,
      repoId,
      id: 'arch-slots',
      title: 'Desktop Slot Architecture',
      kind: 'reference',
      scope: 'project',
      source: 'verified',
      content: '## Slots\nMain panel uses keyed outlets.',
    })
    saveMemory({
      dataRoot,
      repoId,
      id: 'user-style',
      title: 'User Preference Only',
      kind: 'profile',
      scope: 'user',
      source: 'user-stated',
      content: 'Prefer concise replies.',
    })

    const host = createMockHost()
    const runtime = new TokenFishRuntime({ dshHome, snapshotEnabled: false })
    const dispose = runtime.attachToHost(host.ctx)
    try {
      const rootAgent = {
        ctx: { id: 'scope-root-1' },
        session: { id: 'sess-1', header: { cwd: repo } },
        steer() {},
      }
      await host.emit('agent/created', { agent: rootAgent })

      const ctxBlock = host.promptContexts.find(c => c.name === 'token-fish:session-context')
      const textBefore = ctxBlock.text({ scope: rootAgent.ctx, agent: rootAgent })
      assert.ok(textBefore.includes('`arch-slots` (reference): Desktop Slot Architecture'))
      assert.ok(!textBefore.includes('user-style'), 'Only project memories belong in project memory index')

      // Adding a new memory mid-session must NOT mutate current session-context (preserves Prompt Cache)
      saveMemory({
        dataRoot,
        repoId,
        id: 'new-pitfall',
        title: 'Portal Remount Pitfall',
        kind: 'fact',
        scope: 'project',
        source: 'inferred',
        content: 'Keep host container stable.',
      })
      const textMidSession = ctxBlock.text({ scope: rootAgent.ctx, agent: rootAgent })
      assert.equal(textMidSession, textBefore)

      // Next new session picks up the newly saved memory
      const rootAgent2 = {
        ctx: { id: 'scope-root-2' },
        session: { id: 'sess-2', header: { cwd: repo } },
        steer() {},
      }
      await host.emit('agent/created', { agent: rootAgent2 })
      const textNextSession = ctxBlock.text({ scope: rootAgent2.ctx, agent: rootAgent2 })
      assert.ok(textNextSession.includes('`new-pitfall` (fact): Portal Remount Pitfall'))

      // Subagent ALSO receives project memory index so research subagents reuse existing project knowledge
      const subAgent = {
        ctx: { id: 'scope-sub' },
        session: { id: 'sub-1', header: { cwd: repo, origin: 'subagent', delegationDepth: 1, rootSessionId: 'sess-2' } },
        steer() {},
      }
      await host.emit('agent/created', { agent: subAgent })
      const subText = ctxBlock.text({ scope: subAgent.ctx, agent: subAgent })
      assert.ok(subText.includes('Project memories'))
      assert.ok(subText.includes('`new-pitfall` (fact): Portal Remount Pitfall'))
    } finally {
      dispose()
    }
  } finally {
    removeTempDir(root)
  }
})

test('autoLearn: triggers once on high-signal turn stop, respects memory(save)/cancel/subagent/config guards', async () => {
  const root = createTempDir('tf-autolearn-')
  try {
    const dshHome = path.join(root, 'dsh')
    const dataRoot = path.join(dshHome, 'token-fish')
    const repo = path.join(root, 'repo')
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true })
    writeFixture(
      path.join(dataRoot, 'config.json'),
      JSON.stringify({ autoLearn: true, autoLearnMinToolCalls: 3 }),
    )

    const host = createMockHost()
    const runtime = new TokenFishRuntime({ dshHome, snapshotEnabled: false })
    const dispose = runtime.attachToHost(host.ctx)
    try {
      const steers = []
      const agent = {
        ctx: { id: 'scope-al' },
        session: { id: 'sess-al', header: { cwd: repo } },
        steer: m => steers.push(m),
      }
      await host.emit('agent/created', { agent })
      await host.emit('agent/inbox/inserted', { agent, message: { role: 'user', content: [{ type: 'text', text: 'Investigate bug' }] } })

      // 2 tool calls (< threshold 3) -> should NOT trigger
      for (let i = 0; i < 2; i++) {
        await host.emit('tools/result', { name: 'pwsh', arguments: { command: 'echo hi' }, agent }, { isError: false })
      }
      await host.emit('agent/turn-stopping', { agent, reason: { kind: 'completed' } })
      assert.equal(steers.length, 0)

      // 3rd tool call hits threshold -> triggers exactly ONCE
      await host.emit('tools/result', { name: 'read', arguments: { path: path.join(repo, 'a.js') }, agent }, { isError: false })
      await host.emit('agent/turn-stopping', { agent, reason: { kind: 'completed' } })
      assert.equal(steers.length, 1)
      const promptText = steers[0].content[0].text
      assert.ok(promptText.includes('Token Fish Auto-Learn'))
      assert.ok(promptText.includes('`memory`'))
      assert.ok(promptText.includes('action: "save"'))
      assert.ok(!/\b(dsh|agy)\b|deepseek\s+harness|antigravity/i.test(promptText))

      // Second turn-stopping in same turn must NOT re-trigger (single-continue guard)
      await host.emit('agent/turn-stopping', { agent, reason: { kind: 'completed' } })
      assert.equal(steers.length, 1)

      // Turn 2: if model already called memory(action="save"), Auto-Learn must NOT trigger
      await host.emit('agent/inbox/inserted', { agent, message: { role: 'user', content: [{ type: 'text', text: 'Next task' }] } })
      for (let i = 0; i < 3; i++) {
        await host.emit('tools/result', { name: 'pwsh', arguments: { command: 'ls' }, agent }, { isError: false })
      }
      await host.emit('tools/result', { name: 'memory', arguments: { action: 'save' }, agent }, { ok: true, isError: false })
      await host.emit('agent/turn-stopping', { agent, reason: { kind: 'completed' } })
      assert.equal(steers.length, 1)

      // Turn 3: canceled/error turn must NOT trigger
      await host.emit('agent/inbox/inserted', { agent, message: { role: 'user', content: [{ type: 'text', text: 'Third task' }] } })
      for (let i = 0; i < 4; i++) {
        await host.emit('tools/result', { name: 'pwsh', arguments: { command: 'ls' }, agent }, { isError: false })
      }
      await host.emit('agent/turn-stopping', { agent, reason: 'USER_CANCELED' })
      assert.equal(steers.length, 1)

      // Turn 4: completed turn exceeding threshold STILL blocked by default autoLearnMaxPerSession=1
      await host.emit('agent/inbox/inserted', { agent, message: { role: 'user', content: [{ type: 'text', text: 'Fourth task' }] } })
      for (let i = 0; i < 4; i++) {
        await host.emit('tools/result', { name: 'pwsh', arguments: { command: 'ls' }, agent }, { isError: false })
      }
      await host.emit('agent/turn-stopping', { agent, reason: { kind: 'completed' } })
      assert.equal(steers.length, 1, 'autoLearnMaxPerSession=1 must cap Auto-Learn to once per session')

      // Raising autoLearnMaxPerSession=2 allows one more trigger in a subsequent turn
      writeFixture(
        path.join(dataRoot, 'config.json'),
        JSON.stringify({ autoLearn: true, autoLearnMinToolCalls: 3, autoLearnMaxPerSession: 2 }),
      )
      const future = new Date(Date.now() + 2000)
      fs.utimesSync(path.join(dataRoot, 'config.json'), future, future)
      await host.emit('agent/inbox/inserted', { agent, message: { role: 'user', content: [{ type: 'text', text: 'Fifth task' }] } })
      for (let i = 0; i < 3; i++) {
        await host.emit('tools/result', { name: 'pwsh', arguments: { command: 'ls' }, agent }, { isError: false })
      }
      await host.emit('agent/turn-stopping', { agent, reason: { kind: 'completed' } })
      assert.equal(steers.length, 2)

      // Subagent must NEVER trigger Auto-Learn
      const subSteers = []
      const subAgent = {
        ctx: { id: 'scope-sub-al' },
        session: { id: 'sub-al', header: { cwd: repo, origin: 'subagent', delegationDepth: 1, rootSessionId: 'sess-al' } },
        steer: m => subSteers.push(m),
      }
      await host.emit('agent/created', { agent: subAgent })
      for (let i = 0; i < 5; i++) {
        await host.emit('tools/result', { name: 'pwsh', arguments: { command: 'ls' }, agent: subAgent }, { isError: false })
      }
      await host.emit('agent/turn-stopping', { agent: subAgent, reason: { kind: 'completed' } })
      assert.equal(subSteers.length, 0)
    } finally {
      dispose()
    }
  } finally {
    removeTempDir(root)
  }
})
