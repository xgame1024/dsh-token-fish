/**
 * The Markdown writer and section splitter every Markdown store in this plugin
 * shares.
 *
 * Writing stages the bytes beside the target and renames them into place, so a
 * reader always opens a whole file, and a crash leaves the target as it was.
 *
 * Splitting is the retrieval unit: a document is managed whole, but it is
 * searched, excerpted and injected one `## ` section at a time. A section is a
 * topic with its own heading; a document with zero second-level headings is one
 * untitled section, which keeps the splitter total rather than conditional.
 *
 * @module dsh-token-fish/share/markdown
 */

import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { serialize } from './frontmatter.js'

/** A second-level heading opens a section; a third-level one stays inside it. */
const SECTION_HEADING = /^##\s+(.+?)\s*#*\s*$/u

/**
 * Write one complete Markdown document: the fields in the given order, a blank
 * line, then the body.
 * @param {string} path - absolute file path.
 * @param {Iterable<[string, string | string[]]>} fields - frontmatter entries in write order.
 * @param {string} [body] - free Markdown body.
 * @throws when the directory or the file refuses the write.
 */
export function writeDocument(path, fields, body) {
  const text = serialize(fields, typeof body === 'string' ? body.trim() : '')
  mkdirSync(dirname(path), { recursive: true })
  const staging = path + '.' + process.pid + '.' + Date.now().toString(36) + '.tmp'
  try {
    writeFileSync(staging, text, 'utf8')
    renameSync(staging, path)
  } catch (error) {
    try {
      rmSync(staging, { force: true })
    } catch {
      // The staging file is best-effort cleanup; the original error is the one that matters.
    }
    throw error
  }
}

/**
 * Split one body into its second-level sections.
 * @param {string} body - the Markdown body below the frontmatter.
 * @returns {{title: string, text: string}[]} the sections in document order; the text before the first heading is a section with an empty title, and empty sections are dropped.
 */
export function splitSections(body) {
  const sections = []
  let title = ''
  let lines = []
  const flush = () => {
    const text = lines.join('\n').trim()
    if (text.length > 0) sections.push({ title, text })
    lines = []
  }
  for (const line of String(body ?? '').split('\n')) {
    const heading = SECTION_HEADING.exec(line.trim())
    if (heading === null) {
      lines.push(line)
      continue
    }
    flush()
    title = heading[1]
  }
  flush()
  return sections
}
