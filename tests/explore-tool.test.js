import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { createExploreTool } from '../lib/tools/explore-tool.js'
import { createTempDir, removeTempDir } from './helpers/tmp.js'

function fakeConfig(overrides = {}) {
  return {
    exploreEnabled: true,
    explorePreset: 'token-fish-search',
    exploreTimeoutMs: 180000,
    ...overrides,
  }
}

function makeTool({ config = fakeConfig(), subagents, logger } = {}) {
  return createExploreTool({
    configManager: { getConfig: () => config },
    getSubagents: () => subagents,
    logger,
  })
}

test('explore: starts caller-delivered read-only search subagent and renders its answer', async () => {
  const root = createTempDir('tf-explore-')
  try {
    let captured = null
    let disposed = false
    const subagents = {
      async startActivation(spec) {
        captured = spec
        return {
          childId: 'child-1',
          name: 'child-1',
          result: Promise.resolve({
            stopReason: 'completed',
            output: [{ type: 'text', text: '结论：foo 在 a.js:12。\n- a.js:12 — 定义处' }],
          }),
          dispose: async () => { disposed = true },
        }
      },
    }
    const tool = makeTool({ subagents })
    const agent = { session: { id: 's1', header: { cwd: root } } }
    const exec = { agent, signal: new AbortController().signal }
    const value = await tool.execute({ question: 'foo 在哪里定义？', scope: '.', max_evidence: 5 }, exec)

    assert.equal(value.ok, true)
    assert.equal(value.childId, 'child-1')
    assert.equal(captured.provider, 'spawn')
    assert.equal(captured.agentPreset, 'token-fish-search')
    assert.equal(captured.delivery, 'caller')
    assert.equal(captured.maxDepth, 1)
    assert.equal(captured.parent, agent)
    assert.equal(captured.cwd, path.resolve(root, '.'))
    assert.ok(captured.signal instanceof AbortSignal)
    const prompt = captured.prompt[0].text
    assert.ok(prompt.includes('foo 在哪里定义？'))
    assert.ok(prompt.includes('Evidence limit: 5 items'))
    assert.equal(disposed, true)

    const rendered = tool.output.render({}, value)
    assert.equal(rendered[0].text, '结论：foo 在 a.js:12。\n- a.js:12 — 定义处')
  } finally {
    removeTempDir(root)
  }
})

test('explore: maps non-completed stop reasons to readable error text', async () => {
  const root = createTempDir('tf-explore-fail-')
  try {
    const subagents = {
      async startActivation() {
        return {
          childId: 'child-2',
          result: Promise.resolve({
            stopReason: 'max-tokens',
            diagnostic: 'token ceiling reached',
            output: [{ type: 'text', text: 'partial answer' }],
          }),
          dispose: () => {},
        }
      },
    }
    const tool = makeTool({ subagents })
    const exec = { agent: { session: { header: { cwd: root } } }, signal: new AbortController().signal }
    const value = await tool.execute({ question: 'q' }, exec)
    assert.equal(value.ok, false)
    assert.equal(value.stopReason, 'max-tokens')
    assert.equal(value.partial, 'partial answer')
    const text = tool.output.render({}, value)[0].text
    assert.ok(text.includes('max-tokens'))
    assert.ok(text.includes('token ceiling reached'))
    assert.ok(text.includes('partial answer'))
  } finally {
    removeTempDir(root)
  }
})

test('explore: timeout aborts the activation and reports it', async () => {
  const root = createTempDir('tf-explore-timeout-')
  try {
    let aborted = false
    let disposed = false
    const subagents = {
      async startActivation(spec) {
        return {
          childId: 'child-3',
          result: new Promise(resolve => {
            spec.signal.addEventListener('abort', () => { aborted = true; resolve({ stopReason: 'aborted', output: [] }) })
          }),
          dispose: () => { disposed = true },
        }
      },
    }
    const tool = makeTool({ config: fakeConfig({ exploreTimeoutMs: 30 }), subagents })
    const exec = { agent: { session: { header: { cwd: root } } }, signal: new AbortController().signal }
    const value = await tool.execute({ question: 'q' }, exec)
    assert.equal(aborted, true)
    assert.equal(disposed, true)
    assert.equal(value.ok, false)
    const text = tool.output.render({}, value)[0].text
    assert.ok(text.includes('timed out'), text)
  } finally {
    removeTempDir(root)
  }
})

test('explore: fails closed without subagent service, when disabled, or missing question/agent', async () => {
  const root = createTempDir('tf-explore-guard-')
  try {
    const exec = { agent: { session: { header: { cwd: root } } }, signal: new AbortController().signal }
    const noService = await makeTool({ subagents: undefined }).execute({ question: 'q' }, exec)
    assert.equal(noService.ok, false)
    assert.ok(noService.error.includes('ctx.subagents'))

    const disabled = await makeTool({ config: fakeConfig({ exploreEnabled: false }), subagents: {} }).execute({ question: 'q' }, exec)
    assert.equal(disabled.ok, false)
    assert.ok(disabled.error.includes('disabled'))

    const noQuestion = await makeTool({ subagents: {} }).execute({}, exec)
    assert.equal(noQuestion.ok, false)
    assert.ok(noQuestion.error.includes('question'))

    const noAgent = await makeTool({ subagents: {} }).execute({ question: 'q' }, {})
    assert.equal(noAgent.ok, false)
    assert.ok(noAgent.error.includes('agent'))

    const missingScope = await makeTool({ subagents: { startActivation: async () => { throw new Error('should not start') } } }).execute({ question: 'q', scope: 'does-not-exist' }, exec)
    assert.equal(missingScope.ok, false)
    assert.ok(missingScope.error.includes('scope'))
  } finally {
    removeTempDir(root)
  }
})

test('explore: start failure is reported and tool output is lossless-json safe', async () => {
  const root = createTempDir('tf-explore-throw-')
  try {
    const warns = []
    const subagents = {
      async startActivation() { throw new Error('ACTIVATION_LIMIT_REACHED') },
    }
    const tool = makeTool({ subagents, logger: { warn: m => warns.push(m) } })
    const exec = { agent: { session: { header: { cwd: root } } }, signal: new AbortController().signal }
    const value = await tool.execute({ question: 'q' }, exec)
    assert.equal(value.ok, false)
    assert.ok(value.error.includes('ACTIVATION_LIMIT_REACHED'))
    assert.equal(value.partial, undefined)
    assert.equal(warns.length, 1)
    const text = tool.output.render({}, value)[0].text
    assert.ok(text.includes('ACTIVATION_LIMIT_REACHED'))
  } finally {
    removeTempDir(root)
  }
})
