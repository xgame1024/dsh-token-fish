/**
 * Watching for the data directory and committing what changes.
 *
 * The watcher lives on the mounting fiber, so unloading the preset closes it. A
 * file event commits at once: the trigger is the write itself, and a change that
 * arrives mid-commit queues one more run instead of waiting on a clock.
 *
 * The commit message belongs to the writers rather than to the watcher: the
 * module that wrote the file recorded a line in `Notes` first, and the
 * repository reads those lines.
 *
 * @module dsh-token-fish/user
 */

import { watch } from 'node:fs'
import { sep } from 'node:path'

import { Repository } from './repository.js'

/**
 * Test whether a path under the data root is one the repository ignores.
 * @param {string} relative - the path the watcher reported.
 * @returns {boolean} whether the change concerns the repository.
 */
function ignored(relative) {
  const normalized = relative.split(sep).join('/')
  if (normalized === '.git' || normalized.startsWith('.git/')) return true
  return normalized.endsWith('.log')
}

/**
 * Install change-driven commits for the mounting preset.
 * @param {import('@deepseek-ai/cordis').Context} ctx - the row's context.
 * @param {{logger?: object, notes?: {take: () => {text: string, paths: string[]}[]}, root: string, autocommit: {maxFileKB: number, maxFiles: number}}} options - the resolved plugin options and the notes the writers recorded.
 * @returns {Repository} the repository the watcher requests snapshots from.
 */
export function installAutoCommit(ctx, options) {
  const repository = new Repository({
    root: options.root,
    logger: options.logger,
    notes: options.notes,
    maxFileKB: options.autocommit.maxFileKB,
    maxFiles: options.autocommit.maxFiles,
  })
  ctx.effect(() => {
    let watcher
    let disposed = false

    void repository.prepare().then(ready => {
      if (ready === false || disposed === true) return
      repository.request('startup')
      watcher = watch(options.root, { recursive: true }, (event, filename) => {
        if (filename === null) {
          repository.request('change')
          return
        }
        if (ignored(String(filename)) === false) repository.request('change')
      })
      watcher.on('error', error => { repository.report(error) })
    })

    return () => {
      disposed = true
      if (watcher !== undefined) watcher.close()
    }
  }, 'token-fish.autocommit()')
  return repository
}
