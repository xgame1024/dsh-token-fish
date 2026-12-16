import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { getMemory, searchMemories, tokenize } from '../lib/memory/search.js'
import { saveMemory } from '../lib/memory/store.js'
import { createTempDir, removeTempDir } from './helpers/tmp.js'

test('memory: CJK Bigram tokenization, weighted section search, section get, similarity hints, and secret blocking', () => {
  const root = createTempDir('tf-mem-')
  try {
    const dataRoot = path.join(root, 'data')
    const repoId = 'demo-123456'

    // Tokenize check: CJK bigrams + ASCII + stopword filtering
    const toks = tokenize('数据库性能优化 and connection pool 的')
    assert.ok(toks.includes('数据'))
    assert.ok(toks.includes('据库'))
    assert.ok(toks.includes('性能'))
    assert.ok(toks.includes('connection'))
    assert.ok(!toks.includes('and'))
    assert.ok(!toks.includes('的'))

    // Save project memory
    const saved1 = saveMemory({
      dataRoot,
      repoId,
      title: '数据库连接池调优笔记',
      kind: 'reference',
      scope: 'project',
      source: 'verified',
      tags: ['postgres', '性能'],
      content: '## 连接池配置\n最大连接数设为 20，空闲超时 30s。\n\n## 慢查询排查\n开启 auto_explain 记录超过 200ms 的 SQL。',
    })
    assert.equal(saved1.ok, true)
    assert.equal(saved1.scope, 'project')
    assert.equal(saved1.similar.length, 0)

    // Save similar memory -> should surface similarity hint
    const saved2 = saveMemory({
      dataRoot,
      repoId,
      title: '数据库连接池超时案例',
      kind: 'fact',
      scope: 'global',
      source: 'user-stated',
      tags: ['postgres'],
      content: '高并发场景下连接池耗尽导致请求超时。',
    })
    assert.equal(saved2.ok, true)
    assert.ok(saved2.similar.some(s => s.id === saved1.id))

    // Secret redline must block saving
    const blocked = saveMemory({
      dataRoot,
      repoId,
      title: 'Prod Creds',
      kind: 'fact',
      scope: 'user',
      content: 'token = ghp_1234567890abcdefghij1234',
    })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.blockedBySecret, true)

    // Search by CJK section content
    const hits = searchMemories({
      dataRoot,
      repoId,
      query: '慢查询排查',
      scope: 'all',
    })
    assert.ok(hits.length >= 1)
    assert.equal(hits[0].section, '慢查询排查')
    assert.ok(hits[0].excerpt.includes('auto_explain'))

    // memory_get single section vs full doc
    const secRes = getMemory({
      dataRoot,
      repoId,
      id: saved1.id,
      scope: 'project',
      section: '连接池配置',
    })
    assert.equal(secRes.ok, true)
    assert.ok(secRes.content.includes('最大连接数设为 20'))
    assert.ok(!secRes.content.includes('auto_explain'))

    const fullRes = getMemory({ dataRoot, repoId, filePath: saved1.path })
    assert.equal(fullRes.ok, true)
    assert.ok(fullRes.content.includes('auto_explain'))
  } finally {
    removeTempDir(root)
  }
})
