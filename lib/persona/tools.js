import { defineTool } from '@deepseek-ai/dsh-tools'

const TOOL_NAME = 'token_fish_persona'

const ACTIONS = ['current', 'list', 'get', 'use', 'create', 'update', 'delete']

const OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string' },
    session: { type: 'string' },
    persona: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string' },
        name: { type: 'string' },
        builtin: { type: 'boolean' },
        text: { type: 'string' },
      },
    },
    personas: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          builtin: { type: 'boolean' },
        },
      },
    },
  },
}

/**
 * Describe one persona on a single line.
 * @param {{id: string, name: string, builtin: boolean}} persona - persona summary.
 * @returns {string} the line.
 */
function describe(persona) {
  return `${persona.id} · ${persona.name}${persona.builtin ? ' (built in)' : ''}`
}

/**
 * Turn one result into the text the model reads.
 * @param {unknown} _args - validated arguments, unused by this projection.
 * @param {{action: string, session?: string, persona?: object, personas?: object[]}} value - canonical result.
 * @returns {import('@deepseek-ai/dsh-llm').ContentBlock[]} model-facing content.
 */
function render(_args, value) {
  if (Array.isArray(value.personas)) {
    const lines = value.personas.length === 0
      ? ['no personas are available']
      : value.personas.map(persona => `- ${describe(persona)}`)
    return [{ type: 'text', text: `personas (${value.personas.length}):\n${lines.join('\n')}` }]
  }
  const persona = value.persona
  if (persona === undefined) return [{ type: 'text', text: `${value.action}: done` }]
  if (value.action === 'get' && typeof persona.text === 'string') {
    return [{ type: 'text', text: `${describe(persona)}\n\n${persona.text}` }]
  }
  const where = value.session === undefined ? '' : ` in session ${value.session}`
  return [{ type: 'text', text: `${value.action}: ${describe(persona)}${where}` }]
}

/**
 * Read the session a call runs in.
 * @param {import('@deepseek-ai/dsh-tools').ToolRunContext} exec - execution context.
 * @returns {string | undefined} the session id, when the call has an agent.
 */
function sessionOf(exec) {
  const id = exec?.agent?.session?.id
  return id === undefined ? undefined : String(id)
}

/**
 * Read the session a call runs in, or fail: every session-scoped action needs one.
 * @param {import('@deepseek-ai/dsh-tools').ToolRunContext} exec - execution context.
 * @returns {string} the session id.
 */
function requireSession(exec) {
  const session = sessionOf(exec)
  if (session === undefined) throw new Error(`${TOOL_NAME} needs a session; this call has no agent`)
  return session
}

/**
 * Register the persona tool in the calling context's scope.
 * @param {import('@deepseek-ai/cordis').Context} ctx - context owning the tools registry.
 * @param {import('./service.js').PersonaService} service - persona source.
 * @returns {() => void} the registration disposer.
 */
export function registerPersonaTool(ctx, service, prompting) {
  return ctx.tools.register(defineTool({
    name: TOOL_NAME,
    description:
      'Read and change the personas available to this session. ' +
      'current shows the persona this session uses; list shows every persona; get returns one persona\'s full text; ' +
      'use points THIS session at a persona, effective from the next model step and without affecting any other session; ' +
      'create, update and delete manage the user\'s own personas in the user directory — personas shipped with the plugin are read-only, and updating one writes a user copy that shadows it. ' +
      'A persona id is the file name without the .md suffix: lowercase letters, digits, ".", "_" or "-".',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ACTIONS,
        description: 'current | list | get | use | create | update | delete',
      },
      id: {
        type: 'string',
        description: 'Persona id; required by every action except current and list.',
      },
      text: {
        type: 'string',
        description: 'Full persona body, starting with a "# name" heading; required by create and update.',
      },
    },
    output: { schema: OUTPUT, render },
    async execute(args, exec) {
      service.remember(exec?.agent)
      const session = sessionOf(exec)
      const withSession = session === undefined ? {} : { session }
      if (args.action !== 'current' && args.action !== 'list' && (typeof args.id !== 'string' || args.id.length === 0)) {
        throw new Error(`action="${args.action}" needs an id`)
      }
      switch (args.action) {
        case 'list':
          return { action: args.action, personas: service.list(), ...withSession }
        case 'get':
          return { action: args.action, persona: service.get(args.id), ...withSession }
        case 'current':
          return { action: args.action, persona: service.current(requireSession(exec), prompting?.personaDefault()), ...withSession }
        case 'use':
          return { action: args.action, persona: service.use(requireSession(exec), args.id, exec?.agent?.session), ...withSession }
        case 'create':
          return { action: args.action, persona: service.create(args.id, args.text, exec?.agent?.session), ...withSession }
        case 'update':
          return { action: args.action, persona: service.update(args.id, args.text, exec?.agent?.session), ...withSession }
        case 'delete':
          return { action: args.action, persona: service.remove(args.id, exec?.agent?.session), ...withSession }
        default:
          throw new Error(`action "${String(args.action)}" is not supported; use ${ACTIONS.join(' | ')}`)
      }
    },
  }))
}
