import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import z from '@deepseek-ai/schemastery'

export const FALLBACK_PERSONA = 'fish'

export const Config = z.object({
  defaultPersona: z
    .string()
    .default(FALLBACK_PERSONA)
    .description('Persona id a session uses until it chooses another.'),
  rules: z
    .object({
      directory: z
        .string()
        .default('')
        .description('Absolute rule directory; empty uses <data root>/rules.'),
    })
    .default({})
    .description('Long-term rule settings.'),
  skills: z
    .object({
      directory: z
        .string()
        .default('')
        .description('Absolute skill root; empty uses <data root>/skills. Project skills live under its projects/ subdirectory.'),
    })
    .default({})
    .description('Skill settings.'),
  tasks: z
    .object({
      directory: z
        .string()
        .default('')
        .description('Absolute task directory; empty uses <data root>/tasks.'),
    })
    .default({})
    .description('Task board settings.'),
  memory: z
    .object({
      directory: z
        .string()
        .default('')
        .description('Absolute memory directory; empty uses <data root>/memory.'),
    })
    .default({})
    .description('Long-term memory settings.'),
  knowledge: z
    .object({
      directory: z
        .string()
        .default('')
        .description('Absolute knowledge directory; empty uses <data root>/knowledge.'),
    })
    .default({})
    .description('Knowledge library settings.'),
  learning: z
    .object({
      directory: z
        .string()
        .default('')
        .description('Absolute learning directory; empty uses <data root>/learning. Holds the case ledger and the pending signals.'),
    })
    .default({})
    .description('Learning settings.'),
  autocommit: z
    .object({
      maxFileKB: z
        .number()
        .default(51200)
        .description('Largest file a snapshot takes, in kilobytes (51200 = 50 MB). A bigger file blocks the whole batch instead of being committed.'),
      maxFiles: z
        .number()
        .default(200)
        .description('Most paths one snapshot takes.'),
    })
    .default({})
    .description('Auto-commit settings for the data directory.'),
})

export function dataRoot(env = process.env) {
  const configured = env.DSH_HOME?.trim()
  const home = configured === undefined || configured.length === 0 ? join(homedir(), '.dsh') : configured
  return join(home, 'token-fish')
}

/**
 * Read the finished options, rejecting a configuration the module cannot honour.
 * @param {object} [config] - the validated plugin configuration.
 * @returns {{defaultPersona: string, root: string, rules: object, skills: object, tasks: object, memory: object, knowledge: object, learning: object}} the options.
 * @throws when a configured value is unusable.
 */
export function resolveOptions(config) {
  const defaultPersona = config?.defaultPersona ?? FALLBACK_PERSONA
  if (typeof defaultPersona !== 'string' || defaultPersona.length === 0) {
    throw new Error('token-fish: defaultPersona must be a non-empty string')
  }

  const rules = config?.rules ?? {}
  const configured = rules.directory ?? ''
  if (typeof configured !== 'string') {
    throw new Error('token-fish: rules.directory must be a string')
  }
  if (configured !== '' && !isAbsolute(configured)) {
    throw new Error('token-fish: rules.directory must be an absolute path')
  }

  const skills = config?.skills ?? {}
  const configuredSkills = skills.directory ?? ''
  if (typeof configuredSkills !== 'string') {
    throw new Error('token-fish: skills.directory must be a string')
  }
  if (configuredSkills !== '' && !isAbsolute(configuredSkills)) {
    throw new Error('token-fish: skills.directory must be an absolute path')
  }

  const tasks = config?.tasks ?? {}
  const configuredTasks = tasks.directory ?? ''
  if (typeof configuredTasks !== 'string') {
    throw new Error('token-fish: tasks.directory must be a string')
  }
  if (configuredTasks !== '' && !isAbsolute(configuredTasks)) {
    throw new Error('token-fish: tasks.directory must be an absolute path')
  }

  const memory = config?.memory ?? {}
  const configuredMemory = memory.directory ?? ''
  if (typeof configuredMemory !== 'string') {
    throw new Error('token-fish: memory.directory must be a string')
  }
  if (configuredMemory !== '' && !isAbsolute(configuredMemory)) {
    throw new Error('token-fish: memory.directory must be an absolute path')
  }

  const knowledge = config?.knowledge ?? {}
  const configuredKnowledge = knowledge.directory ?? ''
  if (typeof configuredKnowledge !== 'string') {
    throw new Error('token-fish: knowledge.directory must be a string')
  }
  if (configuredKnowledge !== '' && !isAbsolute(configuredKnowledge)) {
    throw new Error('token-fish: knowledge.directory must be an absolute path')
  }

  const learning = config?.learning ?? {}
  const configuredLearning = learning.directory ?? ''
  if (typeof configuredLearning !== 'string') {
    throw new Error('token-fish: learning.directory must be a string')
  }
  if (configuredLearning !== '' && !isAbsolute(configuredLearning)) {
    throw new Error('token-fish: learning.directory must be an absolute path')
  }

  const commitOptions = config?.autocommit ?? {}
  const maxFileKB = commitOptions.maxFileKB ?? 51200
  if (typeof maxFileKB !== 'number' || !Number.isFinite(maxFileKB) || maxFileKB < 1) {
    throw new Error('token-fish: autocommit.maxFileKB must be at least 1')
  }
  const maxFiles = commitOptions.maxFiles ?? 200
  if (typeof maxFiles !== 'number' || !Number.isInteger(maxFiles) || maxFiles < 1) {
    throw new Error('token-fish: autocommit.maxFiles must be a whole number')
  }
  const root = dataRoot()
  return {
    defaultPersona,
    root,
    rules: {
      directory: configured === '' ? join(root, 'rules') : configured,
    },
    skills: {
      directory: configuredSkills === '' ? join(root, 'skills') : configuredSkills,
    },
    tasks: {
      directory: configuredTasks === '' ? join(root, 'tasks') : configuredTasks,
    },
    memory: {
      directory: configuredMemory === '' ? join(root, 'memory') : configuredMemory,
    },
    knowledge: {
      directory: configuredKnowledge === '' ? join(root, 'knowledge') : configuredKnowledge,
    },
    learning: {
      directory: configuredLearning === '' ? join(root, 'learning') : configuredLearning,
    },
    autocommit: {
      maxFileKB,
      maxFiles,
    },
  }
}
