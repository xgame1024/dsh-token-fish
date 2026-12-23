import { toLosslessJson } from '../core/fs-utils.js'
import { deriveRepoId, toFileUrl } from '../core/paths.js'
import { getMemory, searchMemories } from '../memory/search.js'
import { saveMemory } from '../memory/store.js'

function resolveRepoId(exec, sessionStates, scopeOf) {
  const scope = exec?.agent?.ctx ? scopeOf?.(exec.agent.ctx) : null
  const state = sessionStates.resolve(scope, exec?.agent)
  return state?.repoId || deriveRepoId(exec?.agent?.session?.header?.cwd || process.cwd())
}

export function createMemoryTool({
  dataRoot,
  configManager,
  sessionStates,
  gitSnapshot,
  scopeOf,
}) {
  return {
    name: 'memory',
    description:
      'Manage persistent memories (project/global/user): action="search" (section-level weighted search), "get" (read full doc or one `## ` section), or "save" (root session only, enforces secret redline).',
    parameters: {
      action: {
        type: 'string',
        enum: ['search', 'get', 'save'],
        required: true,
        description: 'Operation: search | get | save.',
      },
      query: { type: 'string', description: 'Search query (required for action="search").' },
      id: { type: 'string', description: 'Memory slug ID (for action="get" or updating in action="save").' },
      path: { type: 'string', description: 'Absolute file path (for action="get").' },
      section: { type: 'string', description: 'Optional `## ` section heading to extract (for action="get").' },
      title: { type: 'string', description: 'Concise memory title (required for action="save").' },
      content: { type: 'string', description: 'Markdown body with `## ` headings (required for action="save").' },
      kind: {
        type: 'string',
        enum: ['profile', 'fact', 'reference'],
        description: 'Category: profile | fact | reference (optional filter for search; required for save).',
      },
      scope: {
        type: 'string',
        enum: ['all', 'project', 'global', 'user'],
        description: 'Scope (default: "all" for search, "project" for save).',
      },
      source: {
        type: 'string',
        enum: ['user-stated', 'verified', 'doc', 'inferred'],
        description: 'Provenance for action="save" (default: "inferred").',
      },
      tags: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional keywords/tags (for action="save").',
      },
      limit: { type: 'number', description: 'Max search results (default: 5, max: 20).' },
    },
    output: {
      schema: { type: 'json', description: 'Action-specific memory result payload.' },
      render(args, value) {
        const action = args?.action || value?.action
        if (action === 'search') {
          const hits = Array.isArray(value) ? value : value?.hits
          if (!Array.isArray(hits) || hits.length === 0) {
            return [{ type: 'text', text: `No memories matched query "${args?.query || ''}".` }]
          }
          const lines = hits.map((hit, idx) => {
            const tags = hit.tags?.length ? ` tags=[${hit.tags.join(', ')}]` : ''
            return [
              `${idx + 1}. **${hit.title}** — \`## ${hit.section}\` (${hit.scope}/${hit.kind}, score=${hit.score}${tags})`,
              `   File: [${hit.id}.md](${toFileUrl(hit.path)})`,
              `   Excerpt: ${hit.excerpt}`,
            ].join('\n')
          })
          return [{ type: 'text', text: lines.join('\n\n') }]
        }

        if (action === 'get') {
          if (!value?.ok) {
            return [{ type: 'text', text: `Error: ${value?.error || 'memory get failed'}` }]
          }
          const header = value.section
            ? `Memory section \`## ${value.section}\` (${value.path}):`
            : `Memory document (${value.path}):`
          return [{ type: 'text', text: `${header}\n\n${value.content}` }]
        }

        if (action === 'save') {
          if (!value?.ok) {
            return [{ type: 'text', text: `Error: ${value?.error || 'memory save failed'}` }]
          }
          const verb = value.updated ? 'Updated' : 'Saved'
          const lines = [
            `${verb} memory \`${value.id}\` (${value.scope}/${value.kind}, source=${value.source})`,
            `Path: [${value.id}.md](${toFileUrl(value.path)}) (\`${value.path}\`)`,
          ]
          if (value.similar?.length) {
            lines.push('\nSimilar existing memories (consider merging if overlapping):')
            for (const sim of value.similar) {
              lines.push(`- **${sim.title}** (${sim.scope}, score=${sim.score}) → \`${sim.path}\``)
            }
          }
          return [{ type: 'text', text: lines.join('\n') }]
        }

        return [{ type: 'text', text: `Error: ${value?.error || `Unknown memory action "${action || ''}"`}` }]
      },
    },
    execute(args = {}, exec = {}) {
      const action = String(args.action || '').trim().toLowerCase()

      if (action === 'search') {
        const repoId = resolveRepoId(exec, sessionStates, scopeOf)
        return toLosslessJson(searchMemories({
          dataRoot,
          repoId,
          query: args.query,
          scope: args.scope || 'all',
          kind: args.kind,
          limit: args.limit,
        }))
      }

      if (action === 'get') {
        const repoId = resolveRepoId(exec, sessionStates, scopeOf)
        const getScope = args.scope && args.scope !== 'all' ? args.scope : undefined
        return toLosslessJson(getMemory({
          dataRoot,
          repoId,
          filePath: args.path,
          id: args.id,
          scope: getScope,
          section: args.section,
        }))
      }

      if (action === 'save') {
        const scope = exec?.agent?.ctx ? scopeOf?.(exec.agent.ctx) : null
        const state = sessionStates.resolve(scope, exec?.agent)
        if (!state) {
          return {
            ok: false,
            error: 'Refused memory(action="save"): unable to verify session context.',
          }
        }
        if (state.isSubagent) {
          return {
            ok: false,
            error: `Subagents are not permitted to call memory(action="save") (writes under <dataRoot> are restricted to ${state.scratchDir}).`,
          }
        }
        if (!args.title || !args.content || !args.kind) {
          return {
            ok: false,
            error: 'memory(action="save") requires title, content, and kind (profile|fact|reference).',
          }
        }
        const saveScope = args.scope && args.scope !== 'all' ? args.scope : 'project'
        const repoId = state?.repoId || deriveRepoId(exec?.agent?.session?.header?.cwd || process.cwd())
        const config = configManager.getConfig()
        const res = saveMemory({
          dataRoot,
          repoId,
          title: args.title,
          content: args.content,
          kind: args.kind,
          scope: saveScope,
          source: args.source || 'inferred',
          tags: args.tags || [],
          id: args.id,
          extraSecretPatterns: config.extraSecretPatterns,
        })
        if (res.ok) {
          gitSnapshot?.enqueue?.('memory_save')
        }
        return toLosslessJson(res)
      }

      return {
        ok: false,
        error: `Invalid action "${args.action || ''}". Expected "search", "get", or "save".`,
      }
    },
  }
}

export function createMemoryTools(deps) {
  return [createMemoryTool(deps)]
}
