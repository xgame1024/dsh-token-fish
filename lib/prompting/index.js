/**
 * The deployment's prompt settings, as a service the rest of the plugin asks.
 *
 * Everything downstream needs the same three answers — which prompt a model step
 * gets, which persona that prompt names, and how rules travel — and all three
 * depend on one file. Gathering them here keeps the section, the rule service and
 * the tools reading the same configuration at the same moment, instead of each
 * re-deriving it from a raw map.
 *
 * It is registered as a service for the same reason the seven modules are: the
 * answer belongs to the composition rather than to a caller, and the `isolate` realm
 * in the preset patch is what keeps two mounts of this plugin from sharing one
 * cache. Like those seven, its consumers here receive the instance as a parameter —
 * a service's private state does not survive being called through `ctx`.
 *
 * The store behind it is re-read on every assembly (one `stat`), so an edit to
 * `patch.yml` lands on the next model step.
 *
 * @module dsh-token-fish/prompting
 */

import { Service } from '@deepseek-ai/cordis'

import { FALLBACK_PERSONA } from '../config.js'
import { PatchStore } from './patch.js'
import { pickPrompt } from './resolve.js'
import { readSource, sourcePath, sourceTexts } from './source.js'

/**
 * Overlay one prompt's rule injection over the global one, key by key.
 *
 * Per key rather than wholesale: a prompt that names one rule means to change
 * that rule, and replacing the whole map would make every such prompt restate the
 * global entries it never mentioned. The more specific value wins each key, so a
 * prompt can add, narrow or widen any single layer without losing the rest.
 * @param {object} global - the `rules.inject.*` settings.
 * @param {object | undefined} local - the prompt's own settings.
 * @returns {{default: string | undefined, layers: object, names: object}} the merged settings.
 */
export function mergeInject(global, local) {
  return {
    default: local?.default ?? global?.default,
    layers: { ...global?.layers, ...local?.layers },
    names: { ...global?.names, ...local?.names },
  }
}

/** Name the service is registered under; also the `isolate` realm key in the preset patch. */
export const SERVICE_NAME = 'fishPrompt'

/** The prompt settings one composition serves. */
export class Prompting extends Service {
  #store
  #logger
  #budgetReports = new Map()
  #warned = new Set()

  /**
   * @param {import('@deepseek-ai/cordis').Context} ctx - the row's context.
   * @param {{root: string, logger?: object}} options - the plugin data root and where a refused file is reported.
   */
  constructor(ctx, { root, logger } = {}) {
    super(ctx, SERVICE_NAME)
    this.#store = new PatchStore({ root, logger })
    this.#logger = logger
  }

  /**
   * The file behind these settings.
   * @returns {string} its absolute path.
   */
  get path() {
    return this.#store.path
  }

  /**
   * Read the whole document, problems included.
   * @returns {{config: object, problems: string[], present: boolean, path: string}} the read result.
   */
  read() {
    return this.#store.read()
  }

  /**
   * The deployment-wide settings, ignoring which prompt a step chooses.
   * @returns {object} the configuration.
   */
  config() {
    return this.#store.read().config
  }

  /**
   * Resolve the prompt one model step uses, with everything a renderer needs.
   *
   * The persona falls back to the deployment default only when the prompt names
   * none; a prompt that says `none` says so and is not overruled.
   * @param {{provider?: string, model?: string}} [selection] - the step's provider and model.
   * @returns {object} the prompt, its merged rule injection and its budget.
   */
  resolve(selection) {
    const { config } = this.#store.read()
    const { prompt, alsoMatched } = pickPrompt(config.prompts, selection)
    return {
      ...prompt,
      persona: prompt.persona ?? config.persona,
      budget: prompt.budget ?? config.budget,
      inject: mergeInject(config.inject, prompt.inject),
      responseLanguage: config.responseLanguage,
      values: config.values,
      alsoMatched,
    }
  }

  /**
   * Report one recurring render problem once.
   *
   * The section renders on every model step, so a template that stopped being sound
   * would otherwise write the same line a few hundred times and bury whatever else
   * the log had to say.
   * @param {string} key - what makes this report unique.
   * @param {string} message - the line to write the first time.
   * @returns {void}
   */
  warnOnce(key, message) {
    if (this.#warned.has(key)) return
    this.#warned.add(key)
    this.#logger?.warn?.(message)
  }

  /**
   * Report a prompt that outgrew its budget, once per size.
   *
   * The budget warns and does not cut: a prompt truncated mid-sentence is worse
   * than one over its budget, and the deployment asked for these words. Reporting
   * once per size keeps a hot path from flooding the log with one number.
   * @param {object} prompt - the resolved prompt.
   * @param {string} text - what it rendered.
   * @returns {number} the rendered size in bytes.
   */
  checkBudget(prompt, text) {
    const size = typeof Buffer === 'undefined' ? text.length : Buffer.byteLength(text, 'utf8')
    const budget = prompt?.budget
    if (typeof budget !== 'number' || size <= budget) return size
    const id = prompt?.id ?? 'default'
    if (this.#budgetReports.get(id) === size) return size
    this.#budgetReports.set(id, size)
    this.#logger?.warn?.('token-fish: prompt "' + id + '" renders ' + size + ' bytes, over its budget of ' + budget)
    return size
  }

  /**
   * The sources this deployment declares.
   * @returns {object[]} the sources, in declaration order.
   */
  sources() {
    return this.config().sources ?? []
  }

  /**
   * The names a template may use as regions, beyond the built-in four.
   * @returns {string[]} the declared source names.
   */
  sourceNames() {
    return this.sources().map(source => source.name)
  }

  /**
   * The declared sources whose content moves without anyone editing anything.
   *
   * These may exist — an inline note or a file someone else writes — but they may
   * not enter the system prompt: it is a cached prefix, and a line that moves on
   * its own voids it on every step it moves.
   * @returns {string[]} the names.
   */
  stepSourceNames() {
    return this.sources().filter(source => source.stability === 'step').map(source => source.name)
  }

  /**
   * Render the declared sources into the regions a template may name.
   * @param {string} root - the plugin data root a relative path resolves against.
   * @returns {{name: string, text: string}[]} the regions.
   */
  sourceTexts(root) {
    return sourceTexts({ root, sources: this.sources(), logger: this.#logger })
  }

  /**
   * Problems that stop a mount: a file source declared `missing: throw` and absent.
   * @param {string} root - the plugin data root.
   * @returns {string[]} one line per problem, empty when the sources are usable.
   */
  validate(root) {
    const problems = []
    for (const source of this.sources()) {
      if (source.kind !== 'file') continue
      if (readSource({ root, source }).present) continue
      const path = sourcePath({ root, source })
      if (source.missing === 'throw') problems.push('source.' + source.name + ': ' + path + ' is missing and the source declares missing: throw')
      else this.#logger?.warn?.('token-fish: source "' + source.name + '" is missing; the prompt will render it empty')
    }
    return problems
  }

  /**
   * The persona a deployment falls back to when neither the session nor a prompt
   * names one.
   * @returns {string} the persona id, `fish` when the document says nothing.
   */
  personaDefault() {
    return this.config().persona ?? FALLBACK_PERSONA
  }
}

/**
 * Register the prompt settings for one mount.
 * @param {import('@deepseek-ai/cordis').Context} ctx - the row's context.
 * @param {{root: string, logger?: object}} options - the plugin data root and its logger.
 * @returns {Prompting} the service, also reachable as `ctx.fishPrompt`.
 */
export function installPrompting(ctx, options) {
  return new Prompting(ctx, options)
}
