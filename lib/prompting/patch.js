/**
 * `patch.yml`: the deployment's prompt settings, read from the data root.
 *
 * The file lives beside the templates it configures, in the directory the user
 * already owns and the snapshot already covers. Nothing here is a mount setting:
 * it says which prompt a model gets, what the prompt's budget is, and which rules
 * travel as bodies — decisions that belong to the deployment rather than to the
 * profile that mounted the plugin.
 *
 * Reading is total and cheap. A missing file is an empty configuration, not an
 * error; a file that cannot be read or understood keeps the last configuration
 * that could, and reports the lines in the way. That split is deliberate: the
 * plugin mounts, serves prompts, and tells the user which line it ignored —
 * because the alternative is a session that cannot start until a typo is found.
 *
 * @module dsh-token-fish/prompting/patch
 */

import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { parse } from '../share/frontmatter.js'
import { DEFAULT_CONFIG, readConfig } from './schema.js'

/** The file this module reads, relative to the plugin data root. */
export const PATCH_FILE = 'patch.yml'

/**
 * Read one configuration file into its fields, with or without the `---` frame.
 *
 * A patch document is one frontmatter block and nothing else. Accepting it both
 * with and without the delimiters costs three lines here and saves every reader
 * from learning a format rule that has no meaning for them.
 * @param {string} text - the file text.
 * @returns {Map<string, string | string[]>} the fields.
 */
function fieldsOf(text) {
  const flat = String(text).replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n')
  const lines = flat.split('\n')
  const inner = lines[0] !== undefined && lines[0].trim() === '---' ? lines.slice(1) : lines
  const closeAt = inner.findIndex(line => line.trim() === '---' || line.trim() === '...')
  const body = (closeAt < 0 ? inner : inner.slice(0, closeAt)).join('\n')
  return parse('---\n' + body + '\n---\n').fields
}

/**
 * The deployment's prompt settings, cached against the file's own frame.
 */
export class PatchStore {
  #root
  #logger
  #cache
  #lastGood = DEFAULT_CONFIG

  /**
   * @param {{root: string, logger?: {warn?: (message: string) => void}}} options - the plugin data root and where a refused reload is reported.
   */
  constructor({ root, logger } = {}) {
    this.#root = root
    this.#logger = logger
  }

  /**
   * The patch file this store reads.
   * @returns {string} its absolute path.
   */
  get path() {
    return join(this.#root, PATCH_FILE)
  }

  /**
   * Read the current configuration.
   *
   * Re-reading is a `stat`, so this may be called once per assembly: an unchanged
   * file costs one syscall, and an edit lands on the next model step without a
   * restart. When the file is unreadable or unsound the previous configuration
   * keeps serving, and the problems are returned so a caller can say so.
   * @returns {{config: object, problems: string[], present: boolean, path: string}} the configuration and the lines that were refused.
   */
  read() {
    const path = this.path
    let frame
    try {
      const stat = statSync(path)
      frame = stat.mtimeMs + ':' + stat.size
    } catch {
      this.#cache = undefined
      return { config: DEFAULT_CONFIG, problems: [], present: false, path }
    }
    if (this.#cache !== undefined && this.#cache.frame === frame) return this.#cache.result
    let result
    try {
      const { config, problems } = readConfig(fieldsOf(readFileSync(path, 'utf8')))
      if (problems.length === 0) this.#lastGood = config
      result = { config: problems.length === 0 ? config : this.#lastGood, problems, present: true, path }
    } catch (error) {
      result = {
        config: this.#lastGood,
        problems: ['cannot read the file: ' + (error instanceof Error ? error.message : String(error))],
        present: true,
        path,
      }
    }
    if (result.problems.length > 0) {
      this.#logger?.warn?.('token-fish: ' + path + ' refused: ' + result.problems.join('; '))
    }
    this.#cache = { frame, result }
    return result
  }
}
