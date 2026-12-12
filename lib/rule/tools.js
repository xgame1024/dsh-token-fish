/**
 * Model-facing rule tools: create, update, get, list, delete and publish over
 * the rule service.
 *
 * Each tool states its own admission rule where it applies — what to store, what
 * to carry out for the current task, and what to confirm with the user first —
 * because that is the text the model reads when it decides to call it. A write
 * reports the rules it looks like, so a near-duplicate is noticed while it is
 * cheap, and a list reports the files the library set aside.
 *
 * @module dsh-token-fish/rule/tools
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { CODES, FIELDS, RuleError, WRITABLE, layerOf } from './store.js'

/** Rule name parameter, shared by the tools that address one rule. */
const NAME = {
  type: 'string',
  required: true,
  description: 'The rule name: a short ASCII slug such as "memory-usage" or "task-policy". It is also the name of the rule file.',
}

/** Rename parameter, for the one call that may change the name itself. */
const NEWNAME = {
  type: 'string',
  description: 'A new rule name, only when the subject itself changes. The stored file moves to the new name; leave it out to keep the current one.',
}

/** Rule body parameter. */
const CONTENT = {
  type: 'string',
  description: 'Rule body in Markdown, in the words the agent should follow. It replaces the stored body as a whole.',
}

/**
 * Folder parameter: where the file is filed, which is not part of what the rule is.
 *
 * A rule is identified by its name alone, so the folder groups files for whoever
 * keeps the library; it never makes two rules of one name, and it never changes a
 * rule's layer or precedence.
 */
const DIRECTORY = {
  type: 'string',
  description: 'Folder below the layer directory to file the rule in, such as "safety" or "team/safety". It only decides where the file sits: the name stays unique across the layer and the layer still decides precedence. Omit to file it at the layer root; "" moves it back to the root.',
}

/** Confirmation parameter, for the calls that publish a candidate. */
const CONFIRM = {
  type: 'boolean',
  required: true,
  description: 'Must be true, and only after the user agreed to keep this candidate.',
}

/** Layer parameter for a write. */
const SCOPE = {
  type: 'string',
  enum: WRITABLE,
  description: 'Layer to write: "user" applies to every session and is the default; "project" applies to this working directory only.',
}

/**
 * Render one failure as a single line safe for a log.
 * @param {unknown} error - thrown value.
 * @returns {string} its message.
 */
function message(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Project one rule onto the shape a tool returns. The body travels only when the
 * tool actually needs it: a list or a look-alike report is an index, and the body
 * is fetched by `rule_get`.
 * @param {object} rule - a rule from the service.
 * @param {{content?: boolean}} [options] - whether to carry the body.
 * @returns {object} the scope, the declared fields, and the body when asked for.
 */
function viewOf(rule, { content = true } = {}) {
  const view = { scope: rule.scope }
  for (const field of FIELDS) view[field.key] = rule[field.key]
  if (content && typeof rule.content === 'string') view.content = rule.content
  return view
}

/**
 * Render one field's JSON schema shape from its declaration.
 *
 * A list is an array of strings and a choice is a string limited to its declared
 * keys, so the model sees the allowed values instead of learning them from a
 * rejected call.
 * @param {object} field - the field declaration.
 * @returns {object} the `type` and, where the type needs one, the `items` or `enum`.
 */
function shapeOf(field) {
  if (field.type === 'boolean') return { type: 'boolean' }
  if (field.type === 'list') return { type: 'array', items: { type: 'string' } }
  if (field.type === 'choice') return { type: 'string', enum: [...field.choices] }
  return { type: 'string' }
}

/**
 * Declare the writable fields as parameters.
 * @param {'required' | 'none'} mode - which fields must be present: the required ones alone, or all of them.
 * @returns {object} the parameter declarations.
 */
function fieldParameters(mode) {
  const parameters = {}
  for (const field of FIELDS) {
    parameters[field.key] = {
      ...shapeOf(field),
      ...(mode === 'required' && field.required === true ? { required: true } : {}),
      description: field.description,
    }
  }
  return parameters
}

/**
 * Declare the fields of a returned rule.
 * @returns {object} the object-schema properties.
 */
function fieldProperties() {
  const properties = { scope: { type: 'string' } }
  for (const field of FIELDS) properties[field.key] = shapeOf(field)
  properties.content = { type: 'string' }
  return properties
}

/** One rule as the tools return it. */
const RULE = { type: 'object', additionalProperties: false, properties: fieldProperties() }

/** The result of a write: the stored rule and the rules it looks like. */
const WRITE_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    rule: RULE,
    similar: { type: 'array', items: RULE },
    path: { type: 'string' },
  },
}

/** The result of reading or deleting one rule. */
const RULE_OUTPUT = { type: 'object', additionalProperties: false, properties: { rule: RULE } }

/** The result of listing: the entries, the total, and what the library left out. */
const LIST_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    rules: { type: 'array', items: RULE },
    total: { type: 'number' },
    skipped: { type: 'number' },
    problems: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: { path: { type: 'string' }, reason: { type: 'string' } },
      },
    },
  },
}

/**
 * The layer label one rule is shown under.
 * @param {string} scope - the rule's layer.
 * @returns {string} its label.
 */
function labelOf(scope) {
  return layerOf(scope)?.label ?? scope
}

/**
 * Render one rule as its index lines, carrying the layer label.
 * @param {object} rule - a rule from the service.
 * @param {object} service - the rule service, which phrases an entry.
 * @returns {string[]} the lines.
 */
function describe(rule, service) {
  return service.renderOne(rule)
}

/**
 * Render the rules a write looks like.
 * @param {object[]} rules - the look-alikes.
 * @param {object} service - the rule service, which phrases an entry.
 * @returns {string[]} the lines, empty for an empty rule list.
 */
function lookAlikes(rules, service) {
  if (!Array.isArray(rules) || rules.length === 0) return []
  return ['similar rules (' + rules.length + '); update one of them instead of keeping two:', ...rules.flatMap(rule => describe(rule, service))]
}

/**
 * Render one write result.
 * @param {string} verb - `created` or `updated`.
 * @param {object} service - the rule service, which phrases an entry.
 * @returns {(args: object, value: object) => import('@deepseek-ai/dsh-llm').ContentBlock[]} the renderer.
 */
function renderWrite(verb, service) {
  return (_args, value) => [{
    type: 'text',
    text: [
      verb + ' the ' + labelOf(value.rule.scope) + ' rule "' + value.rule.name + '"'
        + (typeof value.path === 'string' && value.path.length > 0 ? ' at ' + value.path : ''),
      ...lookAlikes(value.similar, service),
    ].join('\n'),
  }]
}

/**
 * Render one rule read: the entry lines, then its body.
 * @param {object} _args - validated arguments, unused by this projection.
 * @param {{rule: object}} value - canonical result.
 * @param {object} service - the rule service, which phrases an entry.
 * @returns {import('@deepseek-ai/dsh-llm').ContentBlock[]} model-facing content.
 */
function renderGet(_args, value, service) {
  const rule = value.rule
  const blocks = [describe(rule, service).join('\n')]
  blocks.push(typeof rule.content === 'string' && rule.content.length > 0 ? rule.content : '(no body; its name, triggers and enforcement are the whole rule)')
  return [{ type: 'text', text: blocks.join('\n\n') }]
}

/**
 * Render one list result, including the files the library set aside.
 * @param {object} args - validated arguments.
 * @param {{rules: object[], total: number, skipped: number}} value - canonical result.
 * @param {object} service - the rule service, which phrases an entry.
 * @returns {import('@deepseek-ai/dsh-llm').ContentBlock[]} model-facing content.
 */
function renderList(args, value, service) {
  const heading = value.total === value.rules.length
    ? 'rules (' + value.total + ')'
    : 'rules (' + value.rules.length + ' of ' + value.total + ')'
  const body = value.rules.length === 0
    ? (typeof args?.query === 'string' && args.query.length > 0 ? 'no rule matches "' + args.query + '"' : 'no rules apply here')
    : value.rules.flatMap(rule => describe(rule, service)).join('\n')
  const lines = [heading + ':\n' + body]
  if (value.skipped > 0) {
    lines.push('Warning: ' + value.skipped + ' rule file' + (value.skipped === 1 ? '' : 's') + ' could not be read; run rule_list to inspect.')
  }
  return [{ type: 'text', text: lines.join('\n\n') }]
}

/**
 * Render one publication.
 * @param {object} _args - validated arguments, unused by this projection.
 * @param {{rule: object, similar?: object[]}} value - canonical result.
 * @returns {import('@deepseek-ai/dsh-llm').ContentBlock[]} model-facing content.
 */
function renderPublish(_args, value, service) {
  return [{
    type: 'text',
    text: [
      'published the ' + labelOf(value.rule.scope) + ' rule "' + value.rule.name + '"'
        + (typeof value.path === 'string' && value.path.length > 0 ? ' at ' + value.path : ''),
      ...lookAlikes(value.similar, service),
    ].join('\n'),
  }]
}

/**
 * Render one deletion.
 * @param {object} _args - validated arguments, unused by this projection.
 * @param {{rule: object}} value - canonical result.
 * @returns {import('@deepseek-ai/dsh-llm').ContentBlock[]} model-facing content.
 */
function renderDelete(_args, value) {
  return [{ type: 'text', text: 'deleted the ' + labelOf(value.rule.scope) + ' rule "' + value.rule.name + '"' }]
}

/**
 * Read the session a call runs in.
 * @param {import('@deepseek-ai/dsh-tools').ToolRunContext} exec - execution context.
 * @returns {string | undefined} the session id, when the call has an agent.
 */
function sessionOf(exec) {
  const id = exec?.agent?.session?.id
  return id === undefined || id === null ? undefined : String(id)
}

/**
 * Wrap one tool body with the failure log: a disk problem is a warning, any
 * other refusal is ordinary information, and every failure is recorded because a
 * repeated refusal is a signal about the tool description itself.
 * @param {string} name - the tool name.
 * @param {{warn?: (message: string) => void, info?: (message: string) => void} | undefined} logger - the logger.
 * @param {(args: object, exec: object) => object | Promise<object>} run - the tool body.
 * @returns {(args: object, exec: object) => Promise<object>} the guarded body.
 */
function guarded(name, logger, run) {
  return async (args, exec) => {
    try {
      return await run(args, exec)
    } catch (error) {
      const line = 'token-fish: ' + name + ' failed: ' + message(error)
      if (error instanceof RuleError && error.code === CODES.io) logger?.warn?.(line)
      else logger?.info?.(line)
      throw error
    }
  }
}

/**
 * Register the rule tools in the calling context's scope.
 * @param {import('@deepseek-ai/cordis').Context} ctx - context owning the tools registry.
 * @param {import('./service.js').RuleService} service - rule source.
 * @param {{warn?: (message: string) => void, info?: (message: string) => void}} [logger] - logger for failed calls.
 * @returns {() => void} the registration disposer.
 */
export function registerRuleTools(ctx, service, logger) {
  const disposers = [
    ctx.tools.register(defineTool({
      name: 'rule_create',
      description:
        'Create a rule: a lasting instruction the agent follows in later steps and sessions. ' +
        'Create one when the user states a long-term requirement or a standing preference. ' +
        'Carry out a one-off instruction for the current task instead of storing it, and confirm an inferred preference with the user before storing it. ' +
        'List the rules first: one that already covers the same ground is better updated than duplicated, and a rule shipped with the plugin is replaced by a user rule with the same name. ' +
        'The write reports the rules it looks like.',
      parameters: { ...fieldParameters('required'), content: CONTENT, scope: SCOPE, directory: DIRECTORY },
      output: { schema: WRITE_OUTPUT, render: (args, value) => renderWrite('created', service)(args, value) },
      execute: guarded('rule_create', logger, (args, exec) => {
        service.remember(exec?.agent)
        const result = service.create(args, sessionOf(exec))
        return { rule: viewOf(result.rule), similar: result.similar.map(rule => viewOf(rule, { content: false })), path: result.relativePath }
      }),
    })),
    ctx.tools.register(defineTool({
      name: 'rule_update',
      description:
        'Change a rule by name. Read the rule first. ' +
        '"content" replaces the whole body, and a field left out keeps its current value. ' +
        '"newName" changes the rule name itself, which is also its file name. ' +
        'A rule that only exists in the plugin layer is rewritten as a user rule with the same name, which then replaces it.',
      parameters: { ...fieldParameters('none'), name: NAME, newName: NEWNAME, content: CONTENT, directory: DIRECTORY },
      output: { schema: WRITE_OUTPUT, render: (args, value) => renderWrite('updated', service)(args, value) },
      execute: guarded('rule_update', logger, (args, exec) => {
        service.remember(exec?.agent)
        const result = service.update(args.name, args, sessionOf(exec))
        return { rule: viewOf(result.rule), similar: result.similar.map(rule => viewOf(rule, { content: false })), path: result.relativePath }
      }),
    })),
    ctx.tools.register(defineTool({
      name: 'rule_get',
      description: 'Read one rule: its name, its triggers, its enforcement mode and its body. Read a rule before acting on it.',
      parameters: { name: NAME },
      output: { schema: RULE_OUTPUT, render: (args, value) => renderGet(args, value, service) },
      execute: guarded('rule_get', logger, (args, exec) => {
        service.remember(exec?.agent)
        return { rule: viewOf(service.get(args.name, sessionOf(exec))) }
      }),
    })),
    ctx.tools.register(defineTool({
      name: 'rule_list',
      description: 'List the rules that apply to this session, one entry per name. "query" matches name, triggers, enforcement and body.',
      parameters: {
        query: { type: 'string', description: 'Text to look for in a rule\'s name, triggers, enforcement or body.' },
        scope: { type: 'string', enum: ['plugin', 'user', 'project', 'pool'], description: 'Show one layer only; "pool" shows the candidates that wait for a decision.' },
        limit: { type: 'integer', description: 'How many entries to return; omit to return every one.' },
      },
      output: { schema: LIST_OUTPUT, render: (args, value) => renderList(args, value, service) },
      execute: guarded('rule_list', logger, (args, exec) => {
        service.remember(exec?.agent)
        const result = service.list(args, sessionOf(exec))
        return {
          rules: result.rules.map(rule => viewOf(rule, { content: false })),
          total: result.total,
          skipped: result.skipped,
          problems: result.problems,
        }
      }),
    })),
    ctx.tools.register(defineTool({
      name: 'rule_delete',
      description: 'Delete a rule by name, when the user asks to remove it. A rule shipped with the plugin can only be replaced, not deleted.',
      parameters: { name: NAME },
      output: { schema: RULE_OUTPUT, render: renderDelete },
      execute: guarded('rule_delete', logger, (args, exec) => {
        service.remember(exec?.agent)
        return { rule: viewOf(service.remove(args.name, sessionOf(exec)).rule) }
      }),
    })),
    ctx.tools.register(defineTool({
      name: 'rule_publish',
      description:
        'Move one rule candidate out of the pool into the user or project layer, where it starts applying in later steps. ' +
        'The file moves, not copies, and the layer\'s index picks it up on the next step. ' +
        'Ask the user first, then pass confirm: true. Publishing over an existing rule name is refused — use rule_update to change that rule.',
      parameters: { name: NAME, scope: SCOPE, confirm: CONFIRM, directory: DIRECTORY },
      output: { schema: RULE_OUTPUT, render: (args, value) => renderPublish(args, value, service) },
      execute: guarded('rule_publish', logger, (args, exec) => {
        service.remember(exec?.agent)
        const result = service.publish(args.name, args, sessionOf(exec))
        return { rule: viewOf(result.rule), similar: result.similar.map(rule => viewOf(rule, { content: false })), path: result.relativePath }
      }),
    })),
  ]
  return () => {
    for (const dispose of disposers) dispose()
  }
}
