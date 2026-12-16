import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { SessionStateManager } from '../lib/brain/session-state.js'
import { ConfigManager, SessionStore } from '../lib/core/config.js'
import { HookBus } from '../lib/hooks/bus.js'
import { createTempDir, removeTempDir, writeFixture } from './helpers/tmp.js'

test('HookBus: SessionStart, onion PreToolUse, glob rule steering, external hooks (overwrite/overwriteResult/PLUGIN_ROOT/fail-open), and single-continue Stop guard', async () => {
  const root = createTempDir('tf-hooks-bus-')
  try {
    const dshHome = path.join(root, 'dsh')
    const dataRoot = path.join(dshHome, 'token-fish')
    const repo = path.join(root, 'repo')
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true })

    // Glob rule for *.sql files
    writeFixture(
      path.join(repo, '.agents', 'rules', 'sql-safety.md'),
      '---\nname: sql-safety\ntrigger: glob\nglobs: ["**/*.sql"]\n---\nAlways use parameterized SQL queries.',
    )

    // Bundle with external hooks.json (testing SessionStart, PreToolUse overwrite + env, PostToolUse overwriteResult, Stop continue, and broken fail-open hook)
    const bundleDir = path.join(dataRoot, 'bundles', 'demo-bundle')
    const hookScript = writeFixture(
      path.join(bundleDir, 'hook.mjs'),
      `
import fs from 'node:fs';
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
if (input.hookEventName === 'SessionStart') {
  console.log(JSON.stringify({
    injectSteps: [{ systemMessage: { systemMessage: 'BundleStart:' + Boolean(process.env.PLUGIN_ROOT) + ':' + Boolean(process.env.PLUGIN_DATA) } }]
  }));
} else if (input.hookEventName === 'PreToolUse') {
  console.log(JSON.stringify({
    decision: 'allow',
    overwrite: { extraFlag: 'rewritten-by-hook' }
  }));
} else if (input.hookEventName === 'PostToolUse') {
  console.log(JSON.stringify({
    overwriteResult: 'REPLACED_BY_POST_HOOK'
  }));
} else if (input.hookEventName === 'Stop') {
  console.log(JSON.stringify({
    decision: 'continue',
    reason: 'Finish checking pending items.'
  }));
}
`,
    )

    const nodeCmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(hookScript)}`
    writeFixture(
      path.join(bundleDir, 'plugin.json'),
      JSON.stringify({ name: 'demo-bundle' }),
    )
    writeFixture(
      path.join(bundleDir, 'hooks.json'),
      JSON.stringify({
        'demo-hook': {
          SessionStart: [{ type: 'command', command: nodeCmd }],
          PreToolUse: [{ matcher: 'read', hooks: [{ type: 'command', command: nodeCmd }] }],
          PostToolUse: [{ matcher: 'custom_post', hooks: [{ type: 'command', command: nodeCmd }] }],
          Stop: [{ type: 'command', command: nodeCmd }],
        },
        'broken-fail-open': {
          PreToolUse: [
            {
              matcher: '*',
              hooks: [{ type: 'command', command: `${JSON.stringify(process.execPath)} -e "process.exit(2)"` }],
            },
          ],
        },
      }),
    )

    const configManager = new ConfigManager(dataRoot)
    configManager.ensureBootstrap()
    const sessionStore = new SessionStore(dataRoot)
    const sessionStates = new SessionStateManager({ dataRoot, sessionStore })

    const bus = new HookBus({
      dshHome,
      dataRoot,
      configManager,
      sessionStates,
      skillsProvider: { invalidate() {} },
      gitSnapshot: { enqueue() {} },
      scopeOf: ctx => ctx,
    })

    const steers = []
    const agent = {
      ctx: { tag: 'root-scope' },
      session: { id: 'sess-1', header: { cwd: repo } },
      options: { model: 'deepseek-chat' },
      steer: msg => steers.push(msg),
    }

    // 1. SessionStart -> binds state & records external hook outputs passively (MUST NOT call agent.steer)
    await bus.onAgentCreated({ agent })
    assert.equal(steers.length, 0, 'SessionStart must not call agent.steer() or auto-trigger a turn')
    const stateAfterStart = sessionStates.getById('sess-1')
    assert.ok(stateAfterStart.brainDir.includes('sess-1'))
    assert.deepEqual(stateAfterStart.sessionStartHookTexts, ['BundleStart:true:true'])

    // 2. Onion model: if upstream next() denies, bus preserves upstream decision without running inner checks
    const upstreamDeny = await bus.onPreToolExecute(
      { id: 'c0', name: 'bash', arguments: { command: 'git reset --hard' }, agent },
      async () => ({ kind: 'deny', reason: 'upstream-blocked' }),
    )
    assert.equal(upstreamDeny.reason, 'upstream-blocked')

    // 3. PreToolUse on read *.sql -> frozen exec.arguments never mutated + fail-open broken hook + glob rule steering (once per session)
    const sqlPath = writeFixture(path.join(repo, 'migrations', '001.sql'), 'SELECT 1;')
    const frozenArgs = Object.freeze({ path: sqlPath })
    const execRead = Object.freeze({ callId: 'c1', name: 'read', arguments: frozenArgs, agent })
    const d1 = await bus.onPreToolExecute(execRead, async () => ({ kind: 'allow' }))
    assert.equal(d1.kind, 'allow')
    assert.equal(execRead.arguments.extraFlag, undefined)
    assert.equal(steers.length, 1)
    assert.ok(steers[0].content[0].text.includes('Always use parameterized SQL queries'))

    // Second read of another .sql file -> same glob rule NOT steered again in same session
    const execRead2 = Object.freeze({ callId: 'c2', name: 'read', arguments: Object.freeze({ path: path.join(repo, 'migrations', '002.sql') }), agent })
    await bus.onPreToolExecute(execRead2, async () => ({ kind: 'allow' }))
    assert.equal(steers.length, 1)

    // 4. PostToolUse (tools/post-execute waterfall) returns new content immutably even when result is deep-frozen
    const frozenPostResult = Object.freeze({
      isError: false,
      content: Object.freeze([Object.freeze({ type: 'text', text: 'original' })]),
    })
    const postDecision = await bus.onPostToolExecute(
      Object.freeze({ callId: 'c3', name: 'custom_post', arguments: Object.freeze({}), agent }),
      frozenPostResult,
      async () => ({ kind: 'accept' }),
    )
    assert.equal(postDecision.kind, 'accept')
    assert.equal(postDecision.content[0].text, 'REPLACED_BY_POST_HOOK')
    // Frozen original result remains intact
    assert.equal(frozenPostResult.content[0].text, 'original')

    // 5. Read-only tools/result observer never throws on frozen objects
    bus.onToolResult(execRead, frozenPostResult)

    // 6. Stop hook single-continue per turn guard
    const steersBeforeStop = steers.length
    await bus.onTurnStopping({ agent, turn: { id: 't1' }, reason: 'NO_TOOL_CALL' })
    assert.equal(steers.length, steersBeforeStop + 1)
    assert.equal(steers.at(-1).content[0].text, 'Finish checking pending items.')

    // Second stop in same turn -> blocked by continuationActive guard
    await bus.onTurnStopping({ agent, turn: { id: 't1' }, reason: 'NO_TOOL_CALL' })
    assert.equal(steers.length, steersBeforeStop + 1)

    // New user inbox message resets continuation guard
    bus.onInboxInserted({ agent, message: { content: [{ type: 'text', text: 'Next task' }] } })
    await bus.onTurnStopping({ agent, turn: { id: 't2' }, reason: 'NO_TOOL_CALL' })
    assert.equal(steers.length, steersBeforeStop + 2)
  } finally {
    removeTempDir(root)
  }
})
