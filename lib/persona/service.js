import { Service } from '@deepseek-ai/cordis'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { normalizeLanguage } from '../share/i18n.js'
import { isSubagent } from '../share/project.js'
import { isValidId, listPersonas, personaFile, readPersona, removeUserPersona, userDir, writePersona } from './library.js'
import { openSessionStore } from './store.js'

/** Name the service is registered under; also the `isolate` realm key in the preset patch. */
export const SERVICE_NAME = 'fishPersona'

/**
 * Render one failure as a single line safe for a log.
 * @param {unknown} error - thrown value.
 * @returns {string} its message.
 */
function message(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Refuse a write that originates anywhere but the main agent.
 *
 * A persona decides what every later step of a session says, so only the session
 * that started a delegated agent may change one; the delegated session reads.
 * @param {{header?: {origin?: string, delegationDepth?: number}} | undefined} session - the calling session.
 * @throws when the session is a subagent.
 */
function assertWritable(session) {
  if (isSubagent(session)) {
    throw new Error('this session is a subagent and uses personas read-only; change personas from the session that started it')
  }
}

/** Persona management for one agent composition. */
export class PersonaService extends Service {
  #defaultPersona
  #root
  /** Language the prompt is injected in; it decides which translation of a persona is read. */
  #language
  /** What each write meant, for the snapshot that follows it. */
  #notes
  /** Session record: which persona each session chose. */
  #record
  /** Agent scope key to session id, learned from `agent/created` and tool calls. */
  #scopes = new WeakMap()
  /** @type {{warn?: (message: string) => void} | undefined} */
  #logger
  /** Last text handed to each scope's prompt, returned when the library is momentarily unreadable. */
  #texts = new WeakMap()

  /**
   * Register the service and open its session record.
   * @param {import('@deepseek-ai/cordis').Context} ctx - the row's context.
   * @param {{logger?: {warn?: (message: string) => void}, defaultPersona: string, root: string, language?: string, notes?: {record: (text: string, paths: string | string[]) => void}}} [options] - logger, default persona id, data root, prompt language, and the notes channel a write records into.
   */
  constructor(ctx, { logger, ...options } = {}) {
    super(ctx, SERVICE_NAME)
    this.#logger = logger
    this.#defaultPersona = options.defaultPersona
    this.#root = options.root
    this.#notes = options.notes
    this.#language = normalizeLanguage(options.language)
    this.#record = openSessionStore({ root: options.root, logger })
  }

  /**
   * Tell the snapshot what this write meant.
   * @param {string} text - one short line, such as `更新人设「fish」`.
   * @param {string | string[]} paths - the absolute paths the write touched.
   * @returns {void}
   */
  #note(text, paths) {
    this.#notes?.record(text, paths)
  }

  /**
   * Learn which session one agent scope belongs to, so the prompt section can
   * resolve the session a model step is assembling for.
   * @param {import('@deepseek-ai/dsh-agent').Agent} agent - the live agent.
   */
  remember(agent) {
    const scope = agent?.ctx === undefined ? undefined : scopeOf(agent.ctx)
    if (scope === undefined || agent?.session === undefined) return
    this.#scopes.set(scope, String(agent.session.id))
  }

  /**
   * List every available persona.
   * @returns {{id: string, name: string, builtin: boolean}[]} entries sorted by id.
   */
  list() {
    return listPersonas(this.#root, this.#language)
  }

  /**
   * Read one persona including its body.
   * @param {string} id - persona id.
   * @returns {{id: string, name: string, builtin: boolean, text: string}} the persona.
   * @throws when the persona file behind that id is missing.
   */
  get(id) {
    return this.#require(id)
  }

  /**
   * Add a persona to the user directory.
   * @param {string} id - persona id.
   * @param {string} text - persona body.
   * @param {object} [session] - the calling session, refused when it is a subagent.
   * @returns {{id: string, name: string, builtin: boolean, text: string}} the persona as stored.
   * @throws when the id is malformed, the body is empty, or the user directory already holds that id.
   */
  create(id, text, session) {
    assertWritable(session)
    this.#requireId(id)
    this.#requireBody(text)
    const existing = readPersona(this.#root, id, this.#language)
    if (existing !== undefined && !existing.builtin) {
      throw new Error(`persona "${id}" already exists in ${userDir(this.#root)}; use action="update" to change it`)
    }
    const stored = writePersona(this.#root, id, text.trim())
    this.#note('新增人设「' + id + '」', personaFile(this.#root, id))
    return stored
  }

  /**
   * Rewrite a persona in the user directory. Updating a built-in persona writes
   * a user file of the same id, which then shadows the shipped one — the package
  * directory stays read-only.
   * @param {string} id - persona id.
   * @param {string} text - new persona body.
   * @param {object} [session] - the calling session, refused when it is a subagent.
   * @returns {{id: string, name: string, builtin: boolean, text: string}} the persona as stored.
   * @throws when the id is unknown or the body is empty.
   */
  update(id, text, session) {
    assertWritable(session)
    this.#require(id)
    this.#requireBody(text)
    const stored = writePersona(this.#root, id, text.trim())
    this.#note('更新人设「' + id + '」', personaFile(this.#root, id))
    return stored
  }

  /**
   * Remove a persona from the user directory, and drop every session that had
   * chosen it — a leftover record would bind those sessions to whatever persona
   * later takes the same id.
   * @param {string} id - persona id.
   * @param {object} [session] - the calling session, refused when it is a subagent.
   * @returns {{id: string, name: string, builtin: boolean}} the removed persona.
   * @throws when the id is unknown or only exists in the package.
   */
  remove(id, session) {
    assertWritable(session)
    const existing = this.#require(id)
    if (existing.builtin) {
      throw new Error(`persona "${id}" ships with the package and cannot be deleted; update it to write a user copy instead`)
    }
    this.#record.forget(id)
    if (!removeUserPersona(this.#root, id)) throw new Error(`persona "${id}" is recorded but its file is gone from ${userDir(this.#root)}`)
    this.#note('删除人设「' + id + '」', personaFile(this.#root, id))
    return { id: existing.id, name: existing.name, builtin: false }
  }

  /**
   * Read the persona one session currently uses.
   * @param {string} sessionId - harness session id.
   * @param {string} [persona] - the persona the serving prompt names, `none` to name none.
   * @returns {{id: string, name: string, builtin: boolean}} the effective persona.
   */
  current(sessionId, persona) {
    const resolved = this.#resolve(sessionId, persona)
    if (resolved === undefined) throw new Error(`the persona "${persona ?? this.#defaultPersona}" is missing from the package`)
    return { id: resolved.id, name: resolved.name, builtin: resolved.builtin }
  }

  /**
   * Report the persona one prompt section serves, for the section's self
  * description. It always answers: a library failure costs one line, and the step runs.
   * @param {object} [scope] - the assembling scope key.
   * @param {string} [persona] - the persona the serving prompt names.
   * @returns {{id: string, name: string} | undefined} the effective persona.
   */
  describe(scope, persona) {
    try {
      const sessionId = scope === undefined ? undefined : this.#scopes.get(scope)
      const resolved = this.#resolve(sessionId, persona)
      return resolved === undefined ? undefined : { id: resolved.id, name: resolved.name }
    } catch (error) {
      this.#logger?.warn?.(`token-fish: cannot read the persona: ${message(error)}`)
      return undefined
    }
  }

  /**
   * Point one session at a persona and persist the choice. The choice is reported
   * as applied only once the record holds it.
   * @param {string} sessionId - harness session id.
   * @param {string} id - persona id.
   * @param {object} [session] - the calling session, refused when it is a subagent.
   * @returns {{id: string, name: string, builtin: boolean}} the persona now in use.
   * @throws when the id is unknown, or the session record refuses a read or write.
   */
  use(sessionId, id, session) {
    assertWritable(session)
    const persona = this.#require(id)
    this.#record.set(sessionId, persona.id)
    return { id: persona.id, name: persona.name, builtin: persona.builtin }
  }

  /**
   * Resolve the prompt text for one assembly. It always answers: a failure in the
   * library would otherwise fail the model step. The fallback is per scope, so a
   * session can only ever fall back to text it was itself given.
   * @param {object} [scope] - the assembling scope key.
   * @param {string} [persona] - the persona the serving prompt names, `none` to inject none.
   * @returns {string} the persona body, or this scope's last resolved body.
   */
  promptFor(scope, persona) {
    try {
      const sessionId = scope === undefined ? undefined : this.#scopes.get(scope)
      const resolved = this.#resolve(sessionId, persona)
      if (resolved !== undefined) {
        if (scope !== undefined) this.#texts.set(scope, resolved.text)
        return resolved.text
      }
    } catch (error) {
      this.#logger?.warn?.(`token-fish: cannot read the persona: ${message(error)}`)
    }
    // A prompt that names no persona gets none: the previous text of this scope is a
    // fallback for a read that failed, never for text the section was told to leave
    // out — otherwise a persona would survive one extra step after `none`.
    if (persona === 'none') return ''
    return scope === undefined ? '' : this.#texts.get(scope) ?? ''
  }

  /**
   * Resolve one session's persona: the session's own choice, then the persona the
   * serving prompt names, then the deployment default. A recorded or configured id
   * that no longer resolves falls through rather than failing the step.
   * @param {string | undefined} sessionId - harness session id, when known.
   * @param {string} [persona] - the persona the serving prompt names, `none` for none.
   * @returns {{id: string, name: string, builtin: boolean, text: string} | undefined} the persona.
   */
  #resolve(sessionId, persona) {
    // A prompt that names no persona means it: neither the session's own choice nor
    // the deployment default is drawn in behind its back. That is what lets one
    // template serve a channel whose endpoint reads a persona as noise.
    if (persona === 'none') return undefined
    const stored = sessionId === undefined ? undefined : this.#record.get(sessionId)
    const chosen = stored === undefined ? undefined : readPersona(this.#root, stored, this.#language)
    if (chosen !== undefined) return chosen
    if (typeof persona === 'string' && persona.length > 0) {
      const configured = readPersona(this.#root, persona, this.#language)
      if (configured !== undefined) return configured
    }
    return readPersona(this.#root, this.#defaultPersona, this.#language)
  }

  /**
   * Read one persona or fail with the ids that do exist.
   * @param {string} id - persona id.
   * @returns {{id: string, name: string, builtin: boolean, text: string}} the persona.
   */
  #require(id) {
    this.#requireId(id)
    const persona = readPersona(this.#root, id, this.#language)
    if (persona === undefined) {
      const known = listPersonas(this.#root, this.#language).map(entry => entry.id).join(', ')
      throw new Error(`persona "${id}" does not exist; available: ${known.length === 0 ? '(none)' : known}`)
    }
    return persona
  }

  /**
   * Assert a usable persona id.
   * @param {string} id - candidate id.
   */
  #requireId(id) {
    if (!isValidId(id)) {
      throw new Error(`persona id "${String(id)}" is invalid; use lowercase letters, digits, ".", "_" or "-", starting with a letter or digit`)
    }
  }

  /**
   * Assert a persona body with content.
   * @param {string} text - candidate body.
   */
  #requireBody(text) {
    if (typeof text !== 'string' || text.trim().length === 0) throw new Error('a persona needs a non-empty body in `text`')
  }
}
