/**
 * Skill discovery for one agent composition.
 *
 * A skill is a directory bundle: `<root>/<name>/SKILL.md`. Three layers supply
 * them, and the registry publishes one entry per name:
 *
 * - `plugin`  — the bundles shipped inside this package, read-only;
 * - `user`    — `<data root>/skills/user`, kept across sessions;
 * - `project` — `<data root>/skills/projects/<projectId>`, one working tree.
 *
 * A later layer in that list is more specific and wins a duplicate name. Only the
 * frontmatter — name, description and whenToUse — travels as a catalog entry, and
 * the body is loaded on demand through the skill registry, so a skill costs a few
 * lines until the moment it is needed.
 *
 * The pool is a fourth directory that sits outside the layers: a candidate bundle
 * waits in `<root>/pool/<name>`, outside the catalog and outside the registry,
 * until `publish` renames it into the user or project layer the user chose.
 *
 * Discovery is synchronous: the provider answers `list()` from one pass over the
 * layers. Files are read once and re-read only when their own mtime or size moves,
 * so an unchanged library costs one `stat` per skill per listing.
 *
 * Nothing here renders prompt text: the harness publishes the catalog itself. A
 * change made outside these tools — a `SKILL.md` edited by hand, a bundle dropped
 * into a layer directory — therefore reaches the catalog on the next process
 * start. A write made here calls `#invalidate()`, which drops the registry's
 * cached copy at once.
 *
 * @module dsh-token-fish/skill/service
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Service } from '@deepseek-ai/cordis'
import { parse } from '../share/frontmatter.js'
import { writeDocument } from '../share/markdown.js'
import { isSubagent, projectIdForCwd } from '../share/project.js'

/** The bundles this package ships; `lib/skill` sits two levels below the root. */
const BUNDLED_DIR = fileURLToPath(new URL('../../skills/', import.meta.url))

/** Stable failure codes the tool layer reports; the shape follows the other modules. */
export const SKILL_CODES = {
  invalid: 'SKILL_INVALID',
  exists: 'SKILL_EXISTS',
  notFound: 'SKILL_NOT_FOUND',
  confirm: 'SKILL_CONFIRM',
  readOnly: 'SKILL_READ_ONLY',
  noProject: 'SKILL_NO_PROJECT',
  io: 'SKILL_IO',
}

/** One skill failure with a stable code the tool layer can report. */
export class SkillError extends Error {
  /**
   * @param {string} code - one of {@link SKILL_CODES}.
   * @param {string} message - actionable, model-facing text.
   */
  constructor(code, message) {
    super(message)
    this.name = 'SkillError'
    this.code = code
  }
}

/** Refuse a write from a subagent. */
function assertWritable(session) {
  if (isSubagent(session)) {
    throw new SkillError(SKILL_CODES.readOnly, 'this session is a subagent and uses skills read-only; change skills from the session that started it')
  }
}

/**
 * Read one required single-line field.
 * @param {unknown} value - caller value.
 * @param {string} key - the field name, for the failure message.
 * @returns {string} the trimmed text.
 * @throws {SkillError} when the field is missing, empty or multi-line.
 */
function requiredLine(value, key) {
  if (typeof value !== 'string') throw new SkillError(SKILL_CODES.invalid, 'skill ' + key + ' must be a string')
  const text = value.trim()
  if (text.length === 0) throw new SkillError(SKILL_CODES.invalid, 'skill ' + key + ' must not be empty')
  if (text.includes('\n') || text.includes('\r')) throw new SkillError(SKILL_CODES.invalid, 'skill ' + key + ' must be one line')
  return text
}

/**
 * Read the skill name a write addresses.
 * @param {unknown} value - caller value.
 * @returns {string} the name.
 * @throws {SkillError} when the name is outside the bundle-name grammar.
 */
function requiredName(value) {
  const text = requiredLine(value, 'name')
  if (!SKILL_NAME.test(text)) throw new SkillError(SKILL_CODES.invalid, 'skill name must be kebab-case, such as "release-notes"')
  return text
}

/** Name the service is registered under; also the `isolate` realm key in the preset patch. */
export const SERVICE_NAME = 'fishSkills'

/** File a directory bundle carries its instructions in. */
export const SKILL_FILE = 'SKILL.md'

/** Public skill-name grammar: kebab-case, the same shape the registry enforces. */
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u

/**
 * Render one failure as a single line safe for a log.
 * @param {unknown} error - thrown value.
 * @returns {string} its message.
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Read one stored field as a single line.
 * @param {Map<string, string | string[]>} fields - parsed frontmatter.
 * @param {string} key - the field to read.
 * @returns {string} the text, empty when the field is absent or carries several values.
 */
function textField(fields, key) {
  const value = fields.get(key)
  return typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : ''
}

/**
 * Read one skill document into the fields the index shows and the body it loads.
 *
 * A document that lacks a usable name or description is skipped: the name is
 * what the loader addresses and the description is the only thing the index can
 * route on, so the index lists only documents that carry both.
 *
 * @param {string} text - the file contents.
 * @param {string} source - the file path, for diagnostics.
 * @param {{warn?: (message: string) => void}} [logger] - warning sink.
 * @returns {{name: string, description: string, whenToUse?: string, body: string} | undefined} the skill, or undefined when unusable.
 */
export function parseSkillText(text, source, logger) {
  let parsed
  try {
    parsed = parse(text)
  } catch (error) {
    logger?.warn?.('token-fish: skipped skill file ' + source + ': ' + messageOf(error))
    return undefined
  }
  const name = textField(parsed.fields, 'name')
  const description = textField(parsed.fields, 'description')
  if (!SKILL_NAME.test(name)) {
    logger?.warn?.('token-fish: skipped skill file ' + source + ': \'name\' must be kebab-case')
    return undefined
  }
  if (description.length === 0) {
    logger?.warn?.('token-fish: skipped skill file ' + source + ': \'description\' is required')
    return undefined
  }
  const whenToUse = textField(parsed.fields, 'whenToUse')
  return {
    name,
    description,
    ...whenToUse.length === 0 ? {} : { whenToUse },
    body: parsed.body,
  }
}

/**
 * Fold one layer's skills into one entry per name, ordered for the prompt.
 *
 * Order is the layer first, then the name, so editing or adding one skill leaves
 * the rest of the block — and the reusable prompt prefix — unchanged.
 * @param {object[]} skills - every candidate, each carrying `rank` and `label`.
 * @returns {object[]} the winning skills in prompt order.
 */
export function merge(skills) {
  const winners = new Map()
  for (const skill of skills) {
    const held = winners.get(skill.name)
    if (held === undefined || skill.rank > held.rank) winners.set(skill.name, skill)
  }
  return [...winners.values()].sort(compareForIndex)
}

/**
 * Order two entries for the prompt.
 * @param {object} left - one entry.
 * @param {object} right - another entry.
 * @returns {number} their order.
 */
function compareForIndex(left, right) {
  return left.rank - right.rank || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
}

/** Skill discovery for one agent composition. */
export class SkillService extends Service {
  #root
  #logger
  /** What each write meant, for the snapshot that follows it. */
  #notes
  /** Parsed skills keyed by absolute file path, re-read only when their stamp moves. */
  #cache = new Map()
  /** Called when the catalog changes, so the registry drops its cached copy. */
  #invalidate = () => {}

  /**
   * @param {import('@deepseek-ai/cordis').Context} ctx - the row's context, which owns this service instance.
   * @param {{logger?: {warn?: (message: string) => void}, notes?: {record: (text: string, paths: string | string[]) => void}, root: string}} options - logger, the notes channel a write records into, and the skill root.
   */
  constructor(ctx, { logger, notes, root } = {}) {
    super(ctx, SERVICE_NAME)
    this.#logger = logger
    this.#notes = notes
    this.#root = root
  }

  /**
   * Tell the snapshot what this write meant.
   * @param {string} text - one short line, such as `发布「部署约定」到项目`.
   * @param {string | string[]} paths - the absolute paths the write touched.
   * @returns {void}
   */
  #note(text, paths) {
    this.#notes?.record(text, paths)
  }

  /**
   * Take over invalidation of the skill registry, so a catalog change also
   * drops whatever the registry cached for the same working directory.
   * @param {() => void} invalidate - the registration's invalidation callback.
   */
  watch(invalidate) {
    this.#invalidate = typeof invalidate === 'function' ? invalidate : () => {}
  }

  /**
   * Read one skill body by its file path.
   * @param {string} path - absolute `SKILL.md` path.
   * @returns {object | undefined} the skill, or undefined when it is gone or unusable.
   */
  read(path) {
    let source
    try {
      source = readFileSync(path, 'utf8')
    } catch {
      // The bundle was moved or removed between listing and loading.
      return undefined
    }
    return parseSkillText(source, path, this.#logger)
  }

  /**
   * Every skill candidate waiting in the pool.
   * @returns {object[]} the candidates, body included.
   */
  poolLevel() {
    return this.#scan(join(this.#root, 'pool')).skills
  }

  /**
   * Write one skill candidate into the pool.
   *
    * A candidate is a procedure the assistant believes is reusable and has yet to
   * instruction for. It waits in `pool/` — outside the prompt index and outside
   * the registry — until the user publishes it.
   * @param {{name?: unknown, description?: unknown, whenToUse?: unknown, content?: unknown}} input - the bundle to write.
   * @param {object} [session] - the calling session, refused when it belongs to a subagent.
   * @returns {{name: string, description: string, whenToUse?: string, path: string, body: string}} the candidate as stored.
   * @throws {SkillError} when a required field is unusable or the name is taken.
   */
  createCandidate(input = {}, session) {
    assertWritable(session)
    const name = requiredName(input.name)
    const description = requiredLine(input.description, 'description')
    const content = typeof input.content === 'string' ? input.content.trim() : ''
    if (content.length === 0) throw new SkillError(SKILL_CODES.invalid, 'skill content must not be empty')
    const whenToUse = input.whenToUse === undefined ? '' : requiredLine(input.whenToUse, 'whenToUse')
    const directory = join(this.#root, 'pool', name)
    if (existsSync(join(directory, SKILL_FILE))) {
      throw new SkillError(SKILL_CODES.exists, 'skill candidate "' + name + '" is already in the pool; publish or delete it first')
    }
    const path = join(directory, SKILL_FILE)
    const fields = [['name', name], ['description', description]]
    if (whenToUse.length > 0) fields.push(['whenToUse', whenToUse])
    try {
      writeDocument(path, fields, content)
    } catch (error) {
      throw new SkillError(SKILL_CODES.io, 'cannot write ' + path + ': ' + messageOf(error))
    }
    this.#invalidate()
    this.#note('新增候选技能「' + name + '」', path)
    return { name, description, ...whenToUse.length > 0 ? { whenToUse } : {}, path, relativePath: 'pool/' + name + '/' + SKILL_FILE, body: content }
  }

  /**
   * Publish one pooled candidate into the user or project layer.
   *
   * The bundle moves, and the catalog is invalidated so the next step sees it.
   * Both layers are served by the skill provider, which re-lists on the next
   * model step, so a published skill is loadable right away whatever its scope.
   * @param {string} name - candidate name.
   * @param {{scope?: unknown, confirm?: unknown}} [input] - the destination layer and the user's confirmation.
   * @param {object} [session] - the calling session, read for the project and refused for a subagent.
   * @returns {object} the published skill, with its layer and path.
   * @throws {SkillError} when the candidate is missing, the target exists, or the move fails.
   */
  publish(name, input = {}, session) {
    assertWritable(session)
    if (input.confirm !== true) {
      throw new SkillError(SKILL_CODES.confirm, 'skill_publish needs confirm: true, and the user must have agreed to keep this candidate')
    }
    const wanted = requiredName(name)
    const scope = input.scope ?? 'user'
    if (scope !== 'user' && scope !== 'project') {
      throw new SkillError(SKILL_CODES.invalid, 'publish to the "user" or "project" layer, not "' + String(scope) + '"')
    }
    const projectId = projectIdForCwd(session?.header?.cwd)
    if (scope === 'project' && projectId === undefined) {
      throw new SkillError(SKILL_CODES.noProject, 'publishing into a project needs a working directory; this session has none, so publish with scope: "user"')
    }
    const poolDirectory = join(this.#root, 'pool', wanted)
    const skill = this.read(join(poolDirectory, SKILL_FILE))
    if (skill === undefined) {
      throw new SkillError(SKILL_CODES.notFound, 'skill candidate "' + wanted + '" is not in the pool')
    }
    const target = scope === 'user' ? join(this.#root, 'user', wanted) : join(projectDirectory(this.#root, projectId), wanted)
    if (existsSync(target)) {
      throw new SkillError(SKILL_CODES.exists, 'the ' + scope + ' layer already has a skill named "' + wanted + '"; rename the candidate or remove that skill first')
    }
    try {
      mkdirSync(dirname(target), { recursive: true })
      renameSync(poolDirectory, target)
    } catch (error) {
      throw new SkillError(SKILL_CODES.io, 'cannot publish ' + wanted + ': ' + messageOf(error))
    }
    this.#invalidate()
    this.#note('发布技能「' + wanted + '」', [poolDirectory, target])
    return { ...skill, scope, path: join(target, SKILL_FILE), loadable: 'now' }
  }

  /**
   * Collect every skill one project sees, with the fingerprint of that state.
   *
   * This is the single discovery path: the prompt index reaches it through
   * {@link collect}, the skill registry through the provider, so the entries the
   * model is shown and the definitions it can load are computed once and agree.
     * @param {string | undefined} projectId - the working tree's project id, or undefined to skip that layer.
   * @returns {{skills: object[], fingerprint: string}} one entry per name, each carrying its layer, and the state fingerprint.
   */
  collectFor(projectId) {
    const sources = this.#sources(projectId)
    const skills = []
    const frames = []
    for (const source of sources) {
      const scanned = this.#scan(source.directory)
      frames.push(source.level + ':' + scanned.frames.join(';'))
      for (const skill of scanned.skills) {
        skills.push({ ...skill, level: source.level, label: source.label, rank: source.rank })
      }
    }
    return { skills: merge(skills), fingerprint: frames.join('|') }
  }

  /**
   * The layers one session resolves against, most general first.
   * @param {string | undefined} projectId - the session's project id.
   * @returns {{level: string, label: string, rank: number, directory: string}[]} the sources.
   */
  #sources(projectId) {
    const sources = this.#scanSources()
    if (projectId !== undefined) {
      sources.push({ level: 'project', label: 'project', rank: 2, directory: projectDirectory(this.#root, projectId) })
    }
    return sources
  }

  /**
   * The two static layers, in precedence order.
   * @returns {{level: string, label: string, rank: number, directory: string}[]} the sources.
   */
  #scanSources() {
    return [
      { level: 'plugin', label: 'plugin', rank: 0, directory: BUNDLED_DIR },
      { level: 'user', label: 'user', rank: 1, directory: join(this.#root, 'user') },
    ]
  }

  /**
   * Read one directory of skill bundles.
   *
   * A missing directory is an empty layer rather than a failure: most working
   * trees leave that directory absent. A file that refuses reading or parsing is
   * reported once and left out, so the rest of the layer survives one bad skill.
   *
   * @param {string} directory - absolute skill root.
   * @returns {{skills: object[], frames: string[]}} the skills found, and one stamp per bundle for the fingerprint.
   */
  #scan(directory) {
    const skills = []
    const frames = []
    let entries
    try {
      entries = readdirSync(directory, { withFileTypes: true })
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.#logger?.warn?.('token-fish: cannot read the skill directory ' + directory + ': ' + messageOf(error))
      }
      return { skills, frames }
    }
    for (const entry of entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)) {
      if (!entry.isDirectory()) continue
      const bundleDir = join(directory, entry.name)
      const file = join(bundleDir, SKILL_FILE)
      let stat
      try {
        stat = statSync(file)
      } catch {
        // A directory that lacks a SKILL.md counts as a plain directory.
        continue
      }
      const stamp = stat.mtimeMs + ':' + stat.size
      frames.push(file + '@' + stamp)
      const cached = this.#cache.get(file)
      let skill
      if (cached !== undefined && cached.stamp === stamp) {
        skill = cached.skill
      } else {
        try {
          skill = parseSkillText(readFileSync(file, 'utf8'), file, this.#logger)
        } catch (error) {
          this.#logger?.warn?.('token-fish: cannot read the skill file ' + file + ': ' + messageOf(error))
          skill = undefined
        }
        this.#cache.set(file, { stamp, skill })
      }
      if (skill === undefined) continue
      skills.push({ ...skill, path: file, directory: bundleDir })
    }
    return { skills, frames }
  }
}

/**
 * The directory one project's skills live in.
 * @param {string} root - the skill root.
 * @param {string} projectId - the project id.
 * @returns {string} the absolute directory.
 */
export function projectDirectory(root, projectId) {
  return join(root, 'projects', projectId)
}
