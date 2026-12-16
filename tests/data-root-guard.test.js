import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import {
  checkDataRootPreToolUse,
  handleDataRootPostToolUse,
} from '../lib/hooks/data-root-guard.js'
import { createTempDir, removeTempDir, writeFixture } from './helpers/tmp.js'

test('data-root-guard PreToolUse: subagent write isolation and secret redline', () => {
  const root = createTempDir('tf-guard-pre-')
  try {
    const dataRoot = path.join(root, 'data')
    const brainDir = path.join(dataRoot, 'brain', 'root-1')
    const scratchDir = path.join(brainDir, 'scratch')
    fs.mkdirSync(scratchDir, { recursive: true })

    const subState = {
      cwd: root,
      isSubagent: true,
      brainDir: path.join(dataRoot, 'brain', 'sub-1'),
      scratchDir,
    }

    // Subagent writing to shared scratchDir -> allowed
    const okScratch = checkDataRootPreToolUse({
      toolName: 'write',
      args: { path: path.join(scratchDir, 'notes.txt'), content: 'temp output' },
      sessionState: subState,
      dataRoot,
    })
    assert.equal(okScratch.kind, 'allow')

    // Subagent writing to rules/ under dataRoot -> denied
    const blockedRules = checkDataRootPreToolUse({
      toolName: 'write',
      args: { path: path.join(dataRoot, 'rules', 'user', 'evil.md'), content: 'hello' },
      sessionState: subState,
      dataRoot,
    })
    assert.equal(blockedRules.kind, 'deny')

    // Subagent writing to root brainDir outside scratch -> denied
    const blockedBrain = checkDataRootPreToolUse({
      toolName: 'write',
      args: { path: path.join(brainDir, 'plan.md'), content: '# Plan' },
      sessionState: subState,
      dataRoot,
    })
    assert.equal(blockedBrain.kind, 'deny')

    // Root session writing secret into rules/ -> denied
    const rootState = { cwd: root, isSubagent: false, brainDir, scratchDir }
    const blockedSecret = checkDataRootPreToolUse({
      toolName: 'edit',
      args: {
        path: path.join(dataRoot, 'rules', 'user', 'creds.md'),
        replacement: '-----BEGIN RSA PRIVATE KEY-----\nMIIE...',
      },
      sessionState: rootState,
      dataRoot,
    })
    assert.equal(blockedSecret.kind, 'deny')
    assert.ok(blockedSecret.reason.includes('pem-private-key'))

    // Secret in brain/scratch is not blocked by non-brain redline (brain is excluded from Git)
    const brainWrite = checkDataRootPreToolUse({
      toolName: 'write',
      args: {
        path: path.join(scratchDir, 'debug.log'),
        content: 'sample ghp_1234567890abcdefghij1234',
      },
      sessionState: rootState,
      dataRoot,
    })
    assert.equal(brainWrite.kind, 'allow')
  } finally {
    removeTempDir(root)
  }
})

test('data-root-guard PostToolUse: Artifact requestFeedback gate, snapshot trigger, and skills invalidation', () => {
  const root = createTempDir('tf-guard-post-')
  try {
    const dataRoot = path.join(root, 'data')
    const brainDir = path.join(dataRoot, 'brain', 'root-1')
    const scratchDir = path.join(brainDir, 'scratch')
    const sessionState = { cwd: root, isSubagent: false, brainDir, scratchDir }

    // 1. Artifact with requestFeedback: true -> returns review gate notice
    const planPath = writeFixture(
      path.join(brainDir, 'plan.md'),
      '---\nsummary: Arch plan\nuserFacing: true\nrequestFeedback: true\n---\n# Plan\n',
    )
    let snaps = 0
    let skillReloads = 0
    const resArtifact = handleDataRootPostToolUse({
      toolName: 'write',
      args: { path: planPath },
      result: { isError: false, content: [{ type: 'text', text: 'wrote plan.md' }] },
      sessionState,
      dataRoot,
      lang: 'en',
      onSnapshot: () => { snaps++ },
      onSkillsInvalidate: () => { skillReloads++ },
    })
    assert.ok(resArtifact.appendNotice.includes('requestFeedback: true'))
    assert.equal(snaps, 0)
    assert.equal(skillReloads, 0)

    // 2. Write into skills/ -> triggers both snapshot AND skills invalidate
    const skillPath = writeFixture(
      path.join(dataRoot, 'skills', 'user', 'my-skill', 'SKILL.md'),
      '---\nname: my-skill\ndescription: demo\n---\nBody',
    )
    const resSkill = handleDataRootPostToolUse({
      toolName: 'write',
      args: { path: skillPath },
      result: { isError: false },
      sessionState,
      dataRoot,
      onSnapshot: () => { snaps++ },
      onSkillsInvalidate: () => { skillReloads++ },
    })
    assert.equal(resSkill.appendNotice, null)
    assert.equal(snaps, 1)
    assert.equal(skillReloads, 1)
  } finally {
    removeTempDir(root)
  }
})
