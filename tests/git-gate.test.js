import assert from 'node:assert/strict'
import test from 'node:test'
import { evaluateGitGate } from '../lib/hooks/git-gate.js'

test('git-gate: denies broad git add variants and allows explicit file paths', () => {
  for (const cmd of [
    'git add -A',
    'git add --all',
    'git add .',
    'git add ./',
    'git add *',
    'git add :/',
    'git -C /tmp/repo add -A',
    'echo ok && git add .',
  ]) {
    const res = evaluateGitGate({ toolName: 'bash', args: { command: cmd } })
    assert.equal(res.kind, 'deny', `Expected deny for: ${cmd}`)
    assert.ok(res.displayReason.en)
    assert.ok(res.displayReason.zh)
  }

  for (const cmd of [
    'git add src/index.js README.md',
    'git add --patch src/app.js',
    'git add -u',
  ]) {
    const res = evaluateGitGate({ toolName: 'bash', args: { command: cmd } })
    assert.equal(res.kind, 'allow', `Expected allow for: ${cmd}`)
  }
})

test('git-gate: requires force_ask for destructive / irreversible commands with bilingual displayReason', () => {
  const destructive = [
    'git push --force origin main',
    'git push -f origin feature',
    'git push --force-with-lease',
    'git push origin --delete old-branch',
    'git push --mirror upstream',
    'git push origin :old-branch',
    'git push origin +main:main',
    'git reset --hard HEAD~1',
    'git clean -fd',
    'git clean -f',
    'git branch -D feature/test',
    'git branch -d -f feature/test',
    'git stash drop',
    'git stash clear',
    'git checkout -f main',
    'git checkout -- src/app.js',
    'git filter-branch --tree-filter "rm -f secret" HEAD',
    'git -C repo reset --hard',
    'npm test; git push --force',
  ]

  for (const cmd of destructive) {
    const res = evaluateGitGate({ toolName: 'pwsh', args: { CommandLine: cmd } })
    assert.equal(res.kind, 'ask', `Expected ask for: ${cmd}`)
    assert.equal(res.forceAsk, true, `Expected forceAsk for: ${cmd}`)
    assert.ok(res.displayReason.en.length > 0)
    assert.ok(res.displayReason.zh.length > 0)
  }
})

test('git-gate: statelessly allows regular commit/push/merge/rebase/dry-run/read-only and ignores non-shell tools', () => {
  const allowed = [
    'git status',
    'git diff --stat',
    'git log -n 5',
    'git commit -m "feat: add parser"',
    'git push origin main',
    'git merge feature-branch',
    'git rebase main',
    'git revert HEAD',
    'git cherry-pick abc123',
    'git clean -nd',
    'git clean --dry-run -f',
    'git reset --soft HEAD~1',
    'git restore --staged file.js',
    'git checkout -b new-branch',
    'git stash list',
    'git stash pop',
    'git branch -d merged-branch',
    'echo "git reset --hard"', // quoted string, not a git invocation
  ]

  for (const cmd of allowed) {
    const res = evaluateGitGate({ toolName: 'bash', args: { command: cmd } })
    assert.equal(res.kind, 'allow', `Expected allow for: ${cmd}`)
  }

  // Disabled gate allows everything
  assert.equal(
    evaluateGitGate({ toolName: 'bash', args: { command: 'git reset --hard' }, enabled: false }).kind,
    'allow',
  )

  // Non-shell tool is ignored
  assert.equal(
    evaluateGitGate({ toolName: 'read', args: { command: 'git reset --hard' } }).kind,
    'allow',
  )

  // Compound command takes strictest decision (deny beats force_ask)
  const mixed = evaluateGitGate({
    toolName: 'bash',
    args: { command: 'git reset --hard && git add -A' },
  })
  assert.equal(mixed.kind, 'deny')
})
