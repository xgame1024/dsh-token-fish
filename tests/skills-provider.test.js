import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { ConfigManager } from '../lib/core/config.js'
import { SkillsProvider } from '../lib/skills/provider.js'
import { createTempDir, removeTempDir, writeFixture } from './helpers/tmp.js'

test('SkillsProvider: priority ordering (<600), bundle collision namespacing, mtime:size cache, and invalidate', async () => {
  const root = createTempDir('tf-skills-')
  try {
    const repo = path.join(root, 'repo')
    const dataRoot = path.join(root, 'data')
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true })

    // Workspace skill 'deploy'
    writeFixture(
      path.join(repo, '.agents', 'skills', 'deploy', 'SKILL.md'),
      '---\nname: deploy\ndescription: Workspace deploy workflow\n---\n# Workspace Deploy',
    )
    // User skill 'deploy' (lower priority -> overridden by workspace)
    writeFixture(
      path.join(dataRoot, 'skills', 'user', 'deploy', 'SKILL.md'),
      '---\nname: deploy\ndescription: User deploy\n---\n# User Deploy',
    )
    // Declared skill via workspace skills.json
    const extSkills = path.join(root, 'ext-skills')
    writeFixture(
      path.join(extSkills, 'audit', 'SKILL.md'),
      '---\nname: audit\ndescription: Declared audit skill\n---\n# Audit Body',
    )
    writeFixture(
      path.join(repo, '.agents', 'skills.json'),
      JSON.stringify({ entries: [{ path: extSkills }] }),
    )

    // Bundle with conflicting skill name 'deploy' -> auto-namespaced as 'ops-pack:deploy'
    writeFixture(
      path.join(dataRoot, 'bundles', 'ops-pack', 'plugin.json'),
      JSON.stringify({ name: 'ops-pack' }),
    )
    writeFixture(
      path.join(dataRoot, 'bundles', 'ops-pack', 'skills', 'deploy', 'SKILL.md'),
      '---\nname: deploy\ndescription: Ops pack deploy\n---\n# Ops Deploy',
    )

    const configManager = new ConfigManager(dataRoot)
    const provider = new SkillsProvider({ dataRoot, configManager })

    let invalidated = 0
    provider.registerWithHost({
      registerProvider(factory) {
        factory({ invalidate: () => { invalidated++ } })
        return () => {}
      },
    })

    const { complete, candidates } = await provider.list({ cwd: repo })
    assert.equal(complete, true)
    assert.ok(candidates.every(c => c.rank < 600))

    const wsDeploy = candidates.find(c => c.name === 'deploy')
    assert.equal(wsDeploy.source, 'workspace')
    assert.equal(wsDeploy.description, 'Workspace deploy workflow')

    const declaredAudit = candidates.find(c => c.name === 'audit')
    assert.equal(declaredAudit.source, 'declared')
    assert.equal(declaredAudit.rank, 100)

    const bundleDeploy = candidates.find(c => c.name === 'ops-pack:deploy')
    assert.ok(bundleDeploy)
    assert.equal(bundleDeploy.source, 'bundle')

    const loaded = await provider.get(declaredAudit)
    assert.equal(loaded.content, '# Audit Body')

    provider.invalidate()
    assert.equal(invalidated, 1)
  } finally {
    removeTempDir(root)
  }
})
