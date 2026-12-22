import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { ConfigManager } from '../lib/core/config.js'
import { GitSnapshotManager } from '../lib/snapshot/git-snapshot.js'
import { createTempDir, removeTempDir, writeFixture } from './helpers/tmp.js'

function gitLog(cwd) {
  return execFileSync('git', ['log', '--format=%s'], { cwd, encoding: 'utf8', windowsHide: true })
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
}

function gitTags(cwd) {
  return execFileSync('git', ['tag', '-l'], { cwd, encoding: 'utf8', windowsHide: true })
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
}

test('GitSnapshotManager: initializes main repo, maintains .gitignore, groups semantic commits, blocks secrets/oversized, creates daily tag', async () => {
  const root = createTempDir('tf-snap-')
  try {
    const dataRoot = path.join(root, 'data')
    const configManager = new ConfigManager(dataRoot)
    configManager.ensureBootstrap()

    const warns = []
    const snap = new GitSnapshotManager({
      dataRoot,
      configManager,
      logger: { warn: m => warns.push(m) },
      debounceMs: 50,
      maxFileBytes: 1024, // small cap for test
    })

    await snap.ensureInitialized()
    const gitignore = fs.readFileSync(path.join(dataRoot, '.gitignore'), 'utf8')
    assert.ok(gitignore.includes('brain/'))
    assert.ok(gitignore.includes('sessions.json'))

    // Files that should be ignored (brain/ and sessions.json)
    writeFixture(path.join(dataRoot, 'brain', 's1', 'plan.md'), '# Ignored plan')
    writeFixture(path.join(dataRoot, 'sessions.json'), '{"personas":{}}')

    // Valid files across two top-level scopes (rules & memory with CJK filename)
    writeFixture(path.join(dataRoot, 'rules', 'user', 'style.md'), '# Style Guide\nKeep it clean.')
    writeFixture(
      path.join(dataRoot, 'memory', 'global', '架构笔记.md'),
      '---\ntitle: 架构设计规范\n---\n# 架构设计规范\n内容',
    )

    // Blocked files: secret & oversized
    writeFixture(path.join(dataRoot, 'rules', 'user', 'leak.md'), 'key=ghp_1234567890abcdefghij1234')
    writeFixture(path.join(dataRoot, 'rules', 'user', 'big.bin'), 'X'.repeat(2048))

    const res = await snap.flush()
    assert.ok(res.committed >= 2)
    assert.equal(res.blockedFiles.length, 2)
    assert.ok(res.blockedFiles.some(b => b.reason === 'secret'))
    assert.ok(res.blockedFiles.some(b => b.reason === 'size-limit'))

    const messages = gitLog(dataRoot)
    assert.ok(messages.some(m => m.startsWith('chore(rules):') && m.includes('Style Guide')))
    assert.ok(messages.some(m => m.startsWith('chore(memory):') && m.includes('架构设计规范')))

    // Verify daily snapshot/YYYY-MM-DD tag exists
    const tags = gitTags(dataRoot)
    assert.ok(tags.some(t => /^snapshot\/\d{4}-\d{2}-\d{2}$/.test(t)))

    // Verify brain/ and sessions.json were never committed
    const tracked = execFileSync('git', ['ls-files'], { cwd: dataRoot, encoding: 'utf8', windowsHide: true })
    assert.ok(!tracked.includes('brain/'))
    assert.ok(!tracked.includes('sessions.json'))
    assert.ok(!tracked.includes('leak.md'))
    assert.ok(!tracked.includes('big.bin'))
  } finally {
    removeTempDir(root)
  }
})

test('GitSnapshotManager: enters 60s backoff after 3 consecutive failures', async () => {
  const root = createTempDir('tf-snap-backoff-')
  try {
    const dataRoot = path.join(root, 'data')
    fs.mkdirSync(dataRoot, { recursive: true })
    // Corrupt .git file to force git command failure
    writeFixture(path.join(dataRoot, '.git'), 'gitdir: /nonexistent/invalid/gitdir\n')

    const snap = new GitSnapshotManager({
      dataRoot,
      configManager: { getConfig: () => ({}) },
      debounceMs: 10,
    })

    for (let i = 0; i < 3; i++) {
      const r = await snap.flush()
      assert.ok(r.error)
    }
    assert.equal(snap.consecutiveFailures, 3)
    const fourth = await snap.flush()
    assert.equal(fourth.skipped, 'backoff')
  } finally {
    removeTempDir(root)
  }
})
