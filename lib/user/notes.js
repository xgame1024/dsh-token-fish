/**
 * What a writer knows and the snapshot that follows does not.
 *
 * A snapshot runs on a file event: by the time it fires, all that is left of the
 * write is a path in `git status`. The module that wrote the file knew what it
 * meant — a memory published, a rule renamed, a case reviewed — and that is the
 * half worth reading in `git log`. So each writer records one short line here as
 * it writes, and the repository drains the lines when it commits, keeping only the
 * ones whose paths are in the batch. A note therefore can never describe a
 * snapshot it did not cause, and a batch no writer explained still commits with
 * the plain change counts.
 *
 * @module dsh-token-fish/user/notes
 */

/** One recorded write: a line a person can read, and the paths it touched. */
export class Notes {
  /** @type {{text: string, paths: string[]}[]} */
  #pending = []

  /**
   * Record what one write meant.
   * @param {string} text - one short line, such as `发布「部署约定」到项目`.
   * @param {string | string[] | undefined} paths - the absolute paths the write touched; a directory covers everything below it.
   * @returns {void}
   */
  record(text, paths) {
    if (typeof text !== 'string') return
    const line = text.trim()
    if (line.length === 0) return
    const list = (Array.isArray(paths) ? paths : [paths]).filter(path => typeof path === 'string' && path.length > 0)
    if (list.length === 0) return
    this.#pending.push({ text: line, paths: list })
  }

  /**
   * Take every note recorded so far, oldest first, and empty the queue.
   * @returns {{text: string, paths: string[]}[]} the notes.
   */
  take() {
    const taken = this.#pending
    this.#pending = []
    return taken
  }
}
