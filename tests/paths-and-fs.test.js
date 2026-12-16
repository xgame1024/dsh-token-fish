import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import {
  atomicWriteFileSync,
  fnv1a32,
  parseFrontmatter,
  serializeFrontmatter,
  truncateUtf8ByLines,
} from '../lib/core/fs-utils.js'
import {
  canonicalizePath,
  deriveRepoId,
  findGitRoot,
  findWorkspaceDotDirs,
  isPathInside,
  sanitizeSlug,
  toFileUrl,
} from '../lib/core/paths.js'
import { createTempDir, removeTempDir, writeFixture } from './helpers/tmp.js'

test('paths: findGitRoot & deriveRepoId work for .git dir, .git file (worktree), and non-git cwd', () => {
  const root = createTempDir('tf-paths-')
  try {
    // 1. Standard .git directory
    const repoA = path.join(root, 'My Repo')
    const subA = path.join(repoA, 'packages', 'app')
    fs.mkdirSync(path.join(repoA, '.git'), { recursive: true })
    fs.mkdirSync(subA, { recursive: true })

    assert.equal(findGitRoot(subA), canonicalizePath(repoA))
    const idFromSub = deriveRepoId(subA)
    const idFromRoot = deriveRepoId(repoA)
    assert.equal(idFromSub, idFromRoot)
    assert.match(idFromRoot, /^My-Repo-[0-9a-f]{6}$/)

    // 2. Worktree .git file
    const repoB = path.join(root, 'wt-project')
    const subB = path.join(repoB, 'src')
    writeFixture(path.join(repoB, '.git'), 'gitdir: ../main/.git/worktrees/wt\n')
    fs.mkdirSync(subB, { recursive: true })
    assert.equal(findGitRoot(subB), canonicalizePath(repoB))
    assert.match(deriveRepoId(subB), /^wt-project-[0-9a-f]{6}$/)

    // 3. No .git -> falls back to cwd
    const plain = path.join(root, 'plain-dir')
    fs.mkdirSync(plain, { recursive: true })
    assert.equal(findGitRoot(plain), null)
    assert.match(deriveRepoId(plain), /^plain-dir-[0-9a-f]{6}$/)
  } finally {
    removeTempDir(root)
  }
})

test('paths: isPathInside handles nested paths, non-existent targets, and Windows case-insensitivity', () => {
  const root = createTempDir('tf-inside-')
  try {
    const base = path.join(root, 'DataRoot')
    fs.mkdirSync(base, { recursive: true })
    const inside = path.join(base, 'brain', 'sess-1', 'scratch', 'out.txt')
    const outside = path.join(root, 'DataRoot-other', 'file.txt')
    const traversal = path.join(base, '..', 'outside.txt')

    assert.equal(isPathInside(inside, base), true)
    assert.equal(isPathInside(base, base), true)
    assert.equal(isPathInside(outside, base), false)
    assert.equal(isPathInside(traversal, base), false)

    if (process.platform === 'win32') {
      assert.equal(isPathInside(inside.toLowerCase(), base.toUpperCase()), true)
    }
  } finally {
    removeTempDir(root)
  }
})

test('paths: findWorkspaceDotDirs walks cwd -> gitRoot with .agents before .agent', () => {
  const root = createTempDir('tf-dotdirs-')
  try {
    const repo = path.join(root, 'repo')
    const nested = path.join(repo, 'apps', 'web')
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true })
    fs.mkdirSync(path.join(repo, '.agents'), { recursive: true })
    fs.mkdirSync(path.join(repo, '.agent'), { recursive: true })
    fs.mkdirSync(path.join(nested, '.agents'), { recursive: true })

    const { dotDirs } = findWorkspaceDotDirs(nested)
    assert.equal(dotDirs.length, 3)
    assert.equal(dotDirs[0].dir, canonicalizePath(nested))
    assert.equal(dotDirs[0].kind, '.agents')
    assert.equal(dotDirs[1].dir, canonicalizePath(repo))
    assert.equal(dotDirs[1].kind, '.agents')
    assert.equal(dotDirs[2].dir, canonicalizePath(repo))
    assert.equal(dotDirs[2].kind, '.agent')
  } finally {
    removeTempDir(root)
  }
})

test('paths: sanitizeSlug guards Windows reserved filenames and preserves CJK', () => {
  assert.equal(sanitizeSlug('CON'), 'con-note')
  assert.equal(sanitizeSlug('aux'), 'aux-note')
  assert.equal(sanitizeSlug('My Cool Title!'), 'my-cool-title')
  assert.equal(sanitizeSlug('架构设计 决策'), '架构设计-决策')
  assert.match(toFileUrl(path.join(process.cwd(), 'README.md')), /^file:\/\/\//)
})

test('fs-utils: atomicWriteFileSync, frontmatter roundtrip (folded/block arrays), truncateUtf8ByLines, fnv1a32', () => {
  const root = createTempDir('tf-fs-')
  try {
    const target = path.join(root, 'sub', 'test.md')
    atomicWriteFileSync(target, 'hello world')
    assert.equal(fs.readFileSync(target, 'utf8'), 'hello world')

    const md = [
      '---',
      'name: my-skill',
      'description: >-',
      '  First line of description',
      '  and second line.',
      'requestFeedback: true',
      'tags:',
      '  - alpha',
      '  - beta',
      'globs: ["*.ts", "*.js"]',
      '---',
      '',
      '# Body',
      'Content here.',
    ].join('\n')

    const parsed = parseFrontmatter(md)
    assert.equal(parsed.hasFrontmatter, true)
    assert.equal(parsed.data.name, 'my-skill')
    assert.equal(parsed.data.description, 'First line of description and second line.')
    assert.equal(parsed.data.requestFeedback, true)
    assert.deepEqual(parsed.data.tags, ['alpha', 'beta'])
    assert.deepEqual(parsed.data.globs, ['*.ts', '*.js'])
    assert.match(parsed.body, /^# Body/m)

    const serialized = serializeFrontmatter({ title: 'Hello: World', tags: ['a', 'b'], flag: true }, '# Hi')
    const reparsed = parseFrontmatter(serialized)
    assert.equal(reparsed.data.title, 'Hello: World')
    assert.deepEqual(reparsed.data.tags, ['a', 'b'])
    assert.equal(reparsed.data.flag, true)

    const longText = Array.from({ length: 100 }, (_, i) => `line-${i}-中文内容测试`).join('\n')
    const trunc = truncateUtf8ByLines(longText, 200)
    assert.equal(trunc.truncated, true)
    assert.ok(trunc.bytes <= 200)
    assert.ok(trunc.text.includes('[Truncated'))

    assert.equal(fnv1a32('abc'), fnv1a32('abc'))
    assert.notEqual(fnv1a32('abc'), fnv1a32('abd'))
  } finally {
    removeTempDir(root)
  }
})
