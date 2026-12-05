/**
 * Which persona each session uses, kept beside the user's persona files.
 *
 * The record is a plain JSON document keyed by session id — the only identity
 * that survives a resume, since an agent scope key is re-minted every time.
 *
 * Every read goes to the file, guarded by one `stat`: a cached copy is reused only
 * while `mtime` and size are unchanged, so nothing stale is ever served, and an
 * unreadable record is never turned into an apparently empty one. A write reaches
 * disk before it returns, and every record it holds is kept: nothing is dropped for
 * being old.
 *
 * @module dsh-token-fish/persona/store
 */

import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Render one failure as a single line safe for a log.
 * @param {unknown} error - thrown value.
 * @returns {string} its message.
 */
function message(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Open the per-session record for one data directory.
 * @param {{root: string, logger?: {warn?: (message: string) => void}}} options - data directory and optional logger.
 * @returns {{
 *   get: (sessionId: string) => string | undefined,
 *   set: (sessionId: string, persona: string) => void,
 *   forget: (personaId: string) => void,
 * }} the store.
 */
export function openSessionStore({ root, logger }) {
  const file = join(root, 'sessions.json')
  /** Last successfully parsed record, kept only while its file frame is unchanged. */
  let cached

  /**
   * Read the record from disk, reusing the last parse while the file is unchanged.
   * @returns {Map<string, {persona: string, updatedAt: number}>} the record; empty when no file exists yet.
   * @throws when the file exists but cannot be read or parsed — a caller must never
   *   write over a record it could not read. Shared, never mutate the result.
   */
  function read() {
    let stat
    try {
      stat = statSync(file)
    } catch (error) {
      cached = undefined
      if (error?.code === 'ENOENT') return new Map()
      throw new Error(`cannot read ${file}: ${message(error)}`)
    }
    const frame = `${stat.mtimeMs}:${stat.size}`
    if (cached?.frame === frame) return cached.sessions
    const sessions = new Map()
    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch (error) {
      cached = undefined
      throw new Error(`cannot read ${file}: ${message(error)}`)
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      cached = undefined
      throw new Error(`${file} is not valid JSON (${message(error)}); repair or delete it, then retry`)
    }
    const stored = parsed?.sessions
    if (stored !== null && typeof stored === 'object') {
      for (const [sessionId, record] of Object.entries(stored)) {
        const persona = record?.persona
        if (typeof persona !== 'string' || persona.length === 0) continue
        sessions.set(sessionId, { persona, updatedAt: Number(record.updatedAt) || 0 })
      }
    }
    cached = { frame, sessions }
    return sessions
  }

  /**
   * Replace the record on disk, staged then renamed so a partial write never lands.
   * @param {Map<string, {persona: string, updatedAt: number}>} sessions - full record to write.
   * @throws when the record cannot be written.
   */
  function write(sessions) {
    cached = undefined
    try {
      mkdirSync(root, { recursive: true })
      const staging = `${file}.${process.pid}.tmp`
      const payload = { sessions: Object.fromEntries(sessions) }
      writeFileSync(staging, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
      renameSync(staging, file)
    } catch (error) {
      throw new Error(`cannot write ${file}: ${message(error)}`)
    }
  }

  return {
    /**
     * Read one session's chosen persona id. A record that cannot be read yields
     * the default persona rather than failing the model step.
     * @param {string} sessionId - harness session id.
     * @returns {string | undefined} the stored id, or undefined when the session never chose one.
     */
    get(sessionId) {
      if (typeof sessionId !== 'string') return undefined
      try {
        return read().get(sessionId)?.persona
      } catch (error) {
        logger?.warn?.(`token-fish: ${message(error)}`)
        return undefined
      }
    },
    /**
     * Record one session's chosen persona id.
     * @param {string} sessionId - harness session id.
     * @param {string} persona - persona id.
     * @throws when the existing record is unreadable or the new one cannot be written.
     */
    set(sessionId, persona) {
      const sessions = new Map(read())
      sessions.set(sessionId, { persona, updatedAt: Date.now() })
      write(sessions)
    },
    /**
     * Drop every session that points at one persona, so removing it cannot leave a
     * record that a later persona sharing the id would silently take over.
     * @param {string} personaId - persona being removed.
     * @throws when the record is unreadable or the rewrite fails.
     */
    forget(personaId) {
      const sessions = read()
      const kept = [...sessions].filter(([, record]) => record.persona !== personaId)
      if (kept.length !== sessions.size) write(new Map(kept))
    },
  }
}
