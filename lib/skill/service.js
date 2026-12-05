/**
 * Skill discovery and prompt projection for one agent composition.
 *
 * A skill is a directory bundle: `<root>/<name>/SKILL.md`. Three layers supply
 * them, and the prompt shows one entry per name:
 *
 * - `plugin`  — the bundles shipped inside this package, read-only;
 * - `user`    — `<data root>/skills/user`, kept across sessions;
 * - `project` — `<data root>/skills/projects/<projectId>`, one working tree.
 *
 * A later layer in that list is more specific and wins a duplicate name. The
 * index carries the frontmatter only — name, description and whenToUse — and the
 * body is loaded on demand through the skill registry, so a skill costs a few
 * lines until the moment it is needed.
 *
 * The pool is a fourth directory and not a layer: a candidate bundle waits in
 * `<root>/pool/<name>`, outside the index and outside the registry, until
 * `publish` renames it into the user or project layer the user chose.
 *
 * Discovery is synchronous on purpose: the prompt section is assembled on the
 * synchronous path, and `ctx.skills.snapshot()` is not. Files are read once and
 * re-read only when their own mtime or size moves, so an unchanged library costs
 * one `stat` per skill per step.
 *
 * The skill registry reads the same discovery through `provider.js`: one function
 * answers both "what does the index list" and "what can the `skill` tool load".
 * Registering the static layers once at activation, as the registry's
 * `register()` requires, instead froze the second answer at start-up while the
 * index kept re-scanning — two answers to one question.
 *
 * @module dsh-token-fish/skill/service
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Service } from '@deepseek-ai/cordis'
import { scopeOf } from '@deepseek-ai/dsh-scope'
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
 * @throws {SkillError} when the name cannot name a bundle.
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

/** Heading of the prompt block. */
const INDEX_HEADING = '## 可用技能'

/** What the index is, and how a body arrives. */
const INDEX_INTRO =
  '以下条目是技能索引：name 是技能名，description 说明做什么，whenToUse 说明何时用；执行前用 skill 工具按名字加载正文。越靠后的条目越具体。'

/** How the layers settle a duplicate name. */
const INDEX_FOOTER = '同名技能按层覆盖：项目 > 用户 > 插件。只加载与当前任务真正相关的技能。'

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
 * @returns {string} the text, empty when absent or not a scalar.
 */
function textField(fields, key) {
  const value = fields.get(key)
  return typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : ''
}

/**
 * Read one skill document into the fields the index shows and the body it loads.
 *
 * A document without a usable name or description is not a skill: the name is
 * what the loader addresses and the description is the only thing the index can
 * route on, so there is nothing to show and nothing to call.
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

/**
 * Render one skill as the lines the index shows.
 * @param {object} skill - a skill carrying its `label`.
 * @returns {string[]} the entry line, then its whenToUse line.
 */
export function indexLines(skill) {
  const lines = ['- [' + skill.label + ' · ' + skill.name + '] ' + skill.description]
  if (skill.whenToUse !== undefined) lines.push('  何时适用：' + skill.whenToUse)
  return lines
}

/**
 * Assemble the block from every winning entry.
 * @param {object[]} entries - skills in prompt order.
 * @returns {string} the block.
 */
function indexBlock(entries) {
  const blocks = [INDEX_HEADING, INDEX_INTRO]
  if (entries.length > 0) blocks.push(entries.flatMap(indexLines).join('\n'))
  blocks.push(INDEX_FOOTER)
  return blocks.join('\n\n')
}

/**
 * Render the prompt block for one catalog.
 *
 * The block has no length budget and no row cap: every winning skill is listed with
 * its whole description. A skill the index hid was a skill the model could not
 * reach for, which is exactly what the index exists to prevent.
 * @param {object[]} entries - winning skills in prompt order.
 * @returns {string} the block, or an empty string when no skill applies.
 */
export function renderIndex(entries) {
  if (entries.length === 0) return ''
  return indexBlock(entries)
}

/** Skill discovery for one agent composition. */
export class SkillService extends Service {
  #root
  #logger
  /** What each write meant, for the snapshot that follows it. */
  #notes
  /** Parsed skills keyed by absolute file path, re-read only when their stamp moves. */
  #cache = new Map()
  /** Last rendered block per session, reused while the fingerprint is unchanged. */
  #index = new Map()
  /** Agent scope key to session id, learned from `agent/created`. */
  #scopes = new WeakMap()
  /** Session id to the project id its working directory maps to, learned once. */
  #projects = new Map()
  /** Last index handed to each scope's prompt, returned when rendering fails. */
  #texts = new WeakMap()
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

  /** The directory the shipped skills live in. */
  get bundledDirectory() {
    return BUNDLED_DIR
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
   * Learn which session one agent scope belongs to, so the prompt section can
   * resolve the session a model step is assembling for.
   * @param {import('@deepseek-ai/dsh-agent').Agent} agent - the live agent.
   */
  remember(agent) {
    const session = agent?.session
    if (session === undefined || session === null) return
    this.register(session)
    const scope = agent?.ctx === undefined ? undefined : scopeOf(agent.ctx)
    if (scope !== undefined) this.#scopes.set(scope, String(session.id))
  }

  /**
   * Record the project one session belongs to.
   * @param {{id?: unknown, header?: {cwd?: string}}} session - the agent's session.
   */
  register(session) {
    const id = session?.id
    if (id === undefined || id === null) return
    const key = String(id)
    if (this.#projects.has(key)) return
    this.#projects.set(key, projectIdForCwd(session?.header?.cwd))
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
   * A candidate is a procedure the assistant believes is reusable but has no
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
   * Render the prompt text for one assembly. Never throws: a failure here would
   * otherwise fail the model step. The fallback is per scope, so a session only
   * ever falls back to text it was itself given.
   * @param {object} [scope] - the assembling scope key.
   * @returns {string} the index block, or this scope's last rendered block.
   */
  promptFor(scope) {
    const sessionId = scope === undefined ? undefined : this.#scopes.get(scope)
    try {
      const text = this.renderIndex(sessionId)
      if (scope !== undefined) this.#texts.set(scope, text)
      return text
    } catch (error) {
      this.#logger?.warn?.('token-fish: cannot render the skill index: ' + messageOf(error))
    }
    return scope === undefined ? '' : this.#texts.get(scope) ?? ''
  }

  /**
   * Render the index block for one session.
   * @param {string | undefined} sessionId - the session to render for.
   * @returns {string} the block, or an empty string when no skill applies or the index is off.
   */
  renderIndex(sessionId) {
    const key = sessionId ?? ''
    const collected = this.collect(sessionId)
    const cached = this.#index.get(key)
    if (cached !== undefined && cached.fingerprint === collected.fingerprint) return cached.text
    const text = renderIndex(collected.skills)
    this.#index.set(key, { fingerprint: collected.fingerprint, text })
    // The index is the only thing that watches the directories, so a change seen
    // here is also what tells the registry to forget its cached catalog.
    if (cached !== undefined && cached.fingerprint !== collected.fingerprint) this.#invalidate()
    return text
  }

  /**
   * Collect every skill one session sees, with the fingerprint of that state.
   * @param {string | undefined} sessionId - the session; without one, no project layer participates.
   * @returns {{skills: object[], fingerprint: string}} one entry per name, each carrying its layer, and the state fingerprint.
   */
  collect(sessionId) {
    return this.collectFor(sessionId === undefined ? undefined : this.#projects.get(sessionId))
  }

  /**
   * Collect every skill one project sees, with the fingerprint of that state.
   *
   * This is the single discovery path: the prompt index reaches it through
   * {@link collect}, the skill registry through the provider, so the entries the
   * model is shown and the definitions it can load are computed once and agree.
   * @param {string | undefined} projectId - the working tree's project id, or undefined for no project layer.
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
      sources.push({ level: 'project', label: '项目', rank: 2, directory: projectDirectory(this.#root, projectId) })
    }
    return sources
  }

  /**
   * The two static layers, in precedence order.
   * @returns {{level: string, label: string, rank: number, directory: string}[]} the sources.
   */
  #scanSources() {
    return [
      { level: 'plugin', label: '插件', rank: 0, directory: BUNDLED_DIR },
      { level: 'user', label: '用户', rank: 1, directory: join(this.#root, 'user') },
    ]
  }

  /**
   * Read one directory of skill bundles.
   *
   * A directory that does not exist is an empty layer, not a failure: most
   * working trees never declare a project skill. A file that cannot be read or
   * parsed is reported once and left out, so one bad skill never hides the rest.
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
        // A directory without a SKILL.md is not a bundle.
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
