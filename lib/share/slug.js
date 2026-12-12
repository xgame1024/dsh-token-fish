/**
 * The one place a display title becomes a file-name-safe id.
 *
 * Memory, knowledge and skill all address a document by a lowercase slug, and a
 * Chinese title is non-ASCII throughout. The derivation therefore returns an
 * empty string instead of inventing one: the caller decides whether an empty slug
 * is a timestamp id or a refusal, because that choice differs per module.
 *
 * @module dsh-token-fish/share/slug
 */

import { normalizeText } from './search.js'

/** Longest slug kept; longer titles are cut rather than hashed. */
const MAX_LENGTH = 48

/** Characters a slug may keep, after everything else becomes a dash. */
const KEEP = /[a-z0-9._-]+/gu

/**
 * Derive a slug from one title.
 * @param {string} text - the text to derive from.
 * @returns {string} the slug, empty when the text is entirely non-ASCII.
 */
export function slugOf(text) {
  const slug = normalizeText(text)
    .replace(/[^a-z0-9._-]+/gu, '-')
    .replace(/^[-._]+|[-._]+$/gu, '')
    .slice(0, MAX_LENGTH)
  return KEEP.test(slug) ? slug : ''
}

/**
 * Derive a slug, falling back to a timestamp id when the title is non-ASCII.
 * @param {string} text - the text to derive from.
 * @returns {string} the slug, or `note-<time>`.
 */
export function slugOrTimestamp(text) {
  const slug = slugOf(text)
  return slug.length === 0 ? 'note-' + Date.now().toString(36) : slug
}
