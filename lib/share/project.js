/**
 * The project id that names one working directory's memory and rule directory,
 * and the subagent test that makes a child session read-only.
 *
 * One id per directory, computed from the session's original working directory:
 * `<basename>-<hash6>`. The basename keeps the directory recognizable in a path;
 * the digest keeps two directories sharing a basename apart.
 *
 * Both helpers are the memory module's, lifted here so its project directories
 * and the rule module's are the same directory for the same working tree.
 *
 * @module dsh-token-fish/share/project
 */

import { createHash } from 'node:crypto'
import { basename, resolve } from 'node:path'

/** Hex digits of path digest kept in an id. */
const DIGEST_LENGTH = 6

/** Longest directory basename kept in an id. */
const MAX_BASENAME = 32

/** Characters an id may show from the basename; anything else becomes a dash. */
const UNSAFE = /[^a-z0-9]+/gu

/**
 * Derive a stable, readable project id from a session's original directory.
 * @param {{header?: {cwd?: string}} | undefined} session - the agent's session.
 * @returns {string | undefined} `<basename>-<hash6>`, or undefined for an empty cwd.
 */
export function projectIdOf(session) {
  return projectIdForCwd(session?.header?.cwd)
}

/**
 * Derive the same project id from a bare working directory.
 *
 * A skill provider is handed a `cwd` rather than a session, and both must land
 * on the same directory for the same working tree.
 * @param {unknown} cwd - an absolute working directory.
 * @returns {string | undefined} `<basename>-<hash6>`, or undefined for an empty cwd.
 */
export function projectIdForCwd(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) return undefined
  const absolute = resolve(cwd)
  const normalized = process.platform === 'win32' ? absolute.toLowerCase().split('\\').join('/') : absolute
  const base = basename(absolute).toLowerCase().replace(UNSAFE, '-').replace(/^-+|-+$/gu, '').slice(0, MAX_BASENAME) || 'root'
  const digest = createHash('sha1').update(normalized).digest('hex').slice(0, DIGEST_LENGTH)
  return base + '-' + digest
}

/**
 * Whether one session is a subagent, which performs zero writes.
 *
 * Every write this plugin performs is reserved to the main agent, so the test is
 * conservative: either mark the host puts on a delegated session is enough to
 * classify it. A header carrying only one of them is still a subagent, and
 * reading it as the main agent would let a delegated session write user data.
 * @param {{header?: {origin?: string, delegationDepth?: number}} | undefined} session - the agent's session.
 * @returns {boolean} true for subagent sessions.
 */
export function isSubagent(session) {
  return session?.header?.origin === 'subagent' || (session?.header?.delegationDepth ?? 0) > 0
}
