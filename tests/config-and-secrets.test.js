import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { ConfigManager, SessionStore } from '../lib/core/config.js'
import { getBilingualText } from '../lib/core/locale.js'
import { detectSecrets } from '../lib/core/secrets.js'
import { createTempDir, removeTempDir, writeFixture } from './helpers/tmp.js'

test('ConfigManager: bootstrap, stat hot-reload, and invalid JSON fallback with diagnostic', () => {
  const root = createTempDir('tf-cfg-')
  const warns = []
  const logger = { warn: msg => warns.push(msg) }
  try {
    const mgr = new ConfigManager(root, logger)
    const initial = mgr.ensureBootstrap()
    assert.equal(initial.responseLanguage, 'zh')
    assert.equal(initial.persona, 'fish')
    assert.equal(initial.rulesBudget, 20000)
    assert.equal(initial.toolOutputMaxChars, 1500)
    assert.equal(initial.readOutputMaxChars, 4000)
    assert.equal(initial.ptcOutputMaxChars, 2000)
    assert.equal(initial.exploreOutputMaxChars, 4000)
    assert.equal(initial.exploreEnabled, true)
    assert.equal(initial.explorePreset, 'token-fish-search')
    assert.equal(initial.exploreTimeoutMs, 180000)
    assert.equal(initial.autoLearn, true)
    assert.equal(initial.autoLearnMinToolCalls, 35)
    assert.equal(initial.autoLearnMaxPerSession, 1)
    assert.equal(initial.gitGate, true)
    assert.equal(fs.existsSync(path.join(root, 'config.json')), true)

    // Update valid config
    writeFixture(
      path.join(root, 'config.json'),
      JSON.stringify({
        responseLanguage: 'en',
        persona: 'none',
        rulesBudget: 12000,
        disableRules: ['demo-rule'],
        bundles: { 'my-bundle': false },
        gitGate: false,
      }, null, 2),
    )
    // Bump mtime explicitly to guarantee stat change even within same ms
    const future = new Date(Date.now() + 2000)
    fs.utimesSync(path.join(root, 'config.json'), future, future)

    const updated = mgr.getConfig()
    assert.equal(updated.responseLanguage, 'en')
    assert.equal(updated.persona, 'none')
    assert.equal(updated.rulesBudget, 12000)
    assert.deepEqual(updated.disableRules, ['demo-rule'])
    assert.equal(updated.bundles['my-bundle'], false)
    assert.equal(updated.gitGate, false)
    assert.equal(mgr.getDiagnostics().valid, true)

    // Write broken JSON -> must fall back to previous valid config and emit diagnostic
    writeFixture(path.join(root, 'config.json'), '{ invalid json')
    const future2 = new Date(Date.now() + 4000)
    fs.utimesSync(path.join(root, 'config.json'), future2, future2)

    const fallback = mgr.getConfig()
    assert.equal(fallback.responseLanguage, 'en')
    assert.equal(fallback.persona, 'none')
    assert.equal(mgr.getDiagnostics().valid, false)
    assert.ok(mgr.getDiagnostics().lastError.includes('Failed to parse'))
    assert.equal(warns.length, 1)
  } finally {
    removeTempDir(root)
  }
})

test('SessionStore: persists and reloads per-session persona overrides', () => {
  const root = createTempDir('tf-sess-')
  try {
    const store = new SessionStore(root)
    assert.equal(store.getSessionPersona('s1'), undefined)

    store.setSessionPersona('s1', 'pirate')
    assert.equal(store.getSessionPersona('s1'), 'pirate')

    const reloaded = new SessionStore(root)
    assert.equal(reloaded.getSessionPersona('s1'), 'pirate')
  } finally {
    removeTempDir(root)
  }
})

test('secrets: detects private keys, vendor tokens, and custom regexes without false positives', () => {
  assert.equal(detectSecrets('Normal markdown with code `const x = 1`').hasSecret, false)
  assert.equal(detectSecrets('-----BEGIN OPENSSH PRIVATE KEY-----\nabc').hasSecret, true)
  assert.deepEqual(detectSecrets('token=ghp_1234567890abcdefghij1234').matches, ['github-token'])
  assert.equal(detectSecrets('key=sk-1234567890abcdefghijklmnop').hasSecret, true)
  assert.equal(detectSecrets('corp=CORP_SECRET_998877', ['CORP_SECRET_[0-9]+']).hasSecret, true)

  const bi = getBilingualText('gitGate.resetHard', { command: 'git reset --hard' })
  assert.ok(bi.en.includes('git reset --hard'))
  assert.ok(bi.zh.includes('git reset --hard'))
})
