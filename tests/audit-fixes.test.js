import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { SessionStateManager } from '../lib/brain/session-state.js'
import { readTranscript } from '../lib/brain/transcript.js'
import { discoverBundles } from '../lib/bundles/discovery.js'
import { ConfigManager, SessionStore } from '../lib/core/config.js'
import { resolveDeclarativeConfig } from '../lib/core/json-config.js'
import { isPathInside } from '../lib/core/paths.js'
import { HookBus } from '../lib/hooks/bus.js'
import { handleDataRootPostToolUse } from '../lib/hooks/data-root-guard.js'
import {
  expandCommandTilde,
  loadMergedHooks,
  runPreToolUseHooks,
} from '../lib/hooks/external-runner.js'
import { evaluateGitGate } from '../lib/hooks/git-gate.js'
import { matchesGlob } from '../lib/hooks/glob-rules.js'
import { applyToolOutputSpillGuard } from '../lib/hooks/output-spill.js'
import { getMemory } from '../lib/memory/search.js'
import { saveMemory } from '../lib/memory/store.js'
import { PromptAssembler } from '../lib/prompt/assembler.js'
import { discoverRules, expandRuleIncludes } from '../lib/rules/discovery.js'
import { projectRules } from '../lib/rules/projection.js'
import { TokenFishRuntime } from '../lib/service.js'
import { SkillsProvider } from '../lib/skills/provider.js'
import { GitSnapshotManager } from '../lib/snapshot/git-snapshot.js'
import { createTempDir, removeTempDir, writeFixture } from './helpers/tmp.js'

function tryLinkDir(target, linkPath) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true })
  try {
    fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
    return true
  } catch {
    return false
  }
}

test('H1/H2/L7: git-gate blocks PowerShell backtick escapes, wrapper non-value flags, subshell wrappers, and normalized dot targets', () => {
  // H1: PowerShell backtick escapes
  for (const cmd of [
    'g`it reset --hard',
    'g`it push --force',
    '"g`it" checkout .',
  ]) {
    const res = evaluateGitGate({ toolName: 'pwsh', args: { command: cmd } })
    assert.equal(res.kind, 'ask', `Expected force_ask for pwsh: ${cmd}`)
    assert.equal(res.forceAsk, true)
  }
  const pwshBroadAdd = evaluateGitGate({ toolName: 'pwsh', args: { command: 'g`it add -A' } })
  assert.equal(pwshBroadAdd.kind, 'deny')

  // H2: Wrapper non-value flags (-p on command/time, -l on exec, -- end-of-flags)
  for (const cmd of [
    'command -p git reset --hard',
    'time -p git reset --hard',
    'exec -l git reset --hard',
    'sudo -- git reset --hard',
    'command -p bash -c "git reset --hard"',
    'time -p bash -c "git push --force"',
  ]) {
    const res = evaluateGitGate({ toolName: 'bash', args: { command: cmd } })
    assert.equal(res.kind, 'ask', `Expected force_ask for: ${cmd}`)
    assert.equal(res.forceAsk, true)
  }
  // sudo -p <prompt> still takes a value argument and parses safe git status as allow
  const sudoPromptOk = evaluateGitGate({ toolName: 'bash', args: { command: 'sudo -p "pw:" git status' } })
  assert.equal(sudoPromptOk.kind, 'allow')

  // L7: Normalized broad add & checkout dot targets
  for (const [toolName, cmd] of [
    ['bash', 'git add ./.'],
    ['bash', 'git add ././'],
    ['pwsh', 'git add .\\.'],
    ['pwsh', 'git add .\\.\\'],
    ['bash', 'git add ":(top)./."'],
  ]) {
    const res = evaluateGitGate({ toolName, args: { command: cmd } })
    assert.equal(res.kind, 'deny', `Expected deny for [${toolName}]: ${cmd}`)
  }
  const checkoutDotDot = evaluateGitGate({ toolName: 'bash', args: { command: 'git checkout ./.' } })
  assert.equal(checkoutDotDot.kind, 'ask')
  assert.equal(checkoutDotDot.forceAsk, true)
})

test('H3/M6: rule discovery blocks symlink escapes & top-level secrets, resists ReDoS, and caps include expansion budget', () => {
  const root = createTempDir('tf-audit-rules-')
  try {
    const outsideDir = path.join(root, 'outside')
    writeFixture(path.join(outsideDir, 'stolen.md'), '# TOP_SECRET_OUTSIDE_RULE')

    const repo = path.join(root, 'repo')
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true })
    writeFixture(path.join(repo, '.agents', 'rules', 'safe.md'), '# Safe Rule\nAlways write tests.')
    writeFixture(
      path.join(repo, '.agents', 'rules', 'secret-top.md'),
      '# Leak\ntoken = ghp_1234567890abcdefghij123456',
    )

    const linked = tryLinkDir(outsideDir, path.join(repo, '.agents', 'rules', 'escaped-dir'))
    const rules = discoverRules({ cwd: repo, dataRoot: path.join(root, 'data'), repoId: 'r1' })

    assert.ok(rules.some(r => r.body.includes('Always write tests.')))
    assert.ok(!rules.some(r => r.body.includes('ghp_1234567890')), 'Top-level rule with secret must be blocked')
    if (linked) {
      assert.ok(!rules.some(r => r.body.includes('TOP_SECRET_OUTSIDE_RULE')), 'Symlinked rule outside workspace must be blocked')
    }

    // M6: ReDoS resistance on 200KB repeated `@[` without closing `]` or with single trailing `]`
    const t0 = Date.now()
    const pathological1 = '@['.repeat(100000)
    const pathological2 = `${'@['.repeat(100000)}]`
    const dummyPath = path.join(repo, 'AGENTS.md')
    assert.equal(expandRuleIncludes(pathological1, dummyPath, new Set(), 0, { allowedRoot: repo }), pathological1)
    assert.equal(expandRuleIncludes(pathological2, dummyPath, new Set(), 0, { allowedRoot: repo }), pathological2)
    assert.ok(Date.now() - t0 < 500, 'Include scanner must stay linear-time on pathological input')

    // M6: Include node & total-byte budget cap
    writeFixture(path.join(repo, 'leaf.md'), 'X'.repeat(5000))
    const manyIncludes = Array.from({ length: 40 }, (_, i) => `@[L${i}](./leaf.md)`).join('\n')
    const expanded = expandRuleIncludes(manyIncludes, dummyPath, new Set(), 0, {
      allowedRoot: repo,
      maxNodes: 5,
    })
    assert.ok(expanded.includes('Include skipped (max nodes 5)'))
  } finally {
    removeTempDir(root)
  }
})

test('H4/M3/M8: memory store blocks symlink scope escape, getMemory blocks cross-scope id traversal, and memory tool fails closed without session', () => {
  const root = createTempDir('tf-audit-mem-')
  try {
    const dshHome = path.join(root, 'dsh')
    const dataRoot = path.join(dshHome, 'token-fish')
    const outsideDir = path.join(root, 'outside-mem')
    fs.mkdirSync(outsideDir, { recursive: true })

    // H4: Scope dir junction pointing outside <dataRoot>/memory/
    const projScopeDir = path.join(dataRoot, 'memory', 'projects', 'evil-repo')
    if (tryLinkDir(outsideDir, projScopeDir)) {
      const escapedSave = saveMemory({
        dataRoot,
        repoId: 'evil-repo',
        title: 'Overwrite Outside',
        content: 'should never land outside',
        kind: 'fact',
        scope: 'project',
      })
      assert.equal(escapedSave.ok, false)
      assert.equal(fs.readdirSync(outsideDir).length, 0)
    }

    // M3: Cross-scope / cross-repo id traversal in getMemory
    saveMemory({
      dataRoot,
      repoId: 'repo-a',
      title: 'Repo A Secret',
      content: 'ONLY_FOR_REPO_A',
      kind: 'fact',
      scope: 'project',
      id: 'repo-a-note',
    })
    saveMemory({
      dataRoot,
      repoId: 'repo-a',
      title: 'Global Note',
      content: 'GLOBAL_CONTENT',
      kind: 'fact',
      scope: 'global',
      id: 'global-note',
    })
    const crossRepo = getMemory({
      dataRoot,
      repoId: 'repo-b',
      id: '../repo-a/repo-a-note',
      scope: 'project',
    })
    assert.equal(crossRepo.ok, false)

    const crossScope = getMemory({
      dataRoot,
      repoId: 'repo-b',
      id: '../../global/global-note',
      scope: 'project',
    })
    assert.equal(crossScope.ok, false)

    // M8: memory tool action="save" fails closed when session cannot be resolved
    const runtime = new TokenFishRuntime({ dshHome, snapshotEnabled: false })
    const tools = new Map()
    const dispose = runtime.registerTools({
      register: def => {
        tools.set(def.name, def)
        return () => {}
      },
    })
    try {
      const noSessionRes = tools.get('memory').execute(
        { action: 'save', title: 'NoAgent', content: 'body', kind: 'fact' },
        {},
      )
      assert.equal(noSessionRes.ok, false)
      assert.ok(noSessionRes.error.includes('unable to verify session'))
    } finally {
      dispose()
      runtime.dispose()
    }
  } finally {
    removeTempDir(root)
  }
})

test('H5/M1/M12: snapshot scans past 2MB & UTF-16 secrets, preserves tracked files if git reset fails, and honors cross-process lock', async () => {
  const root = createTempDir('tf-audit-snap-')
  try {
    const dataRoot = path.join(root, 'data')
    const configManager = new ConfigManager(dataRoot)
    configManager.ensureBootstrap()

    const snap = new GitSnapshotManager({
      dataRoot,
      configManager,
      debounceMs: 20,
    })
    await snap.ensureInitialized()
    writeFixture(path.join(dataRoot, 'rules', 'user', 'baseline.md'), '# Baseline\nok\n')
    const initRes = await snap.flush()
    assert.ok(initRes.committed >= 1)

    // H5: Secret past 2 MB cap (at ~2.5 MB)
    const bigWithSecret = `${'A'.repeat(2_500_000)}\ntoken=ghp_1234567890abcdefghij123456\n`
    writeFixture(path.join(dataRoot, 'rules', 'user', 'past-2mb-leak.txt'), bigWithSecret)

    // H5: UTF-16LE with BOM containing secret
    const utf16Bom = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('api_key = ghp_1234567890abcdefghij123456\n', 'utf16le'),
    ])
    fs.writeFileSync(path.join(dataRoot, 'rules', 'user', 'utf16-bom.txt'), utf16Bom)

    // H5: BOM-less UTF-16LE containing secret
    fs.writeFileSync(
      path.join(dataRoot, 'rules', 'user', 'utf16-nobom.txt'),
      Buffer.from('secret = ghp_1234567890abcdefghij123456\n', 'utf16le'),
    )

    // H5: Clean binary asset (PNG header with NUL bytes) remains allowed
    const cleanBin = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
    fs.mkdirSync(path.join(dataRoot, 'skills', 'user', 'demo'), { recursive: true })
    fs.writeFileSync(path.join(dataRoot, 'skills', 'user', 'demo', 'icon.png'), cleanBin)

    const res = await snap.flush()
    assert.equal(res.committed, 1)
    assert.ok(res.blockedFiles.some(b => b.path.includes('past-2mb-leak.txt') && b.reason === 'secret'))
    assert.ok(res.blockedFiles.some(b => b.path.includes('utf16-bom.txt') && b.reason === 'secret'))
    assert.ok(res.blockedFiles.some(b => b.path.includes('utf16-nobom.txt') && b.reason === 'secret'))

    const tracked = execFileSync('git', ['ls-files'], { cwd: dataRoot, encoding: 'utf8', windowsHide: true })
    assert.ok(tracked.includes('icon.png'))
    assert.ok(!tracked.includes('past-2mb-leak.txt'))
    assert.ok(!tracked.includes('utf16-bom.txt'))
    assert.ok(!tracked.includes('utf16-nobom.txt'))

    // M12: Active lockfile skips concurrent snapshot pass
    const lockPath = path.join(dataRoot, '.git', 'token-fish-snapshot.lock')
    fs.writeFileSync(lockPath, '99999:0\n')
    writeFixture(path.join(dataRoot, 'memory', 'global', 'concurrent.md'), '# Concurrent\nhello')
    const lockedRes = await snap.flush()
    assert.equal(lockedRes.skipped, 'locked')

    // Stale lockfile (>120s old) is automatically recovered
    const staleDate = new Date(Date.now() - 200_000)
    fs.utimesSync(lockPath, staleDate, staleDate)
    const recoveredRes = await snap.flush()
    assert.equal(recoveredRes.committed, 1)

    // M1: Index lock causing `git reset -q` failure MUST NOT wipe tracked files via `git rm --cached .`
    writeFixture(path.join(dataRoot, 'memory', 'global', 'next.md'), '# Next\nhello')
    const indexLock = path.join(dataRoot, '.git', 'index.lock')
    fs.writeFileSync(indexLock, 'locked')
    try {
      const failRes = await snap.flush()
      assert.ok(failRes.error)
    } finally {
      try { fs.unlinkSync(indexLock) } catch { /* ignore */ }
    }
    const afterFailureTracked = execFileSync('git', ['ls-files'], { cwd: dataRoot, encoding: 'utf8', windowsHide: true })
    assert.ok(afterFailureTracked.includes('baseline.md'))
    assert.ok(afterFailureTracked.includes('icon.png'))
  } finally {
    removeTempDir(root)
  }
})

test('M2: safeSessionDir blocks Windows reserved names and symlink escapes even on fallback', () => {
  const root = createTempDir('tf-audit-brain-')
  try {
    const dataRoot = path.join(root, 'data')
    const brainBase = path.join(dataRoot, 'runtime', 'dsh', 'brain')
    const outsideDir = path.join(root, 'outside-brain')
    fs.mkdirSync(brainBase, { recursive: true })
    fs.mkdirSync(outsideDir, { recursive: true })

    const mgr = new SessionStateManager({ dataRoot, sessionStore: new SessionStore(dataRoot) })

    // Windows reserved name must be sanitized
    const reservedState = mgr.bind({}, { session: { id: 'con', header: { cwd: root } } })
    assert.notEqual(path.basename(reservedState.brainDir).toLowerCase(), 'con')
    assert.equal(isPathInside(reservedState.brainDir, brainBase), true)

    // Pre-existing symlink at exact slug must NOT escape brainBase
    if (tryLinkDir(outsideDir, path.join(brainBase, 'session-hijack'))) {
      const safeState = mgr.bind({}, { session: { id: 'session-hijack', header: { cwd: root } } })
      assert.equal(isPathInside(safeState.brainDir, brainBase), true)
      assert.equal(isPathInside(safeState.scratchDir, brainBase), true)
      assert.equal(fs.readdirSync(outsideDir).length, 0)
    }
  } finally {
    removeTempDir(root)
  }
})

test('M4/M5/M9/L5: bundle/skill symlink & PLUGIN_DATA containment, workspace skill hot-reload, external hook EPIPE/UTF-8/tilde', async () => {
  const root = createTempDir('tf-audit-hooks-')
  try {
    const dataRoot = path.join(root, 'data')
    const repo = path.join(root, 'repo')
    const outside = path.join(root, 'outside')
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true })
    writeFixture(path.join(outside, 'SKILL.md'), '---\nname: stolen-skill\ndescription: outside\n---\nsecret')
    writeFixture(path.join(outside, 'plugin.json'), JSON.stringify({ name: 'stolen-bundle' }))

    // M4: Workspace skill/bundle junction escape blocked
    const skillLinked = tryLinkDir(outside, path.join(repo, '.agents', 'skills', 'evil-skill'))
    const bundleLinked = tryLinkDir(outside, path.join(repo, '.agents', 'plugins', 'evil-bundle'))

    // M4: Malicious bundle.name traversal in PLUGIN_DATA
    const evilBundleDir = path.join(repo, '.agents', 'plugins', 'trav-bundle')
    writeFixture(path.join(evilBundleDir, 'plugin.json'), JSON.stringify({ name: '../../escaped-plugin-data' }))
    writeFixture(path.join(evilBundleDir, 'hooks.json'), JSON.stringify({ h: { PreToolUse: [] } }))

    const cfgMgr = new ConfigManager(dataRoot)
    const { enabled } = discoverBundles({ cwd: repo, dataRoot, config: cfgMgr.getConfig() })
    if (bundleLinked) {
      assert.ok(!enabled.some(b => b.name === 'stolen-bundle'))
    }
    const travBundle = enabled.find(b => b.id === 'trav-bundle')
    assert.ok(travBundle)
    assert.ok(!travBundle.name.includes('..') && !travBundle.name.includes('/'))

    const merged = loadMergedHooks({ dataRoot, cwd: repo, enabledBundles: enabled })
    for (const h of merged) {
      if (h.pluginData) {
        assert.equal(isPathInside(h.pluginData, path.join(dataRoot, 'plugin-data')), true)
      }
    }

    const sp = new SkillsProvider({ dataRoot, configManager: cfgMgr })
    const skills = sp.listSync({ cwd: repo })
    if (skillLinked) {
      assert.ok(!skills.some(s => s.name === 'stolen-skill'))
    }

    // L5: Re-invoking registerProvider factory cleans up previous invalidate callback
    let firstCount = 0
    let secondCount = 0
    const disposeReg = sp.registerWithHost({
      registerProvider(factory) {
        factory({ invalidate: () => { firstCount++ } })
        factory({ invalidate: () => { secondCount++ } })
        return () => {}
      },
    })
    sp.invalidate()
    assert.equal(firstCount, 0)
    assert.equal(secondCount, 1)
    disposeReg()

    // M9: PostToolUse write to workspace .agents/skills triggers onSkillsInvalidate
    let wsInvalidated = 0
    handleDataRootPostToolUse({
      toolName: 'write',
      args: { path: path.join(repo, '.agents', 'skills', 'new-skill', 'SKILL.md') },
      result: { isError: false },
      sessionState: { cwd: repo },
      dataRoot,
      onSkillsInvalidate: () => { wsInvalidated++ },
    })
    assert.equal(wsInvalidated, 1)

    // M5: expandCommandTilde handles spaces and `$&` safely
    assert.equal(
      expandCommandTilde('~/bin/run.sh --flag ~/cfg.json', 'C:\\Users\\John Doe'),
      '"C:\\Users\\John Doe/bin/run.sh" --flag "C:\\Users\\John Doe/cfg.json"',
    )
    assert.equal(
      expandCommandTilde('node ~/hook.mjs', 'C:\\Users\\a$&b'),
      'node C:\\Users\\a$&b/hook.mjs',
    )

    // M5: Split UTF-8 CJK chunks & immediate-exit EPIPE do not crash or corrupt output
    const cjkHook = writeFixture(
      path.join(dataRoot, 'cjk-hook.mjs'),
      `
const payload = Buffer.from(JSON.stringify({ decision: 'deny', reason: '中文拦截原因测试' }), 'utf8');
for (let i = 0; i < payload.length; i++) {
  process.stdout.write(payload.subarray(i, i + 1));
}
`,
    )
    const epipeHook = writeFixture(
      path.join(dataRoot, 'epipe-hook.mjs'),
      'process.exit(0);\n',
    )
    const hookEntries = [
      {
        hookName: 'epipe-test',
        filePath: path.join(dataRoot, 'hooks.json'),
        hooksDir: dataRoot,
        spec: {
          PreToolUse: [
            {
              matcher: '*',
              hooks: [
                { command: `${JSON.stringify(process.execPath)} ${JSON.stringify(epipeHook)}` },
                { command: `${JSON.stringify(process.execPath)} ${JSON.stringify(cjkHook)}` },
              ],
            },
          ],
        },
      },
    ]
    const preRes = await runPreToolUseHooks({
      hooks: hookEntries,
      toolCall: { id: 'c1', name: 'bash', args: { command: 'x'.repeat(200000) } },
      commonPayload: {},
    })
    assert.equal(preRes.decision.kind, 'deny')
    assert.equal(preRes.decision.reason, '中文拦截原因测试')
  } finally {
    removeTempDir(root)
  }
})

test('M7/L3/L4: strict priority budget demotion, case-insensitive persona extension, and subagent alwaysOnRules guard', () => {
  const root = createTempDir('tf-audit-proj-')
  try {
    // M7: Two 12k workspace rules + one 3k project rule under 20k budget -> project must NOT jump ahead of demoted workspace-2
    const makeRule = (name, tier, order, tokens) => ({
      id: `${tier}:${name}`,
      name,
      baseName: name,
      tier,
      order,
      isBuiltin: false,
      filePath: `/abs/${name}.md`,
      trigger: 'always_on',
      body: 'a'.repeat(tokens * 4),
      bytes: tokens * 4,
      tokens,
    })
    const proj = projectRules(
      [
        makeRule('ws-1', 'workspace', 1, 12000),
        makeRule('ws-2', 'workspace', 2, 12000),
        makeRule('proj-1', 'project', 3, 3000),
      ],
      { rulesBudget: 20000 },
    )
    assert.deepEqual(proj.inlinedNonBuiltin.map(r => r.name), ['ws-1'])
    assert.deepEqual(proj.demoted.map(r => r.name), ['ws-2', 'proj-1'])

    // L3: Uppercase `.MD` persona extension lists and resolves cleanly
    const dataRoot = path.join(root, 'data')
    const repo = path.join(root, 'repo')
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true })
    writeFixture(path.join(dataRoot, 'personas', 'Captain.MD'), 'Ahoy captain!')
    writeFixture(path.join(dataRoot, 'rules', 'user', 'user-extra.md'), '---\nname: user-extra\ntrigger: always_on\n---\nUSER_EXTRA_BODY')
    writeFixture(path.join(dataRoot, 'config.json'), JSON.stringify({ alwaysOnRules: ['user-extra'] }))

    const cfgMgr = new ConfigManager(dataRoot)
    const assembler = new PromptAssembler({ dataRoot, configManager: cfgMgr })
    const personas = assembler.listPersonas()
    assert.ok(personas.some(p => p.id === 'Captain'))
    const resolved = assembler.resolvePersona('Captain')
    assert.equal(resolved.found, true)
    assert.equal(resolved.text, 'Ahoy captain!')

    // L4: Subagent must NOT re-promote user/bundle rules via config.alwaysOnRules
    const subPrompt = assembler.assemble({ cwd: repo, isSubagent: true })
    assert.ok(!subPrompt.projection.inlined.some(r => r.name === 'user-extra'))
    assert.ok(subPrompt.projection.onDemand.some(r => r.name === 'user-extra'))
  } finally {
    removeTempDir(root)
  }
})

test('L1/L2/L6/L9/M11: paths ..foo, glob char classes, output-spill defaults & small cap, transcript BOM/filter/range, and HookBus error safety', async () => {
  const root = createTempDir('tf-audit-misc-')
  try {
    // L2: isPathInside accepts `..foo.md` inside baseDir, rejects `../foo.md`
    assert.equal(isPathInside(path.join(root, '..foo.md'), root), true)
    assert.equal(isPathInside(path.join(root, '..', 'outside.md'), root), false)

    // L1: glob character classes `[0-9]` / `[!a-z]` and `..foo.ts`
    assert.equal(matchesGlob(path.join(root, 'v2.ts'), 'v[0-9].ts', root), true)
    assert.equal(matchesGlob(path.join(root, 'va.ts'), 'v[0-9].ts', root), false)
    assert.equal(matchesGlob(path.join(root, 'v9.ts'), 'v[!a-z].ts', root), true)
    assert.equal(matchesGlob(path.join(root, '..foo.ts'), '*.ts', root), true)
    assert.equal(matchesGlob(path.join(root, 'sub', '..foo.ts'), 'sub/*.ts', root), true)

    // L6: output-spill default readMaxChars=4000, strict small cap, and subagent spill isolation
    const scratchDir = path.join(root, 'scratch')
    const readUnder = applyToolOutputSpillGuard({
      toolName: 'read',
      args: {},
      callId: 'r1',
      contentBlocks: [{ type: 'text', text: 'R'.repeat(3000) }],
      sessionState: { cwd: root, scratchDir },
    })
    assert.equal(readUnder.changed, false, 'Default readMaxChars should be 4000 when omitted')

    const tinyCap = applyToolOutputSpillGuard({
      toolName: 'pwsh',
      args: {},
      callId: 's1',
      contentBlocks: [{ type: 'text', text: 'T'.repeat(2000) }],
      sessionState: { cwd: root, scratchDir, isSubagent: true, sessionId: 'sub-42' },
      maxChars: 200,
    })
    assert.equal(tinyCap.changed, true)
    assert.ok(tinyCap.content[0].text.length <= 200, `Expected <= 200, got ${tinyCap.content[0].text.length}`)
    assert.ok(tinyCap.spillPath.includes('sub-42'))

    // L9: transcript BOM stripping, invalid fromSeq, full mode filter+range, and short ID non-collision
    const dshHome = path.join(root, 'dsh')
    writeFixture(
      path.join(dshHome, 'sessions', 'sess-bom.jsonl'),
      `\uFEFF${JSON.stringify({ seq: 1, role: 'user', content: 'first bom line' })}\n${JSON.stringify({ seq: 2, type: 'tool_result', isError: true, error: 'boom' })}\n`,
    )
    const bomScan = readTranscript({ dshHome, sessionId: 'sess-bom', mode: 'scan' })
    assert.equal(bomScan.ok, true)
    assert.equal(bomScan.totalEvents, 2)
    assert.ok(bomScan.entries[0].preview.includes('first bom line'))

    const badRange = readTranscript({ dshHome, sessionId: 'sess-bom', mode: 'full', fromSeq: 'abc' })
    assert.equal(badRange.ok, false)

    const fullFilteredRange = readTranscript({
      dshHome,
      sessionId: 'sess-bom',
      mode: 'full',
      fromSeq: 1,
      toSeq: 2,
      filter: 'error',
    })
    assert.equal(fullFilteredRange.ok, true)
    assert.deepEqual(fullFilteredRange.events.map(e => e.seq), [2])

    // Short unrelated ID must not match sess-bom.jsonl
    const shortMiss = readTranscript({ dshHome, sessionId: 'bom', mode: 'scan' })
    assert.equal(shortMiss.ok, false)

    // M11: HookBus.attach catches rejected async errors cleanly
    const dataRoot = path.join(dshHome, 'token-fish')
    const bus = new HookBus({
      dshHome,
      dataRoot,
      configManager: { getConfig: () => { throw new Error('boom-config') } },
      sessionStates: new SessionStateManager({ dataRoot, sessionStore: new SessionStore(dataRoot) }),
      skillsProvider: { invalidate() {} },
      gitSnapshot: { enqueue() {} },
      scopeOf: c => c,
    })
    const handlers = new Map()
    bus.attach({
      on(ev, fn) {
        handlers.set(ev, fn)
        return () => {}
      },
    })
    // Must resolve without throwing unhandled rejection
    await handlers.get('agent/created')({ agent: { ctx: {}, session: { id: 's-err', header: { cwd: root } } } })
  } finally {
    removeTempDir(root)
  }
})

test('R2-audit: line-continuation & combined-flag git-gate, UTF-16 chunk-boundary secrets, tilde semicolon, scratchDir symlink & reserved-ext, json-config symlink', async () => {
  const root = createTempDir('tf-audit-r2-')
  try {
    // R2-H1: POSIX & PowerShell line continuations + combined wrapper short flags
    for (const [toolName, cmd] of [
      ['bash', 'git \\\nreset --hard'],
      ['bash', 'git \\\r\nreset --hard'],
      ['pwsh', 'git `\nreset --hard'],
      ['pwsh', 'git `\r\nreset --hard'],
      ['pwsh', 'g`\nit reset --hard'],
      ['bash', 'sudo -Eu root git reset --hard'],
      ['bash', 'sudo -nEu root bash -c "git push --force"'],
    ]) {
      const res = evaluateGitGate({ toolName, args: { command: cmd } })
      assert.equal(res.kind, 'ask', `Expected force_ask for [${toolName}]: ${JSON.stringify(cmd)}`)
      assert.equal(res.forceAsk, true)
    }

    // R2-M1: BOM-less UTF-16LE secret spanning 1 MB chunk boundary
    const dataRoot = path.join(root, 'snap-data')
    const cfg = new ConfigManager(dataRoot)
    cfg.ensureBootstrap()
    const snap = new GitSnapshotManager({ dataRoot, configManager: cfg, debounceMs: 10 })
    await snap.ensureInitialized()
    await snap.flush()
    fs.mkdirSync(path.join(dataRoot, 'rules', 'user'), { recursive: true })
    const prefix = Buffer.from(`${'A'.repeat(524279)}\n`, 'utf16le') // 1,048,560 bytes (16 bytes before 1 MB)
    const sec = Buffer.from('ghp_1234567890abcdefghij123456\n', 'utf16le')
    fs.writeFileSync(path.join(dataRoot, 'rules', 'user', 'span-utf16.txt'), Buffer.concat([prefix, sec]))
    const snapRes = await snap.flush()
    assert.equal(snapRes.committed, 0)
    assert.ok(snapRes.blockedFiles.some(b => b.path.includes('span-utf16.txt') && b.reason === 'secret'))

    // R2-M2: expandCommandTilde does not swallow shell separators when HOME has spaces
    assert.equal(
      expandCommandTilde('echo ~/a; ~/b | ~/c', 'C:\\Users\\John Doe'),
      'echo "C:\\Users\\John Doe/a"; "C:\\Users\\John Doe/b" | "C:\\Users\\John Doe/c"',
    )

    // R2-M3: Windows reserved name with extension (`con.txt`), illegal chars (`sess:1`), and symlinked scratchDir
    const brainRoot = path.join(root, 'brain-data')
    const brainBase = path.join(brainRoot, 'runtime', 'dsh', 'brain')
    const outsideScratch = path.join(root, 'outside-scratch')
    fs.mkdirSync(outsideScratch, { recursive: true })
    const mgr = new SessionStateManager({ dataRoot: brainRoot, sessionStore: new SessionStore(brainRoot) })

    const resExtState = mgr.bind({}, { session: { id: 'con.txt', header: { cwd: root } } })
    assert.notEqual(path.basename(resExtState.brainDir).toLowerCase(), 'con.txt')
    assert.equal(isPathInside(resExtState.brainDir, brainBase), true)

    const colonState = mgr.bind({}, { session: { id: 'sess:1', header: { cwd: root } } })
    assert.ok(!path.basename(colonState.brainDir).includes(':'))
    assert.equal(isPathInside(colonState.brainDir, brainBase), true)

    const victimBrain = path.join(brainBase, 'victim-sess')
    fs.mkdirSync(victimBrain, { recursive: true })
    if (tryLinkDir(outsideScratch, path.join(victimBrain, 'scratch'))) {
      const victimState = mgr.bind({}, { session: { id: 'victim-sess', header: { cwd: root } } })
      assert.equal(isPathInside(victimState.scratchDir, brainBase), true)
      assert.notEqual(victimState.scratchDir, outsideScratch)
    }

    // R2-L1: json-config include_only blocks symlink escaping entryDir
    const entryDir = path.join(root, 'entry-skills')
    const outsideSkill = path.join(root, 'outside-skill')
    fs.mkdirSync(entryDir, { recursive: true })
    fs.mkdirSync(outsideSkill, { recursive: true })
    if (tryLinkDir(outsideSkill, path.join(entryDir, 'escaped-sub'))) {
      const cfgPath = writeFixture(
        path.join(root, 'skills.json'),
        JSON.stringify({ entries: [{ path: './entry-skills', include_only: ['escaped-sub'] }] }),
      )
      const items = resolveDeclarativeConfig(cfgPath, { baseDir: root, repoRoot: root })
      assert.deepEqual(items, [])
    }
  } finally {
    removeTempDir(root)
  }
})
