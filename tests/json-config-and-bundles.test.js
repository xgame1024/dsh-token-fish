import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { discoverBundles } from '../lib/bundles/discovery.js'
import { resolveDeclarativeConfig } from '../lib/core/json-config.js'
import { createTempDir, removeTempDir, writeFixture } from './helpers/tmp.js'

test('json-config: resolves entries, inherits, include_only, exclude, and guards cycles', () => {
  const root = createTempDir('tf-jcfg-')
  try {
    const sharedSkills = path.join(root, 'shared-skills')
    fs.mkdirSync(path.join(sharedSkills, 'alpha'), { recursive: true })
    fs.mkdirSync(path.join(sharedSkills, 'beta'), { recursive: true })
    fs.mkdirSync(path.join(sharedSkills, 'deprecated'), { recursive: true })

    const localSkills = path.join(root, 'team', 'skills')
    fs.mkdirSync(path.join(localSkills, 'gamma'), { recursive: true })
    fs.mkdirSync(path.join(localSkills, 'exp-only'), { recursive: true })
    fs.mkdirSync(path.join(localSkills, 'nested', 'sub-skill'), { recursive: true })

    const sharedJson = writeFixture(
      path.join(root, 'shared.json'),
      JSON.stringify({
        inherits: [{ path: './main.json' }], // intentional cycle back to main.json
        entries: [{ path: './shared-skills' }],
      }),
    )

    const mainJson = writeFixture(
      path.join(root, 'main.json'),
      JSON.stringify({
        inherits: [
          {
            path: sharedJson,
            include_only: ['alpha', 'deprecated'],
            exclude: ['deprecated'],
          },
        ],
        entries: [
          {
            path: './team/skills',
            exclude: ['exp-only', '/skills/nested'],
          },
          {
            path: './team/skills',
            include_only: ['nested/sub-skill', '../escaped', '/abs-ignored'],
          },
        ],
      }),
    )

    const warns = []
    const items = resolveDeclarativeConfig(mainJson, {
      baseDir: root,
      repoRoot: root,
      logger: { warn: m => warns.push(m) },
    })

    const names = items.map(i => i.name)
    assert.deepEqual(names, ['alpha', 'gamma', 'sub-skill'])
    assert.equal(items[0].isInherited, true)
    assert.equal(items[1].isInherited, false)
    assert.ok(warns.some(w => w.includes('cycle')))
  } finally {
    removeTempDir(root)
  }
})

test('bundles: discovers workspace, declared, global bundles with deduplication and enablement precedence', () => {
  const root = createTempDir('tf-bundles-')
  try {
    const repo = path.join(root, 'repo')
    const dataRoot = path.join(root, 'data-root')
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true })

    // Workspace bundle 'shared-kit' (should win over global 'shared-kit')
    writeFixture(
      path.join(repo, '.agents', 'plugins', 'shared-kit', 'plugin.json'),
      JSON.stringify({ name: 'shared-kit', description: 'workspace version' }),
    )
    // Global bundle 'shared-kit' (duplicate name -> ignored)
    writeFixture(
      path.join(dataRoot, 'bundles', 'shared-kit', 'plugin.json'),
      JSON.stringify({ name: 'shared-kit', description: 'global version' }),
    )
    // Global bundle shipped disabled by default, enabled via config.json
    writeFixture(
      path.join(dataRoot, 'bundles', 'opt-in-pack', 'plugin.json'),
      JSON.stringify({ name: 'opt-in-pack', disabled: true }),
    )
    // Global bundle enabled by default, disabled via config.json
    writeFixture(
      path.join(dataRoot, 'bundles', 'opt-out-pack', 'plugin.json'),
      JSON.stringify({ name: 'opt-out-pack' }),
    )
    // Declared bundle via workspace plugins.json
    const extraDir = path.join(root, 'external-bundles', 'declared-pack')
    writeFixture(
      path.join(extraDir, 'plugin.json'),
      JSON.stringify({ name: 'declared-pack' }),
    )
    writeFixture(
      path.join(repo, '.agents', 'plugins.json'),
      JSON.stringify({ entries: [{ path: path.join(root, 'external-bundles') }] }),
    )

    const { all, enabled } = discoverBundles({
      cwd: repo,
      dataRoot,
      config: {
        bundles: {
          'opt-in-pack': true,
          'opt-out-pack': false,
        },
      },
    })

    const byName = new Map(all.map(b => [b.name, b]))
    assert.equal(all.length, 4)
    assert.equal(byName.get('shared-kit').source, 'workspace')
    assert.equal(byName.get('shared-kit').enabled, true)
    assert.equal(byName.get('declared-pack').source, 'workspace-declared')
    assert.equal(byName.get('declared-pack').enabled, true)
    assert.equal(byName.get('opt-in-pack').enabled, true)
    assert.equal(byName.get('opt-out-pack').enabled, false)

    assert.deepEqual(
      enabled.map(b => b.name).sort(),
      ['declared-pack', 'opt-in-pack', 'shared-kit'],
    )
  } finally {
    removeTempDir(root)
  }
})
