/**
 * The three skill layers, as a `ctx.skills` provider.
 *
 * A provider keeps the answer to "which skills exist" live: the registry re-runs
 * `list()` whenever its cache was dropped, so a skill added to the user layer
 * mid-session is loadable on the next model step.
 * `ctx.skills.register()` is a start-up call by design, which is why the static
 * layers sit here rather than in a registration loop.
 *
 * Every listing comes from `service.collectFor()`, the single discovery call, so
 * the catalog the harness publishes and the definitions the `skill` tool loads stay
 * in step. A duplicate name is settled by the registry with the *lower* number
 * winning; {@link REGISTRY_RANK} states that scale in the registry's terms.
 *
 * @module dsh-token-fish/skill/provider
 */

import { dirname } from 'node:path'
import { projectIdForCwd } from '../share/project.js'

/**
 * Provider name registered on `ctx.skills`.
 *
 * `<plugin>-<capability>-<layers>`: the plugin, the service it plugs into, and the
 * one set of layers this registration answers for — all three of them, because a
 * provider that served only some layers would leave the rest to a second source of
 * truth. It also rides every candidate as `provider`, so the model sees it in the
 * `skill` tool result.
 */
export const PROVIDER_NAME = 'token-fish-skills'

/**
 * Registry precedence per layer. Lower wins a duplicate name, so this list runs
 * most specific first — the opposite direction from the index's `rank`, where a
 * higher number is the more specific layer.
 *
 * Every value stays below `BUNDLED_SKILL_RANK` (600), so a preset skill still
 * overrides one shipped in DSH itself.
 */
export const REGISTRY_RANK = { plugin: 500, user: 400, project: 90 }

/** Rank a hypothetical layer would get: behind the packaged set. */
const FALLBACK_RANK = 600

/**
 * Skill provider over one composition's three layers.
 */
export class SkillProvider {
  /**
   * @param {import('./service.js').SkillService} service - discovery over the three layers.
   */
  constructor(service) {
    this.name = PROVIDER_NAME
    this.service = service
  }

  /**
   * List this provider's skills for one working directory.
   *
   * `cwd` selects the project layer only; the plugin and user layers are the same
     * for every session. A tree the whitelist leaves unlisted simply skips the
     * project layer, which is why an absent project id counts as normal.
   * @param {{cwd?: string, signal?: AbortSignal}} options - lookup options; `cwd` selects the project layer.
   * @returns {Promise<{candidates: object[], complete: boolean}>} the candidates and whether discovery was authoritative.
   */
  async list(options) {
    options?.signal?.throwIfAborted()
    const projectId = projectIdForCwd(options?.cwd)
    const skills = this.service.collectFor(projectId).skills
    return { candidates: skills.map(skill => this.candidate(skill)), complete: true }
  }

  /**
   * Load one skill body.
   * @param {object} candidate - a candidate previously returned by `list`.
   * @param {{signal?: AbortSignal}} options - lookup options.
   * @returns {Promise<object | undefined>} the complete definition, or undefined when it is gone.
   */
  async get(candidate, options) {
    options?.signal?.throwIfAborted()
    const locator = candidate?.locator
    if (locator === undefined || typeof locator.path !== 'string') return undefined
    let skill
    try {
      skill = this.service.read(locator.path)
    } catch {
      // The file disappeared between the listing and the load.
      return undefined
    }
    if (skill === undefined) return undefined
    // The body arrives stripped of the file facts the candidate carried; restore them
    // from the locator, or the <skill_resources> hint would name an undefined
    // directory.
    return {
      ...this.candidate({
        ...skill,
        level: locator.level,
        path: locator.path,
        directory: dirname(locator.path),
      }),
      content: skill.body,
    }
  }

  /**
   * Project one discovered skill onto the candidate shape the registry expects.
   * @param {object} skill - a skill from the service, carrying its layer.
   * @returns {object} the candidate.
   */
  candidate(skill) {
    return {
      name: skill.name,
      description: skill.description,
      ...skill.whenToUse === undefined ? {} : { whenToUse: skill.whenToUse },
      invocation: { modelInvocable: true, userInvocable: true },
      source: skill.level,
      provider: this.name,
      rank: REGISTRY_RANK[skill.level] ?? FALLBACK_RANK,
      locator: { path: skill.path, level: skill.level },
      resourceBase: { kind: 'directory', path: skill.directory },
      path: skill.path,
    }
  }
}
