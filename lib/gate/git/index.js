/**
 * The git gate (lib/gate/git/index.js): everything the git-flow skill asks of a
 * write, enforced where the tool registry can see it instead of trusted to the
 * model's memory.
 *
 * The module decides; reading the command line is share/shell.js's job. The
 * shape of a command line is a reading the gates share, and both gates reading
 * the same line the same way is the point rather than the coupling.
 *
 * Three jobs, decided in this order by evaluate():
 *
 * 1. Deny the writing styles the skill forbids outright. 'git add -A' and
 *    'git add .' stage every change in the tree, including work another task
 *    left behind, so they stay wrong however a human decides; the model is
 *    told to name the paths instead.
 * 2. Hold the forms that lose work or rewrite history behind ask, the prompt the
 *    human answers: git reset --hard, git clean -f, git checkout -- <path>,
 *    git stash drop, git push, git branch -D and their neighbours.
 * 3. Notice the steps the skill puts before those writes. A commit made ahead
 *    of git status or git diff, a push made ahead of fetching that repository:
 *    the approval is asked anyway, and the prompt names the missing step, so the
 *    decision belongs to the human rather than to luck.
 *
 * The gate only tightens. It delegates to next() first and rewrites only a
 * downstream allow, so a denial raised by another policy stays a denial. ask
 * fails closed when the answerer is missing, and the body runs only after the
 * human answers.
 *
 * Only executor tools are inspected: the arguments of pwsh, bash and
 * terminal_send are commands, while a run_code body is JavaScript that may build
 * a command at runtime. A nested tools.pwsh({ command }) call inside run_code is
 * its own dispatch entry and is caught here on its own.
 *
 * A command whose every change the user can get back is left alone on
 * purpose: bare git reset unstages, git checkout main switches, git branch -a
 * lists, git clean -n is a dry run. Holding those would train the user to click
 * through prompts, which is how a gate stops being one.
 *
 * @module dsh-token-fish/gate/git
 */

import { fragmentsOf, skipWrappers, textsOf, tokensOf } from '../../share/shell.js'

/** Tools whose calls are inspected: their string arguments are commands. */
const DEFAULT_TOOLS = ['pwsh', 'bash', 'terminal_send']

/**
 * The forms of each git subcommand that need a human decision, keyed by
 * subcommand and given the arguments after it.
 *
 * A subcommand the configuration names that this table leaves unlisted is held
 * in every form: an unrecorded use is treated as unsafe.
 */
const RISKY = {
  /** Writes history. */
  commit: () => true,
  /** Publishes history, whether forced or plain. */
  push: () => true,
  /** Drops commits or working-tree content: bare git reset only unstages. */
  reset: tokens => tokens.includes('--hard') || tokens.includes('--merge') || tokens.includes('--keep')
    || tokens.some(token => token.startsWith('-') === false),
  /** Deletes untracked files: the dry run is left out. */
  clean: tokens => tokens.some(token => /^-[a-zA-Z]*n/.test(token) || token === '--dry-run') === false,
  /** Overwrites working-tree files: --staged only ever touches the index. */
  restore: tokens => tokens.includes('--staged') === false,
  /** checkout -- <path> and -f overwrite; naming a branch or -b keeps files. */
  checkout: tokens => tokens.includes('--') || tokens.includes('-f') || tokens.includes('--force'),
  /** Drops stashed content: list, show, save and pop are recoverable. */
  stash: tokens => tokens.some(token => token === 'drop' || token === 'clear'),
  /** Deletes or renames a branch: listing one is harmless. */
  branch: tokens => tokens.some(token => ['-d', '-D', '--delete', '-m', '-M', '--move'].includes(token)),
  /** Undoes a commit by writing another. */
  revert: () => true,
  /** Rewrites commits: the abort, continue, skip and quit forms only restore control flow. */
  rebase: tokens => ['--abort', '--continue', '--skip', '--quit'].includes(tokens[0]) === false,
  /** Joins or abandons a merge: the abort form restores state instead of writing it. */
  merge: tokens => tokens[0] !== '--abort',
  /** Replays commits onto the current branch. */
  'cherry-pick': tokens => tokens.includes('--abort') === false,
  /** Rewrites every commit it is pointed at. */
  'filter-branch': () => true,
}

/** The subcommands the gate holds when the configuration leaves this list empty. */
const DEFAULT_SUBCOMMANDS = Object.keys(RISKY)

/** git options that consume the next token, so skipping the flag must skip its value too. */
const VALUE_OPTIONS = new Set([
  '-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env',
])


/** How long a fetch stays proof that this agent saw the remote. */
const FETCH_TTL_MS = 5 * 60 * 1000

/** How long looking at status or diff stays proof that this agent looked. */
const INSPECT_TTL_MS = 10 * 60 * 1000

/** Where the gate keeps what each agent already did in each repository. */
const observations = new WeakMap()

/**
 * The git invocation one command fragment runs.
 * @param {string} fragment - one shell fragment.
 * @returns {{subcommand: string, args: string[], repo: string|undefined, command: string}|undefined} the invocation, or undefined for any other program.
 */
function gitInvocationOf(fragment) {
  const tokens = tokensOf(fragment)
  let index = skipWrappers(tokens)
  if (index >= tokens.length) return undefined
  const program = tokens[index].toLowerCase()
  if (program !== 'git' && program !== 'git.exe') return undefined
  index += 1
  let repo
  // Walk the options until the subcommand: git -C repo commit names it third.
  while (index < tokens.length) {
    const token = tokens[index]
    if (token.startsWith('-')) {
      const flag = token.split('=')[0]
      const takesValue = VALUE_OPTIONS.has(flag) && token.includes('=') === false
      if (takesValue && flag === '-C' && tokens[index + 1] !== undefined) repo = tokens[index + 1]
      index += takesValue ? 2 : 1
      continue
    }
    return { subcommand: token.toLowerCase(), args: tokens.slice(index + 1), repo, command: fragment.trim().slice(0, 400) }
  }
  return undefined
}

/**
 * Whether git add is being pointed at the whole tree instead of named paths.
 * @param {string[]} args - the arguments after add.
 * @returns {boolean} whether the form the skill forbids is in use.
 */
function isBroadAdd(args) {
  return args.some(token => token === '.' || token === '*' || token === ':/' || token === '--all'
    || /^-[a-zA-Z]*[Aa]/.test(token))
}

/**
 * Whether one invocation is a form the gate holds.
 * @param {{subcommand: string, args: string[]}} invocation - the parsed invocation.
 * @param {Set<string>} subcommands - subcommands the configuration gates.
 * @returns {boolean} whether the human decides this call.
 */
function needsDecision(invocation, subcommands) {
  if (subcommands.has(invocation.subcommand) === false) return false
  const rule = RISKY[invocation.subcommand]
  if (rule === undefined) return true
  return rule(invocation.args)
}

/**
 * The steps the skill puts before a write, as labels for what is missing.
 * @param {{subcommand: string}} invocation - the parsed invocation.
 * @param {{fetchAt?: number, inspectAt?: number}|undefined} state - what this agent already did in this repository.
 * @param {number} now - the current time.
 * @returns {string[]} the missing steps, empty when the write is ready.
 */
function missingSteps(invocation, state, now) {
  const missing = []
  if (invocation.subcommand === 'push') {
    if (state === undefined || state.fetchAt === undefined || now - state.fetchAt > FETCH_TTL_MS) missing.push('fetch')
  }
  if (invocation.subcommand === 'commit') {
    if (state === undefined || state.inspectAt === undefined || now - state.inspectAt > INSPECT_TTL_MS) missing.push('inspect')
  }
  return missing
}

/**
 * Decide one invocation.
 *
 * Exported apart from the listener so the rules stay exercisable on their own:
 * the listener only adds the observation bookkeeping.
 * @param {{subcommand: string, args: string[], command: string}} invocation - the parsed invocation.
 * @param {Set<string>} subcommands - subcommands the configuration gates.
 * @param {{fetchAt?: number, inspectAt?: number}|undefined} state - what this agent already did in this repository.
 * @param {number} [now] - the current time, injectable for tests.
 * @returns {{kind: 'allow'}|{kind: 'deny', reason: string}|{kind: 'ask', subcommand: string, command: string, missing: string[]}} the decision.
 */
export function evaluate(invocation, subcommands, state, now = Date.now()) {
  if (invocation.subcommand === 'add' && isBroadAdd(invocation.args)) {
    return {
      kind: 'deny',
      reason: 'git add -A / git add . stages every change in the tree, including work another task left behind. '
        + 'Stage the paths this task touched instead: git add <path> ... (git -C <repo> for the repository).',
    }
  }
  if (needsDecision(invocation, subcommands) === false) return { kind: 'allow' }
  return {
    kind: 'ask',
    subcommand: invocation.subcommand,
    command: invocation.command,
    missing: missingSteps(invocation, state, now),
  }
}

/** The repository a command acts on, as far as reading the command line tells. */
function repoOf(invocation, fragment) {
  if (invocation.repo !== undefined) return invocation.repo.toLowerCase()
  const changed = /\bcd\s+["']?([^"';&|]+)/i.exec(fragment)
  if (changed !== null) return changed[1].trim().toLowerCase()
  return '(session workspace)'
}

/** The observation record for one agent in one repository. */
function observationOf(agent, repo) {
  let byRepo = observations.get(agent)
  if (byRepo === undefined) {
    byRepo = new Map()
    observations.set(agent, byRepo)
  }
  let record = byRepo.get(repo)
  if (record === undefined) {
    record = {}
    byRepo.set(repo, record)
  }
  return record
}

/** Record what a call proves the agent has just done. */
function note(invocation, record, now) {
  if (invocation.subcommand === 'fetch') record.fetchAt = now
  if (invocation.subcommand === 'status' || invocation.subcommand === 'diff') record.inspectAt = now
}

/**
 * The localized prompt text for one held call, naming the step the skill puts
 * before it when that step is missing.
 * @param {{subcommand: string, command: string, missing: string[]}} held - the held call.
 * @returns {{en: string, zh: string}} the prompt text.
 */
function approvalText(held) {
  const why = {
    fetch: {
      en: 'this repository has no fresh fetch, so the remote may hold commits you have not seen',
      zh: '这个仓库还没有新的 fetch 记录，远端可能已经有你没看到的提交。',
    },
    inspect: {
      en: 'git status and git diff have not been checked yet in this task',
      zh: '这次任务里还没检查过 git status 与 git diff',
    },
  }
  const en = held.missing.map(step => why[step].en).join('; ')
  const zh = held.missing.map(step => why[step].zh).join('；')
  return {
    en: 'Run ' + held.command + '? git-flow wants an explicit yes for this call'
      + (en === '' ? '.' : ', and ' + en + '.'),
    zh: '现在执行 ' + held.command + ' 吗？git-flow 要求这次调用单独拿到你的明确同意'
      + (zh === '' ? '。' : '，但' + zh + '。'),
  }
}

/**
 * Install the git gate on the mounting plugin.
 * @param {import('@deepseek-ai/cordis').Context} ctx - the plugin context.
 * @param {{logger?: object, gate: {enabled: boolean, tools: string[], subcommands: string[]}}} options - the resolved gate options.
 * @returns {(() => void)|undefined} the disposer, or undefined when the gate is off.
 */
export function installGitGate(ctx, options) {
  const { gate, logger } = options
  if (gate.enabled === false) return undefined
  const tools = new Set(gate.tools.map(entry => entry.toLowerCase()))
  const subcommands = new Set(gate.subcommands.map(entry => entry.toLowerCase()))
  return ctx.effect(() => ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = await next()
    // Delegated first: a denial from another policy is final and stays final.
    if (decision.kind !== 'allow') return decision
    if (tools.has(exec.name.toLowerCase()) === false) return decision
    const now = Date.now()
    const agent = exec.agent
    for (const text of textsOf(exec.arguments, [], 0)) {
      for (const fragment of fragmentsOf(text)) {
        const invocation = gitInvocationOf(fragment)
        if (invocation === undefined) continue
        const record = agent === undefined ? undefined : observationOf(agent, repoOf(invocation, fragment))
        const verdict = evaluate(invocation, subcommands, record, now)
        if (verdict.kind === 'deny') {
          logger?.info?.('token-fish: refused an unchecked git add')
          return { kind: 'deny', reason: verdict.reason }
        }
        if (verdict.kind === 'ask') {
          logger?.info?.('token-fish: holding "' + verdict.command + '" for approval')
          return {
            kind: 'ask',
            reason: 'git ' + verdict.subcommand + ' needs the user\'s explicit go-ahead for this call (git-flow)',
            displayReason: approvalText(verdict),
          }
        }
        if (record !== undefined) note(invocation, record, now)
      }
    }
    return decision
  }), 'token-fish.gitGate()')
}

export { RISKY, DEFAULT_SUBCOMMANDS, DEFAULT_TOOLS, isBroadAdd }
