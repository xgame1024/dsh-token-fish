import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import z from '@deepseek-ai/schemastery'

import { DEFAULT_PRODUCT_SEGMENTS, DEFAULT_TMP_PATTERNS, DEFAULT_TMP_TOOLS } from './gate/index.js'

export const FALLBACK_PERSONA = 'fish'

export const Config = z.object({
  gate: z
    .object({
      enabled: z
        .boolean()
        .default(true)
        .description('Hold a write-side git command (git commit, git push) behind the approval prompt instead of trusting the model to ask.'),
      tools: z
        .array(z.string())
        .default(['pwsh', 'bash', 'terminal_send'])
        .description('Tools whose string arguments are commands; the gate inspects their calls.'),
      subcommands: z
        .array(z.string())
        .default(['commit', 'push', 'reset', 'clean', 'restore', 'checkout', 'stash', 'branch', 'revert', 'rebase', 'merge', 'cherry-pick', 'filter-branch'])
        .description('git subcommands the gate watches. Each is held only in the forms that lose work or rewrite history (git reset --hard, git clean -f, git checkout -- <path>, git stash drop, ...), so the read-only and unstage forms still run.'),
      tmp: z
        .object({
          enabled: z
            .boolean()
            .default(true)
            .description('Hold a draft that would land in the product tree, and hold a delete inside the tmp directory.'),
          root: z
            .string()
            .default('.fish')
            .description('Tmp directory, relative to the workspace root.'),
          tools: z
            .array(z.string())
            .default(DEFAULT_TMP_TOOLS)
            .description('Tools whose calls are inspected for a destination.'),
          patterns: z
            .array(z.string())
            .default(DEFAULT_TMP_PATTERNS)
            .description('File-name globs that mark a draft. A match is held only outside the tmp directory and outside a product tree.'),
          productSegments: z
            .array(z.string())
            .default(DEFAULT_PRODUCT_SEGMENTS)
            .description('Directory names that mark a product tree; a draft-looking name below one is a source file and is left alone.'),
          mode: z
            .string()
            .default('ask')
            .description('How a held write answers: ask the user, or deny the call with the tmp path in the reason.'),
          guardDelete: z
            .boolean()
            .default(true)
            .description('Hold a delete whose target is inside the tmp directory: it is not in git and cannot be restored.'),
          report: z
            .boolean()
            .default(true)
            .description('Register the tmp_report tool: the tmp directories and the stray drafts at the workspace root, read when the model asks for them instead of being re-emitted into every step context.'),
        })
        .default({})
        .description('Tmp-directory gate settings.'),
    })
    .default({})
    .description('Git approval gate settings.'),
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
 * Read the finished options, rejecting a configuration outside module support.
 * @param {object} [config] - the validated plugin configuration.
 * @returns {{language: string, root: string, rules: object, skills: object, tasks: object, memory: object, knowledge: object, learning: object, autocommit: object, gate: object, tmp: object}} the options.
 * @throws when a configured value is unusable.
 */
export function resolveOptions(config) {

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

  const gateOptions = config?.gate ?? {}
  const gateEnabled = gateOptions.enabled ?? true
  if (typeof gateEnabled !== 'boolean') {
    throw new Error('token-fish: gate.enabled must be a boolean')
  }
  const gateTools = gateOptions.tools ?? ['pwsh', 'bash', 'terminal_send']
  if (Array.isArray(gateTools) === false || gateTools.some(entry => typeof entry !== 'string' || entry.trim() === '')) {
    throw new Error('token-fish: gate.tools must be a list of tool names')
  }
  const gateSubcommands = gateOptions.subcommands ?? ['commit', 'push', 'reset', 'clean', 'restore', 'checkout', 'stash', 'branch', 'revert', 'rebase', 'merge', 'cherry-pick', 'filter-branch']
  if (Array.isArray(gateSubcommands) === false || gateSubcommands.some(entry => typeof entry !== 'string' || entry.trim() === '')) {
    throw new Error('token-fish: gate.subcommands must be a list of git subcommands')
  }

  const tmpOptions = gateOptions.tmp ?? {}
  const tmpEnabled = tmpOptions.enabled ?? true
  if (typeof tmpEnabled !== 'boolean') {
    throw new Error('token-fish: gate.tmp.enabled must be a boolean')
  }
  const tmpRoot = tmpOptions.root ?? '.fish'
  if (typeof tmpRoot !== 'string' || tmpRoot.trim() === '') {
    throw new Error('token-fish: gate.tmp.root must be a non-empty relative directory')
  }
  if (isAbsolute(tmpRoot)) {
    throw new Error('token-fish: gate.tmp.root must be relative to the workspace root')
  }
  const tmpTools = tmpOptions.tools ?? DEFAULT_TMP_TOOLS
  if (Array.isArray(tmpTools) === false || tmpTools.some(entry => typeof entry !== 'string' || entry.trim() === '')) {
    throw new Error('token-fish: gate.tmp.tools must be a list of tool names')
  }
  const tmpPatterns = tmpOptions.patterns ?? DEFAULT_TMP_PATTERNS
  if (Array.isArray(tmpPatterns) === false || tmpPatterns.some(entry => typeof entry !== 'string' || entry.trim() === '')) {
    throw new Error('token-fish: gate.tmp.patterns must be a list of file-name globs')
  }
  const productSegments = tmpOptions.productSegments ?? DEFAULT_PRODUCT_SEGMENTS
  if (Array.isArray(productSegments) === false || productSegments.some(entry => typeof entry !== 'string' || entry.trim() === '')) {
    throw new Error('token-fish: gate.tmp.productSegments must be a list of directory names')
  }
  const tmpMode = tmpOptions.mode ?? 'ask'
  if (tmpMode !== 'ask' && tmpMode !== 'deny') {
    throw new Error('token-fish: gate.tmp.mode must be ask or deny')
  }
  const guardDelete = tmpOptions.guardDelete ?? true
  if (typeof guardDelete !== 'boolean') {
    throw new Error('token-fish: gate.tmp.guardDelete must be a boolean')
  }
  const tmpReporter = tmpOptions.report ?? true
  if (typeof tmpReporter !== 'boolean') {
    throw new Error('token-fish: gate.tmp.report must be a boolean')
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
    gate: {
      enabled: gateEnabled,
      tools: gateTools.map(entry => entry.trim()),
      subcommands: gateSubcommands.map(entry => entry.trim()),
    },
    tmp: {
      enabled: tmpEnabled,
      root: tmpRoot.trim(),
      tools: tmpTools.map(entry => entry.trim()),
      patterns: tmpPatterns.map(entry => entry.trim()),
      productSegments: productSegments.map(entry => entry.trim()),
      mode: tmpMode,
      guardDelete,
      report: tmpReporter,
    },
  }
}
