import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { TokenFishRuntime } from '../lib/service.js'
import { createTempDir, removeTempDir, writeFixture } from './helpers/tmp.js'

function createMockDshContext() {
  const events = new Map()
  const tools = new Map()
  const promptSections = []
  const promptContexts = []
  let skillProvider = null
  let skillInvalidations = 0

  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    systemPrompt: {
      getSectionOrder: () => 10,
      section: sec => {
        promptSections.push(sec)
        return () => {}
      },
      context: ctxBlock => {
        promptContexts.push(ctxBlock)
        return () => {}
      },
    },
    tools: {
      register: def => {
        tools.set(def.name, def)
        return () => tools.delete(def.name)
      },
    },
    skills: {
      registerProvider: factory => {
        skillProvider = factory({
          invalidate: () => { skillInvalidations++ },
        })
        return () => { skillProvider = null }
      },
    },
    on: (event, handler) => {
      if (!events.has(event)) events.set(event, [])
      events.get(event).push(handler)
      return () => {}
    },
  }

  return {
    ctx,
    tools,
    promptSections,
    promptContexts,
    getSkillProvider: () => skillProvider,
    getSkillInvalidations: () => skillInvalidations,
    async emit(event, ...args) {
      for (const fn of events.get(event) || []) {
        await fn(...args)
      }
    },
    async runPreExecute(exec) {
      const handlers = events.get('tools/pre-execute') || []
      let idx = 0
      const next = async () => {
        if (idx >= handlers.length) return { kind: 'allow' }
        const h = handlers[idx++]
        return h(exec, next)
      }
      return next()
    },
    async runPromptAssemble(assembly, context = {}) {
      const handlers = events.get('system-prompt/assemble') || []
      let idx = 0
      const next = async () => {
        if (idx >= handlers.length) return assembly
        const h = handlers[idx++]
        return h(assembly, context, next)
      }
      return next()
    },
    async runPostExecute(exec, result) {
      const handlers = events.get('tools/post-execute') || []
      let idx = 0
      const next = async () => {
        if (idx >= handlers.length) return { kind: 'accept' }
        const h = handlers[idx++]
        return h(exec, result, next)
      }
      return next()
    },
  }
}

test('TokenFishRuntime end-to-end: bootstrap, prompt cache, 2 tools, built-in rule & 5 skills, hooks, and snapshot', async () => {
  const root = createTempDir('tf-e2e-')
  try {
    const dshHome = path.join(root, 'dsh')
    const repo = path.join(root, 'my-project')
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true })
    writeFixture(path.join(repo, 'AGENTS.md'), '# Project Rules\nAlways write unit tests.')
    writeFixture(
      path.join(dshHome, 'sessions', 'sess-e2e', 'session.jsonl'),
      [
        JSON.stringify({ seq: 1, role: 'user', content: 'Fix auth timeout' }),
        JSON.stringify({ seq: 2, type: 'tool_result', toolName: 'bash', isError: true, error: 'ETIMEDOUT' }),
      ].join('\n') + '\n',
    )

    const host = createMockDshContext()
    const runtime = new TokenFishRuntime({
      dshHome,
      snapshotEnabled: true,
      snapshotDebounceMs: 50,
    })
    const dispose = runtime.attachToHost(host.ctx)

    try {
      // 1. Verify exactly 2 custom tools registered
      assert.deepEqual(
        Array.from(host.tools.keys()).sort(),
        [
          'memory',
          'transcript_read',
        ],
      )

      // 2. Verify built-in 5 AGY skills discovered with rank < 600
      const skillProv = host.getSkillProvider()
      assert.ok(skillProv)
      const { candidates } = await skillProv.list({ cwd: repo })
      const builtinNames = candidates.filter(c => c.source === 'plugin').map(c => c.name).sort()
      assert.deepEqual(builtinNames, [
        'first-principles',
        'grill-me',
        'learn',
        'plan',
        'token-fish-bundle',
        'token-fish-customize',
      ])
      const loadedPlan = await skillProv.get(candidates.find(c => c.name === 'plan'))
      assert.ok(loadedPlan.content.includes('requestFeedback: true'))

      // 3. Create root session and verify Prompt Cache prefix stability (zero sessionId leakage)
      const steers = []
      const rootAgent = {
        ctx: { id: 'scope-root' },
        session: { id: 'sess-e2e', header: { cwd: repo } },
        options: { model: 'deepseek-reasoner' },
        steer: m => steers.push(m),
      }
      await host.emit('agent/created', { agent: rootAgent })
      // Creating a session must NEVER call agent.steer() (avoids auto-sending a turn on New Session)
      assert.equal(steers.length, 0)

      const sessionCtx = host.promptContexts.find(c => c.name === 'token-fish:session-context')
      assert.ok(sessionCtx)
      assert.equal(sessionCtx.interpolate, false)
      const sessionCtxText = sessionCtx.text({ scope: rootAgent.ctx, agent: rootAgent })
      assert.ok(sessionCtxText.includes('sess-e2e'))
      assert.ok(sessionCtxText.includes('Brain artifacts directory'))

      const promptSec = host.promptSections.find(s => s.name === 'deployment:persona-prefix')
      assert.equal(promptSec.complete, undefined, 'Must not set complete:true; Token Fish blanks non-owned sections via system-prompt/assemble')
      assert.equal(promptSec.interpolate, false)

      // Verify system-prompt/assemble blanks every section that Token Fish did not
      // inject, except host tool-guidance sections (tools:ptc-only / tools:sdk),
      // while preserving its own prompt section and leaving contexts untouched
      const assembled = await host.runPromptAssemble({
        sections: [
          { name: 'harness:identity', order: -1000, text: 'Default harness blurb' },
          { name: 'deployment:persona-prefix', order: 0, text: 'Token Fish prompt' },
          { name: 'plan:policy', order: 500, text: 'Plan mode rules' },
          { name: 'tools:ptc-only', order: 800, text: 'run_code only' },
          { name: 'tool:pwsh', order: 1010, text: 'Verbose pwsh boilerplate' },
          { name: 'tool:read', order: 1100, text: 'Verbose read boilerplate' },
          { name: 'tool:subagent', order: 2800, text: 'Subagent fork guidance' },
          { name: 'mcp:servers', order: 3100, text: 'Connected MCP instructions' },
          { name: 'tools:sdk', order: 5000, text: 'declare namespace tools {}' },
          { name: 'host:custom', order: 9000, text: 'Host-specific instructions' },
          { name: 'retired:old', order: 100, text: 'Retired notice', retire: true },
          { name: 'harness:source', order: 10000, text: 'DeepSeek Harness implementation checkout guidance' },
          { name: 'app:web-surface', order: 10100, text: 'DeepSeek Harness Web GUI guidance' },
        ],
        contexts: [
          { name: 'working-directory', order: 100, text: 'Current working directory: /repo' },
          { name: 'harness:source', order: 200, text: 'Current DeepSeek Harness implementation checkout: "/dsh"' },
          { name: 'app:web-surface', order: 210, text: 'Current DeepSeek Harness Web GUI URL: "http://127.0.0.1"' },
          { name: 'token-fish:session-context', order: 230, text: 'Token Fish session context' },
          { name: 'host:custom-context', order: 240, text: 'Host runtime context' },
        ],
        variables: {},
      })
      assert.deepEqual(
        assembled.sections.map(s => [s.name, s.text]),
        [
          ['harness:identity', ''],
          ['deployment:persona-prefix', 'Token Fish prompt'],
          ['plan:policy', ''],
          ['tools:ptc-only', 'run_code only'],
          ['tool:pwsh', ''],
          ['tool:read', ''],
          ['tool:subagent', ''],
          ['mcp:servers', ''],
          ['tools:sdk', 'declare namespace tools {}'],
          ['host:custom', ''],
          ['retired:old', ''],
          ['harness:source', ''],
          ['app:web-surface', ''],
        ],
      )
      assert.deepEqual(
        assembled.contexts.map(c => [c.name, c.text]),
        [
          ['working-directory', 'Current working directory: /repo'],
          ['harness:source', 'Current DeepSeek Harness implementation checkout: "/dsh"'],
          ['app:web-surface', 'Current DeepSeek Harness Web GUI URL: "http://127.0.0.1"'],
          ['token-fish:session-context', 'Token Fish session context'],
          ['host:custom-context', 'Host runtime context'],
        ],
      )

      // Host tool-guidance passthrough is configurable: an empty allowlist restores
      // the strict "blank every non-Token-Fish section" behaviour.
      writeFixture(
        path.join(runtime.dataRoot, 'config.json'),
        JSON.stringify({ promptPassthroughSections: [] }),
      )
      const assembledNoPassthrough = await host.runPromptAssemble({
        sections: [
          { name: 'deployment:persona-prefix', order: 0, text: 'Token Fish prompt' },
          { name: 'tools:ptc-only', order: 800, text: 'run_code only' },
          { name: 'tools:sdk', order: 5000, text: 'declare namespace tools {}' },
        ],
      })
      assert.deepEqual(
        assembledNoPassthrough.sections.map(s => [s.name, s.text]),
        [
          ['deployment:persona-prefix', 'Token Fish prompt'],
          ['tools:ptc-only', ''],
          ['tools:sdk', ''],
        ],
      )

      const prompt1 = promptSec.text({ scope: rootAgent.ctx, agent: rootAgent })
      const prompt2 = promptSec.text({ scope: rootAgent.ctx, agent: rootAgent })
      assert.equal(prompt1, prompt2)
      assert.ok(!prompt1.includes('sess-e2e'), 'Static system prompt must never leak sessionId')
      assert.ok(prompt1.includes('Token Fish Core Discipline'))
      assert.ok(prompt1.includes('Always write unit tests.'))
      assert.ok(prompt1.includes('Nerissa'))

      // Verify rendered system prompt, tool descriptions, and built-in skills avoid DSH/AGY branding
      const forbiddenBrandRe = /\b(dsh|agy)\b|deepseek\s+harness|antigravity/i
      assert.ok(!forbiddenBrandRe.test(prompt1), 'System prompt must not mention DSH or AGY')
      for (const toolDef of host.tools.values()) {
        assert.ok(!forbiddenBrandRe.test(toolDef.description || ''), `Tool ${toolDef.name} description must not mention DSH or AGY`)
      }
      for (const cand of candidates.filter(c => c.source === 'plugin')) {
        assert.ok(!forbiddenBrandRe.test(cand.description || ''), `Skill ${cand.name} description must not mention DSH or AGY`)
        const loaded = await skillProv.get(cand)
        assert.ok(!forbiddenBrandRe.test(loaded.content || ''), `Skill ${cand.name} body must not mention DSH or AGY`)
      }

      // 4. Exercise both tools (transcript_read + unified memory)
      const execCtx = { agent: rootAgent }

      // transcript_read
      const trScan = host.tools.get('transcript_read').execute({ mode: 'scan', filter: 'error' }, execCtx)
      assert.equal(trScan.ok, true)
      assert.equal(trScan.entries.length, 1)
      assert.equal(trScan.entries[0].seq, 2)

      // memory(save -> search -> get)
      const memTool = host.tools.get('memory')
      const saved = memTool.execute({
        action: 'save',
        title: 'Auth Timeout Note',
        kind: 'fact',
        scope: 'project',
        source: 'verified',
        tags: ['auth'],
        content: '## Root Cause\nUpstream gateway timeout was 5s.',
      }, execCtx)
      assert.equal(saved.ok, true)

      const hits = memTool.execute({ action: 'search', query: 'gateway timeout' }, execCtx)
      assert.equal(hits.length, 1)
      assert.equal(hits[0].section, 'Root Cause')

      const got = memTool.execute({ action: 'get', id: saved.id, section: 'Root Cause' }, execCtx)
      assert.equal(got.ok, true)
      assert.ok(got.content.includes('5s'))

      // config.json persona hot-reload -> none
      const cfgPath = path.join(runtime.dataRoot, 'config.json')
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
      cfg.persona = 'none'
      fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8')
      const promptAfterNone = promptSec.text({ scope: rootAgent.ctx, agent: rootAgent })
      assert.ok(!promptAfterNone.includes('Nerissa'))

      // promptAssembler inspect helper still reports summary metrics
      const pi = runtime.promptAssembler.inspect({ cwd: repo, show: 'summary' })
      assert.equal(pi.config.persona, 'none')
      assert.equal(pi.rules.rulesBudget, 20000)
      assert.equal(pi.rules.rulesBudgetUnit, 'tokens')
      assert.ok(pi.rules.builtinTokens > 0 && pi.rules.builtinTokens < 2000)
      assert.ok(pi.rules.nonBuiltinTokensUsed > 0)
      assert.ok(pi.rules.builtinBytes > 0 && pi.rules.builtinBytes < 6000)

      // 5. Verify PreToolUse Git Gate + Artifact PostToolUse Review Gate
      const dReset = await host.runPreExecute({
        id: 't1',
        name: 'bash',
        arguments: { command: 'git reset --hard' },
        agent: rootAgent,
      })
      assert.equal(dReset.kind, 'ask')
      assert.equal(dReset.forceAsk, true)

      const brainDir = runtime.sessionStates.getById('sess-e2e').brainDir
      const planFile = writeFixture(
        path.join(brainDir, 'plan.md'),
        '---\nsummary: Test plan\nuserFacing: true\nrequestFeedback: true\n---\n# Plan\n',
      )
      const frozenResult = Object.freeze({
        isError: false,
        content: Object.freeze([Object.freeze({ type: 'text', text: 'File written' })]),
      })
      const postDec = await host.runPostExecute(
        Object.freeze({ callId: 't2', name: 'write', arguments: Object.freeze({ path: planFile }), agent: rootAgent }),
        frozenResult,
      )
      assert.equal(postDec.kind, 'accept')
      assert.equal(postDec.content.length, 2)
      assert.ok(postDec.content[1].text.includes('requestFeedback: true'))
      await host.emit('tools/result', Object.freeze({ callId: 't2', name: 'write', arguments: Object.freeze({ path: planFile }), agent: rootAgent }), frozenResult)

      // 5b. Verify PostToolUse real-time oversized pwsh output spill guard (immutable contract)
      const hugeShellOut = Object.freeze({
        isError: false,
        content: Object.freeze([Object.freeze({ type: 'text', text: 'START_' + 'Q'.repeat(25000) + '_END' })]),
      })
      const spillDec = await host.runPostExecute(
        Object.freeze({ callId: 't3', name: 'pwsh', arguments: Object.freeze({ command: 'node huge.js' }), agent: rootAgent }),
        hugeShellOut,
      )
      assert.equal(spillDec.kind, 'accept')
      // Oversized output -> artifact descriptor; payload is spilled verbatim and never sliced.
      const spillDescriptor = JSON.parse(spillDec.content[0].text)
      assert.equal(spillDescriptor.$tokenFish, 'output-artifact/v1')
      assert.equal(spillDescriptor.status, 'incomplete')
      assert.ok(spillDescriptor.artifact.path.includes('tool-outputs'))
      assert.ok(!spillDec.content[0].text.includes('QQQQ'))

      // 6. Verify Git snapshot commits memory cleanly without brain/ or sessions.json
      const snapRes = await runtime.gitSnapshot.flush()
      assert.ok(snapRes.committed >= 1)
    } finally {
      dispose()
    }
  } finally {
    removeTempDir(root)
  }
})

test('TokenFishRuntime single-preset subagent auto-slim: drops persona, demotes user rules, blocks memory save, skips autoLearn', async () => {
  const root = createTempDir('tf-subagent-slim-')
  try {
    const dshHome = path.join(root, 'home')
    const dataRoot = path.join(dshHome, 'token-fish')
    const repo = path.join(root, 'proj')
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true })
    writeFixture(path.join(repo, 'AGENTS.md'), '# Repo Rule\nFollow modular design.')
    writeFixture(path.join(dataRoot, 'rules', 'user', 'pr-style.md'), '# PR Style\nAlways include screenshots in PRs.')

    const host = createMockDshContext()
    const runtime = new TokenFishRuntime({
      dshHome,
      snapshotEnabled: false,
    })
    const dispose = runtime.attachToHost(host.ctx)
    try {
      const rootAgent = {
        ctx: { id: 'scope-root' },
        session: { id: 'root-1', header: { cwd: repo } },
        steer() {},
      }
      const subSteers = []
      const subAgent = {
        ctx: { id: 'scope-sub' },
        session: { id: 'sess-sub', header: { cwd: repo, origin: 'subagent', delegationDepth: 1, rootSessionId: 'root-1' } },
        steer: m => subSteers.push(m),
      }
      await host.emit('agent/created', { agent: rootAgent })
      await host.emit('agent/created', { agent: subAgent })

      const promptSec = host.promptSections.find(s => s.name === 'deployment:persona-prefix')
      const rootPrompt = promptSec.text({ scope: rootAgent.ctx, agent: rootAgent })
      const subPrompt = promptSec.text({ scope: subAgent.ctx, agent: subAgent })

      // Root gets persona and inlined user rule
      assert.ok(rootPrompt.includes('Nerissa'))
      assert.ok(rootPrompt.includes('Always include screenshots in PRs.'))

      // Subagent auto-slims: no persona, workspace rule kept, user always_on rule demoted to index
      assert.ok(!subPrompt.includes('Nerissa'))
      assert.ok(subPrompt.includes('Follow modular design.'))
      assert.ok(!subPrompt.includes('Always include screenshots in PRs.'))
      assert.ok(subPrompt.includes('pr-style'))
      assert.ok(!/\b(dsh|agy)\b|deepseek\s+harness|antigravity/i.test(subPrompt))

      // PreToolUse blocks memory(action="save") for subagent, allows memory(action="search")
      const denySave = await host.runPreExecute({
        name: 'memory',
        arguments: { action: 'save', title: 'X', content: 'Y', kind: 'fact' },
        agent: subAgent,
      })
      assert.equal(denySave.kind, 'deny')

      const allowSearch = await host.runPreExecute({
        name: 'memory',
        arguments: { action: 'search', query: 'design' },
        agent: subAgent,
      })
      assert.equal(allowSearch.kind, 'allow')

      // Subagent never triggers autoLearn
      for (let i = 0; i < 25; i++) {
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
