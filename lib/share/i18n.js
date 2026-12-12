/**
 * The languages this preset reads its documents in, and the one it answers in.
 *
 * Two settings with two jobs, and neither is a translation of the other. `language`
 * says which edition of a rule or a persona document is read; it is fixed to
 * English, because a prompt is text a deployment edits and one edition is what a
 * deployment can keep true. `responseLanguage` says which language the agent
 * answers the user in; that one is a product decision and stays configurable.
 *
 * Reading is total by design. The section is registered `complete`, so a throw
 * here would fail the whole model step: an unknown code falls back to the default
 * rather than becoming an error the user has to trace back to a config line.
 *
 * @module dsh-token-fish/share/i18n
 */

/** The language prompt documents are read in. */
export const LANGUAGES = ['en']

/** What the prompt is written in when nothing says otherwise. */
export const DEFAULT_LANGUAGE = 'en'

/** Languages the agent may answer in. */
export const RESPONSE_LANGUAGES = ['zh', 'en']

/**
 * Read one language code, falling back to the only one there is.
 * @param {unknown} value - the configured or stored value.
 * @returns {string} `en`.
 */
export function normalizeLanguage(value) {
  return DEFAULT_LANGUAGE
}

/**
 * Read one response-language setting, falling back to the default.
 * @param {unknown} value - the configured value.
 * @returns {string} one of {@link RESPONSE_LANGUAGES}.
 */
export function normalizeResponseLanguage(value) {
  const flat = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return RESPONSE_LANGUAGES.includes(flat) ? flat : 'zh'
}
