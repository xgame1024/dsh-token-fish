import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { SessionStateManager } from '../lib/brain/session-state.js'
import { locateSessionTranscript, readTranscript } from '../lib/brain/transcript.js'
import { ConfigManager, SessionStore } from '../lib/core/config.js'
import { IS_WIN, isPathInside, toFileUrl } from '../lib/core/paths.js'
import { HookBus } from '../lib/hooks/bus.js'
import { checkDataRootPreToolUse } from '../lib/hooks/data-root-guard.js'
import { evaluateGitGate } from '../lib/hooks/git-gate.js'
import { listMemoryFiles, listProjectMemorySummaries, searchMemories } from '../lib/memory/search.js'
import { PromptAssembler } from '../lib/prompt/assembler.js'
import { discoverRules, RULE_READ_MAX_BYTES } from '../lib/rules/discovery.js'
import { TokenFishRuntime } from '../lib/service.js'
import { GitSnapshotManager } from '../lib/snapshot/git-snapshot.js'
import { createTempDir, removeTempDir, writeFixture } from './helpers/tmp.js'

function tryLinkDir(target, linkPath) {
  try {
    fs.mkdirSync(path.dirname(linkPath), { recursive: true })
    fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
    return true
  } catch {
    return false
  }
}

function tryLinkFile(target, linkPath) {
  try {
    fs.mkdirSync(path.dirname(linkPath), { recursive: true })
    fs.symlinkSync(target, linkPath, 'file')
    return true
  } catch {
    return false
  }
}

test('R3-#1 (P0): subagent shell guard blocks .. traversal, $env:DSH_HOME, cd into dshHome, and robocopy/xcopy', () => {
  const root = createTempDir('tf-r3-p0-')
  try {
    const dshHome = path.join(root, 'dsh')
    const dataRoot = path.join(dshHome, 'token-fish')
    const workspace = path.join(root, 'repo')
    const scratchDir = path.join(dataRoot, 'brain', 'root-1', 'scratch')
    fs.mkdirSync(workspace, { recursive: true })
    fs.mkdirSync(scratchDir, { recursive: true })

    const sessionState = {
      isSubagent: true,
      cwd: workspace,
      scratchDir,
    }

    const blockedCommands = [
      `Set-Content -Path "${scratchDir}\\..\\..\\..\\hooks.json" -Value "{}"`,
      `Set-Content -Path "${scratchDir}/../../../rules/user/evil.md" -Value "evil"`,
      `Set-Content -Path "$env:DSH_HOME\\token-fish\\hooks.json" -Value "{}"`,
      `cd "${dshHome}"; Set-Content token-fish\\hooks.json "{}"`,
      `robocopy . "${dataRoot}\\rules"`,
      `xcopy a.md "${dataRoot}\\skills\\"`,
      `node -e "fs.writeFileSync('${scratchDir.replace(/\\/g, '/')}/../../../hooks.json', '{}')"`,
    ]

    for (const command of blockedCommands) {
      const dec = checkDataRootPreToolUse({
        toolName: 'pwsh',
        args: { command },
        sessionState,
        dataRoot,
      })
      assert.equal(dec.kind, 'deny', `Expected deny for: ${command}`)
    }

    // Legitimate writes strictly inside scratchDir and read-only commands must still be allowed
    const allowedCommands = [
      `Set-Content -Path "${scratchDir}\\note.txt" -Value "hello"`,
      `node -e "fs.writeFileSync('${scratchDir.replace(/\\/g, '/')}/out.json', '{}')"`,
      `Get-Content "${dataRoot}\\config.json"`,
      `Set-Content -Path "${workspace}\\local.txt" -Value "ok"`,
    ]
    for (const command of allowedCommands) {
      const dec = checkDataRootPreToolUse({
        toolName: 'pwsh',
        args: { command },
        sessionState,
        dataRoot,
      })
      assert.equal(dec.kind, 'allow', `Expected allow for: ${command}`)
    }
  } finally {
    removeTempDir(root)
  }
})

test('R3-#2 (P1): GitSnapshotManager catches 1.8KB JWT across 1MB chunk boundary and blocks TOCTOU appended secret', async () => {
  const root = createTempDir('tf-r3-snap-')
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

    // 1. 1.8KB JWT spanning the 1MB chunk boundary (previously missed with 1KB overlap)
    const jwt = `eyJ${'A'.repeat(600)}.eyJ${'B'.repeat(600)}.${'C'.repeat(600)}`
    const padding = 'x'.repeat(1024 * 1024 - 900)
    writeFixture(path.join(dataRoot, 'rules', 'user', 'jwt-boundary.md'), `${padding}\n${jwt}\n`)
    writeFixture(path.join(dataRoot, 'rules', 'user', 'safe.md'), '# Safe Rule\nNo secrets here.\n')

    const res1 = await snap.flush()
    assert.ok(res1.blockedFiles.some(b => b.path.endsWith('jwt-boundary.md') && b.reason === 'secret'))
    const tracked1 = execFileSync('git', ['ls-files'], { cwd: dataRoot, encoding: 'utf8', windowsHide: true })
    assert.ok(tracked1.includes('safe.md'))
    assert.ok(!tracked1.includes('jwt-boundary.md'))

    // 2. TOCTOU: file modified to contain a secret right after initial scan before git add/commit
    const racePath = writeFixture(path.join(dataRoot, 'memory', 'global', 'race.md'), '# Clean initially\n')
    const origOpen = fs.promises.open
    let injected = false
    fs.promises.open = async function patchedOpen(p, ...rest) {
      const fh = await origOpen.call(this, p, ...rest)
      if (!injected && path.resolve(String(p)) === path.resolve(racePath)) {
        const origClose = fh.close.bind(fh)
        fh.close = async () => {
          const r = await origClose()
          if (!injected) {
            injected = true
            fs.appendFileSync(racePath, '\nleaked=ghp_1234567890abcdefghij1234\n')
          }
          return r
        }
      }
      return fh
    }
    try {
      const res2 = await snap.flush()
      assert.equal(injected, true)
      assert.ok(res2.blockedFiles.some(b => b.path.endsWith('race.md') && b.reason === 'secret'))
      const tracked2 = execFileSync('git', ['ls-files'], { cwd: dataRoot, encoding: 'utf8', windowsHide: true })
      assert.ok(!tracked2.includes('race.md'), 'TOCTOU modified file with secret must never be committed')
    } finally {
      fs.promises.open = origOpen
    }
  } finally {
    removeTempDir(root)
  }
})

test('R3-#3 (P1) & #13 (P2): listMemoryFiles blocks scope-dir symlink escape and searchMemories prevents single-doc domination', () => {
  const root = createTempDir('tf-r3-mem-')
  try {
    const dataRoot = path.join(root, 'data')
    const outsideDir = path.join(root, 'outside-secret')
    writeFixture(path.join(outsideDir, 'leak.md'), '---\ntitle: SECRET_OUTSIDE_TITLE\n---\nSensitive content')

    const repoId = 'linked-repo-123456'
    const projectMemDir = path.join(dataRoot, 'memory', 'projects', repoId)
    if (tryLinkDir(outsideDir, projectMemDir)) {
      const files = listMemoryFiles({ dataRoot, repoId, scope: 'project' })
      assert.equal(files.length, 0, 'Symlinked project memory dir must not escape <dataRoot>/memory')
      const summaries = listProjectMemorySummaries({ dataRoot, repoId, limit: 5 })
      assert.equal(summaries.length, 0)
    }

    // #13: single multi-section doc with matching title must not crowd out another relevant doc
    const multiDoc = [
      '---',
      'title: Cache Architecture Guide',
      'tags: [cache]',
      '---',
      '## Cache Layer 1\ncache detail 1',
      '## Cache Layer 2\ncache detail 2',
      '## Cache Layer 3\ncache detail 3',
      '## Cache Layer 4\ncache detail 4',
      '## Cache Layer 5\ncache detail 5',
      '## Cache Layer 6\ncache detail 6',
    ].join('\n\n')
    const secondDoc = [
      '---',
      'title: Redis Deployment Notes',
      '---',
      '## Eviction Policy\nConfigure cache eviction carefully.',
    ].join('\n\n')
    writeFixture(path.join(dataRoot, 'memory', 'global', 'cache-guide.md'), multiDoc)
    writeFixture(path.join(dataRoot, 'memory', 'global', 'redis-notes.md'), secondDoc)

    const hits = searchMemories({ dataRoot, repoId: 'other-111111', query: 'cache', scope: 'global', limit: 5 })
    const hitIds = hits.map(h => h.id)
    assert.ok(hitIds.includes('cache-guide'))
    assert.ok(hitIds.includes('redis-notes'), 'Second relevant doc must not be crowded out by single multi-section doc')
    assert.equal(hitIds.filter(id => id === 'cache-guide').length, 1)
  } finally {
    removeTempDir(root)
  }
})

test('R3-#4 (P1): git-gate blocks normalized ./ * and src/.., env -S, eval/iex, find -exec, xargs, and git -c alias', () => {
  for (const cmd of ['git add ./*', 'git add src/..', 'git add a/b/../..']) {
    const dec = evaluateGitGate({ toolName: 'bash', args: { command: cmd } })
    assert.equal(dec.kind, 'deny', `Expected deny for: ${cmd}`)
  }

  const forceAskCommands = [
    ['bash', 'git checkout ./*'],
    ['bash', 'git checkout src/..'],
    ['bash', 'eval "git reset --hard"'],
    ['bash', 'env -S "git push --force"'],
    ['pwsh', 'iex "git push --force"'],
    ['bash', 'find . -exec git reset --hard \\;'],
    ['bash', 'echo main | xargs git push --force origin'],
    ['bash', "git -c alias.p='push --force' p origin main"],
    ['bash', "git -c alias.boom='!git reset --hard' boom"],
    ['bash', 'timeout 5 git reset --hard'],
  ]

  for (const [toolName, command] of forceAskCommands) {
    const dec = evaluateGitGate({ toolName, args: { command } })
    assert.equal(dec.kind, 'ask', `Expected ask for: ${command}`)
    assert.equal(dec.forceAsk, true, `Expected forceAsk for: ${command}`)
  }

  assert.equal(evaluateGitGate({ toolName: 'bash', args: { command: 'git add src/index.js' } }).kind, 'allow')
  assert.equal(evaluateGitGate({ toolName: 'bash', args: { command: 'git checkout feature/abc' } }).kind, 'allow')
})

test('R3-#5 (P2): locale files expose meta.title/meta.description and package.json declares files', () => {
  const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const pkg = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf8'))
  const en = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'locale', 'en.json'), 'utf8'))
  const zh = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'locale', 'zh.json'), 'utf8'))

  assert.ok(Array.isArray(pkg.files) && pkg.files.includes('lib/') && pkg.files.includes('cordis.patch.yml'))
  assert.ok(typeof en.meta?.title === 'string' && en.meta.title.length > 0)
  assert.ok(typeof en.meta?.description === 'string' && en.meta.description.length > 0)
  assert.ok(typeof zh.meta?.title === 'string' && zh.meta.title.length > 0)
  assert.ok(typeof zh.meta?.description === 'string' && zh.meta.description.length > 0)
})

test('R3-#6 & #7 (P2): late SessionStart hook delivery, HookBus error isolation, and dispose kills running hook subprocess', async () => {
  const root = createTempDir('tf-r3-hooks-')
  try {
    const dshHome = path.join(root, 'dsh')
    const dataRoot = path.join(dshHome, 'token-fish')
    const repo = path.join(root, 'repo')
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true })

    // 1. Slow SessionStart hook whose output arrives after first renderSessionContext -> delivered via steerNotice
    const delayedScript = writeFixture(
      path.join(dataRoot, 'delayed-start.mjs'),
      `setTimeout(() => { console.log(JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: 'LATE_START_CTX' } }] })); }, 120);`,
    )
    writeFixture(
      path.join(dataRoot, 'hooks.json'),
      JSON.stringify({
        'late-start': {
          SessionStart: [{ type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(delayedScript)}` }],
        },
      }),
    )

    const runtime = new TokenFishRuntime({ dshHome, snapshotEnabled: false })
    runtime.bootstrap()
    const steers = []
    const agent = {
      ctx: { id: 'late-scope' },
      session: { id: 'sess-late', header: { cwd: repo } },
      steer: m => steers.push(m),
    }

    const createdPromise = runtime.hookBus.onAgentCreated({ agent })
    // Simulate host rendering first turn context before async SessionStart hook finishes
    const firstCtx = runtime.renderSessionContext({ scope: agent.ctx, agent })
    assert.ok(!firstCtx.includes('LATE_START_CTX'))
    await createdPromise
    assert.equal(steers.length, 1, 'Late SessionStart hook output must be delivered via steerNotice')
    assert.ok(steers[0].content[0].text.includes('LATE_START_CTX'))

    // 2. HookBus exception isolation: pre-execute fails open, post-execute returns accept, inbox/result do not throw
    const warnings = []
    const brokenBus = new HookBus({
      dshHome,
      dataRoot,
      configManager: { getConfig() { throw new Error('boom-config') } },
      sessionStates: { resolve() { throw new Error('boom-state') } },
      scopeOf: ctx => ctx,
      logger: { warn: m => warnings.push(m) },
    })
    const handlers = new Map()
    const detach = brokenBus.attach({
      on(ev, fn) {
        handlers.set(ev, fn)
        return () => {}
      },
    })
    assert.doesNotThrow(() => handlers.get('agent/inbox/inserted')({ agent, message: { role: 'user', content: 'hi' } }))
    assert.doesNotThrow(() => handlers.get('tools/result')({ name: 'read', arguments: {}, agent }, { content: [] }))
    const preDec = await handlers.get('tools/pre-execute')({ name: 'read', arguments: {}, agent }, async () => ({ kind: 'allow' }))
    assert.equal(preDec.kind, 'allow')
    const postDec = await handlers.get('tools/post-execute')({ name: 'read', arguments: {}, agent }, { content: [] }, async () => ({ kind: 'accept' }))
    assert.equal(postDec.kind, 'accept')
    assert.ok(warnings.length >= 4)
    detach()

    // 3. dispose() terminates long-running external hook subprocess immediately
    const hangScript = writeFixture(
      path.join(dataRoot, 'hang.mjs'),
      'const t = setInterval(() => {}, 1000); setTimeout(() => { clearInterval(t); process.exit(0); }, 8000);',
    )
    writeFixture(
      path.join(dataRoot, 'hooks.json'),
      JSON.stringify({
        'hang-hook': {
          PreToolUse: [{ matcher: 'read', hooks: [{ type: 'command', timeout: 30, command: `${JSON.stringify(process.execPath)} ${JSON.stringify(hangScript)}` }] }],
        },
      }),
    )
    runtime.hookBus.invalidateCaches()
    const startedAt = Date.now()
    const prePromise = runtime.hookBus.onPreToolExecute(
      { callId: 'c-hang', name: 'read', arguments: { path: path.join(repo, 'a.txt') }, agent },
      async () => ({ kind: 'allow' }),
    )
    await new Promise(r => setTimeout(r, 80))
    runtime.dispose()
    const preRes = await prePromise
    const elapsed = Date.now() - startedAt
    assert.equal(preRes.kind, 'allow')
    assert.ok(elapsed < 5000, `Expected dispose() to abort running hook quickly, took ${elapsed}ms`)
  } finally {
    removeTempDir(root)
  }
})

test('R3-#8 (P2): ConfigManager does not cache failed signature and SessionStore refuses to overwrite unreadable store', () => {
  const root = createTempDir('tf-r3-cfg-')
  try {
    const cfgPath = path.join(root, 'config.json')
    const mgr = new ConfigManager(root)
    mgr.ensureBootstrap()

    // Corrupt config -> lastSig must NOT be locked to the broken file signature
    const badText = '{bad'
    fs.writeFileSync(cfgPath, badText, 'utf8')
    const fixedTime = new Date(Date.now() + 5000)
    fs.utimesSync(cfgPath, fixedTime, fixedTime)
    mgr.getConfig()
    assert.equal(mgr.valid, false)

    // Replace with same byte length and identical mtime: must still reload because failed sig wasn't cached
    fs.writeFileSync(cfgPath, '  {}', 'utf8')
    fs.utimesSync(cfgPath, fixedTime, fixedTime)
    mgr.getConfig()
    assert.equal(mgr.valid, true)

    // SessionStore: corrupt sessions.json must NOT be overwritten with empty cache on setSessionPersona
    const storePath = path.join(root, 'sessions.json')
    const corruptRaw = '{"personas":{"keep-me":"pirate"}' // missing closing brace
    fs.writeFileSync(storePath, corruptRaw, 'utf8')
    const store = new SessionStore(root)
    const ok = store.setSessionPersona('new-sess', 'mentor')
    assert.equal(ok, false)
    assert.equal(fs.readFileSync(storePath, 'utf8'), corruptRaw, 'Corrupt sessions.json must not be clobbered')
  } finally {
    removeTempDir(root)
  }
})

test('R3-#9 (P2): transcript_read enforces cap on empty-text events, handles seqs:[], tool-call blocks, and exact session matching', () => {
  const root = createTempDir('tf-r3-transcript-')
  try {
    const dshHome = path.join(root, 'dsh')
    const projectDir = '--D-work-my-project--'
    const events = [
      { seq: 1, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool-call', name: 'pwsh', arguments: { command: 'ls' } }] } } },
      { seq: 2, type: 'custom/empty', data: { hugeBlob: 'Z'.repeat(20000) } },
    ]
    writeFixture(
      path.join(dshHome, 'sessions', projectDir, 'session-real-uuid-1234', 'session.jsonl'),
      events.map(e => JSON.stringify(e)).join('\n') + '\n',
    )

    // 1. Exact matching only: project dir substring or partial sessionId must NOT match
    assert.equal(locateSessionTranscript(dshHome, 'work-my-project'), null)
    assert.equal(locateSessionTranscript(dshHome, 'real-uuid'), null)
    assert.ok(locateSessionTranscript(dshHome, 'real-uuid-1234'))
    assert.ok(locateSessionTranscript(dshHome, 'session-real-uuid-1234'))

    // 2. tool-call block is formatted cleanly
    const scan = readTranscript({ dshHome, sessionId: 'real-uuid-1234', mode: 'scan' })
    assert.equal(scan.ok, true)
    assert.ok(scan.entries[0].preview.includes('[call pwsh]'))

    // 3. seqs: [] returns empty array rather than full transcript
    const emptySeqs = readTranscript({ dshHome, sessionId: 'real-uuid-1234', mode: 'full', seqs: [] })
    assert.equal(emptySeqs.ok, true)
    assert.equal(emptySeqs.events.length, 0)

    // 4. Empty-text event respects maxCharsPerEvent and does NOT attach unbounded raw
    const fullEmpty = readTranscript({
      dshHome,
      sessionId: 'real-uuid-1234',
      mode: 'full',
      seqs: [2],
      maxCharsPerEvent: 500,
    })
    assert.equal(fullEmpty.ok, true)
    assert.equal(fullEmpty.events[0].raw, undefined)
    assert.equal(fullEmpty.events[0].truncated, true)
    assert.ok(fullEmpty.events[0].text.length < 700)
  } finally {
    removeTempDir(root)
  }
})

test('R3-#10 (P2): safeSessionDir avoids slug collisions for illegal chars, >64-char ids, and Windows case differences', () => {
  const root = createTempDir('tf-r3-sessdir-')
  try {
    const dataRoot = path.join(root, 'data')
    const mgr = new SessionStateManager({ dataRoot, sessionStore: new SessionStore(dataRoot) })

    const sColon = mgr.bind({}, { session: { id: 'agent:review:1', header: { cwd: root } } })
    const sSlash = mgr.bind({}, { session: { id: 'agent/review/1', header: { cwd: root } } })
    assert.notEqual(sColon.brainDir, sSlash.brainDir)
    assert.notEqual(sColon.scratchDir, sSlash.scratchDir)

    const longPrefix = 'a'.repeat(70)
    const sLong1 = mgr.bind({}, { session: { id: `${longPrefix}-1`, header: { cwd: root } } })
    const sLong2 = mgr.bind({}, { session: { id: `${longPrefix}-2`, header: { cwd: root } } })
    assert.notEqual(sLong1.brainDir, sLong2.brainDir)

    if (IS_WIN) {
      const sUpper = mgr.bind({}, { session: { id: 'SessionAlpha', header: { cwd: root } } })
      const sLower = mgr.bind({}, { session: { id: 'sessionalpha', header: { cwd: root } } })
      assert.notEqual(sUpper.brainDir.toLowerCase(), sLower.brainDir.toLowerCase())
    }
  } finally {
    removeTempDir(root)
  }
})

test('R3-#11 (P2): rule discovery enforces bounded file read cap on huge rule and include files', () => {
  const root = createTempDir('tf-r3-rulesize-')
  try {
    const dataRoot = path.join(root, 'data')
    const repo = path.join(root, 'repo')
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true })

    // Oversized standalone rule (> RULE_READ_MAX_BYTES) must be safely skipped
    writeFixture(path.join(repo, '.agents', 'rules', 'huge.md'), 'A'.repeat(RULE_READ_MAX_BYTES + 4096))
    // Oversized include target must be safely skipped with marker
    writeFixture(path.join(repo, 'huge-inc.txt'), 'B'.repeat(RULE_READ_MAX_BYTES + 4096))
    writeFixture(path.join(repo, '.agents', 'rules', 'normal.md'), 'Normal rule @[big](../../huge-inc.txt)')

    const rules = discoverRules({ cwd: repo, dataRoot, repoId: 'repo-123456' })
    assert.ok(!rules.some(r => r.name === 'huge'))
    const normal = rules.find(r => r.name === 'normal')
    assert.ok(normal)
    assert.ok(normal.body.includes('Include skipped (max total bytes)'))
  } finally {
    removeTempDir(root)
  }
})

test('R3-#12 (P2): PromptAssembler blocks symlinked prompts/default.md and symlinked personas dir', () => {
  const root = createTempDir('tf-r3-prompt-')
  try {
    const dataRoot = path.join(root, 'data')
    const outsideSecret = writeFixture(path.join(root, 'outside-template.md'), 'EXFILTRATED_TEMPLATE_CONTENT')
    const outsidePersonasDir = path.join(root, 'outside-personas')
    writeFixture(path.join(outsidePersonasDir, 'leaked.md'), 'EXFILTRATED_PERSONA')

    const configManager = new ConfigManager(dataRoot)
    configManager.ensureBootstrap()
    const assembler = new PromptAssembler({ dataRoot, configManager })

    const userTemplate = path.join(dataRoot, 'prompts', 'default.md')
    if (tryLinkFile(outsideSecret, userTemplate)) {
      const tpl = assembler.resolveTemplate()
      assert.equal(tpl.overridden, false)
      assert.ok(!tpl.text.includes('EXFILTRATED_TEMPLATE_CONTENT'))
    }

    const userPersonasDir = path.join(dataRoot, 'personas')
    if (tryLinkDir(outsidePersonasDir, userPersonasDir)) {
      const list = assembler.listPersonas()
      assert.ok(!list.some(p => p.id === 'leaked'))
      assert.equal(isPathInside(userPersonasDir, dataRoot), false)
    }
  } finally {
    removeTempDir(root)
  }
})

test('R3-#14 (P2): toFileUrl properly percent-encodes spaces, #, %, and CJK characters', () => {
  const root = createTempDir('tf-r3-url-')
  try {
    const trickyPath = path.join(root, 'dir with space', '100% #笔记.md')
    const url = toFileUrl(trickyPath)
    assert.ok(url.startsWith('file://'))
    assert.ok(url.includes('%20'))
    assert.ok(url.includes('%23'))
    assert.ok(url.includes('%25'))
    assert.equal(path.resolve(fileURLToPath(url)), path.resolve(trickyPath))
  } finally {
    removeTempDir(root)
  }
})
