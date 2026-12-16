import path from 'node:path'
import { getBilingualText } from '../core/locale.js'

const DEFAULT_SHELL_TOOLS = new Set(['pwsh', 'bash', 'terminal_send'])

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
  '--exec-path',
])

const WRAPPER_VALUE_FLAGS_BY_CMD = new Map([
  ['sudo', new Set(['-u', '-g', '-C', '-p', '-r', '-t', '-h', '-U', '-T', '--user', '--group', '--prompt', '--role', '--type', '--host', '--other-user', '--command-timeout', '--close-from'])],
  ['env', new Set(['-u', '-C', '--unset', '--chdir'])],
  ['command', new Set()],
  ['time', new Set(['-f', '-o', '--format', '--output'])],
  ['nohup', new Set()],
  ['exec', new Set(['-a'])],
  ['nice', new Set(['-n', '--adjustment'])],
  ['ionice', new Set(['-c', '-n', '-p', '-P', '-u'])],
  ['setsid', new Set()],
  ['stdbuf', new Set(['-i', '-o', '-e', '--input', '--output', '--error'])],
  ['caffeinate', new Set(['-t', '-w'])],
])
const SUBSHELL_BINARIES = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'pwsh', 'powershell', 'cmd'])
const EVAL_BINARIES = new Set(['eval', 'iex', 'invoke-expression'])
const XARGS_VALUE_FLAGS = new Set(['-I', '-L', '-n', '-P', '-s', '-d', '-E', '-a', '-R', '-S', '--replace', '--max-lines', '--max-args', '--max-procs', '--max-chars', '--delimiter', '--eof', '--arg-file'])
const MAX_SUBSHELL_DEPTH = 4

const BROAD_ADD_TARGETS = new Set(['.', './', '.\\', '*', './*', '.\\*', ':/', ':(top)', ':(top).'])
const CHECKOUT_DISCARD_TARGETS = new Set(['.', './', '.\\', '*', './*', '.\\*'])

function isNormalizedDotPath(raw) {
  if (!raw || typeof raw !== 'string') return false
  const posix = raw.replace(/\\/g, '/')
  const norm = path.posix.normalize(posix)
  return norm === '.' || norm === './' || norm === '/' || norm === '*' || norm === './*'
}

function isBroadAddTarget(arg) {
  if (BROAD_ADD_TARGETS.has(arg)) return true
  if (isNormalizedDotPath(arg)) return true
  if (arg.startsWith(':(top)')) {
    const rest = arg.slice(':(top)'.length)
    if (!rest || rest === '/' || isNormalizedDotPath(rest)) return true
  }
  return false
}

function isCheckoutDiscardTarget(arg) {
  return CHECKOUT_DISCARD_TARGETS.has(arg) || isNormalizedDotPath(arg)
}

/**
 * Extract embedded command substitutions (`...` and $(...)) inside a double-quoted string.
 */
function extractDoubleQuotedSubstitutions(str, { isPowerShell = false } = {}) {
  const subs = []
  let i = 0
  while (i < str.length) {
    const ch = str[i]
    if (!isPowerShell && ch === '\\' && i + 1 < str.length) {
      i += 2
      continue
    }
    if (isPowerShell && ch === '`' && i + 1 < str.length) {
      i += 2
      continue
    }
    if (!isPowerShell && ch === '`') {
      let j = i + 1
      let inner = ''
      while (j < str.length && str[j] !== '`') {
        if (str[j] === '\\' && j + 1 < str.length) {
          inner += str[j + 1]
          j += 2
        } else {
          inner += str[j]
          j++
        }
      }
      if (inner.trim()) subs.push(inner.trim())
      i = j + 1
      continue
    }
    if (ch === '$' && str[i + 1] === '(') {
      let depth = 1
      let j = i + 2
      let inner = ''
      while (j < str.length && depth > 0) {
        if (str[j] === '\\' && j + 1 < str.length) {
          inner += str[j] + str[j + 1]
          j += 2
          continue
        }
        if (str[j] === '(') depth++
        else if (str[j] === ')') depth--
        if (depth > 0) inner += str[j]
        j++
      }
      if (inner.trim()) subs.push(inner.trim())
      i = j
      continue
    }
    i++
  }
  return subs
}

/**
 * Split a compound shell command line into individual command segments,
 * respecting quotes, backslash escapes (POSIX only; PowerShell uses `\` as path separator),
 * and embedded command substitutions inside double quotes.
 */
export function splitShellSegments(commandLine, { isPowerShell = false } = {}) {
  const input = String(commandLine || '')
  const segments = []
  let current = ''
  let quote = null
  let doubleQuoteBuf = ''

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    const next = input[i + 1]

    if (quote) {
      current += ch
      if (ch === '\\' && quote === '"' && !isPowerShell && next !== undefined) {
        if (next === '\n') {
          i++
          continue
        }
        if (next === '\r' && input[i + 2] === '\n') {
          i += 2
          continue
        }
        current += next
        doubleQuoteBuf += ch + next
        i++
      } else if (ch === '`' && quote === '"' && isPowerShell && next !== undefined) {
        if (next === '\n') {
          i++
          continue
        }
        if (next === '\r' && input[i + 2] === '\n') {
          i += 2
          continue
        }
        current += next
        doubleQuoteBuf += ch + next
        i++
      } else if (ch === quote) {
        if (quote === '"' && doubleQuoteBuf) {
          for (const sub of extractDoubleQuotedSubstitutions(doubleQuoteBuf, { isPowerShell })) {
            segments.push(...splitShellSegments(sub, { isPowerShell }))
          }
          doubleQuoteBuf = ''
        }
        quote = null
      } else if (quote === '"') {
        doubleQuoteBuf += ch
      }
      continue
    }

    if (ch === "'" || ch === '"') {
      quote = ch
      doubleQuoteBuf = ''
      current += ch
      continue
    }

    if (!isPowerShell && ch === '\\' && next !== undefined) {
      if (next === '\n') {
        i++
        continue
      }
      if (next === '\r' && input[i + 2] === '\n') {
        i += 2
        continue
      }
      current += ch + next
      i++
      continue
    }

    if (isPowerShell && ch === '`' && next !== undefined) {
      if (next === '\n') {
        i++
        continue
      }
      if (next === '\r' && input[i + 2] === '\n') {
        i += 2
        continue
      }
      current += ch + next
      i++
      continue
    }

    if (ch === '\n' || ch === '\r' || ch === ';' || ch === '(' || ch === ')' || (!isPowerShell && ch === '`')) {
      if (current.trim()) segments.push(current.trim())
      current = ''
      continue
    }

    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      if (current.trim()) segments.push(current.trim())
      current = ''
      i++
      continue
    }

    if (ch === '|' || ch === '&') {
      if (current.trim()) segments.push(current.trim())
      current = ''
      continue
    }

    current += ch
  }

  if (current.trim()) segments.push(current.trim())
  return segments
}

export function tokenizeSegment(segment, { isPowerShell = false } = {}) {
  const tokens = []
  let cur = ''
  let quote = null
  let hasToken = false

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]
    const next = segment[i + 1]

    if (quote) {
      if (ch === '\\' && quote === '"' && !isPowerShell && next !== undefined) {
        if (next === '\n') {
          i++
        } else if (next === '\r' && segment[i + 2] === '\n') {
          i += 2
        } else {
          cur += next
          i++
        }
      } else if (ch === '`' && quote === '"' && isPowerShell && next !== undefined) {
        if (next === '\n') {
          i++
        } else if (next === '\r' && segment[i + 2] === '\n') {
          i += 2
        } else {
          cur += next
          i++
        }
      } else if (ch === quote) {
        quote = null
      } else {
        cur += ch
      }
      continue
    }

    if (ch === "'" || ch === '"') {
      quote = ch
      hasToken = true
      continue
    }

    if (!isPowerShell && ch === '\\' && next !== undefined) {
      if (next === '\n') {
        i++
        continue
      }
      if (next === '\r' && segment[i + 2] === '\n') {
        i += 2
        continue
      }
      // Preserve Windows drive/UNC paths (e.g. C:\foo\bar) while unescaping POSIX shell escapes (e.g. g\it, \ )
      const looksLikeWinPath = /^[A-Za-z]:/.test(cur) || cur.startsWith('\\\\')
      if (!looksLikeWinPath || /\s/.test(next)) {
        cur += next
        hasToken = true
        i++
        continue
      }
    }

    if (isPowerShell && ch === '`' && next !== undefined) {
      if (next === '\n') {
        i++
        continue
      }
      if (next === '\r' && segment[i + 2] === '\n') {
        i += 2
        continue
      }
      cur += next
      hasToken = true
      i++
      continue
    }

    if (/\s/.test(ch)) {
      if (hasToken || cur.length > 0) {
        tokens.push(cur)
        cur = ''
        hasToken = false
      }
      continue
    }

    cur += ch
    hasToken = true
  }

  if (hasToken || cur.length > 0) {
    tokens.push(cur)
  }
  return tokens
}

function skipLeadingWrappers(tokens) {
  let idx = 0
  while (idx < tokens.length) {
    const tok = tokens[idx]
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      idx++
      continue
    }
    const lower = path.basename(tok.replace(/\\/g, '/')).toLowerCase().replace(/\.exe$/, '')
    if (lower === 'timeout') {
      idx++
      while (idx < tokens.length && tokens[idx].startsWith('-')) {
        const wFlag = tokens[idx]
        idx++
        if (wFlag === '--') break
        if ((wFlag === '-k' || wFlag === '-s' || wFlag === '--kill-after' || wFlag === '--signal') && idx < tokens.length) {
          idx++
        }
      }
      // Consume duration operand (e.g. `timeout 10 git reset --hard`)
      if (idx < tokens.length && /^\d+(?:\.\d+)?[smhd]?$/i.test(tokens[idx])) {
        idx++
      }
      continue
    }
    const valueFlags = WRAPPER_VALUE_FLAGS_BY_CMD.get(lower)
    if (valueFlags) {
      // Stop unwrapping `env` when `-S` / `--split-string` is present so extractEmbeddedCommands handles it
      if (lower === 'env') {
        let probe = idx + 1
        let hasSplitString = false
        while (probe < tokens.length && tokens[probe].startsWith('-')) {
          const f = tokens[probe]
          if (f === '--') break
          if (
            f === '-S' ||
            f === '--split-string' ||
            f.startsWith('--split-string=') ||
            (f.startsWith('-') && !f.startsWith('--') && f.slice(1).includes('S'))
          ) {
            hasSplitString = true
            break
          }
          probe++
          if (valueFlags.has(f) && probe < tokens.length) probe++
        }
        if (hasSplitString) break
      }
      idx++
      while (idx < tokens.length && tokens[idx].startsWith('-')) {
        const wFlag = tokens[idx]
        idx++
        if (wFlag === '--') break
        const takesValue =
          valueFlags.has(wFlag) ||
          (!wFlag.startsWith('--') && wFlag.length > 2 && valueFlags.has(`-${wFlag.slice(-1)}`))
        if (takesValue && idx < tokens.length) {
          idx++
        }
      }
      continue
    }
    break
  }
  return idx
}

function extractEmbeddedCommands(tokens, isPowerShell = false) {
  const idx = skipLeadingWrappers(tokens)
  if (idx >= tokens.length) return []

  const base = path.basename(tokens[idx].replace(/\\/g, '/')).toLowerCase().replace(/\.exe$/, '')
  const results = []

  // 1. Subshell binaries (bash -c, pwsh -Command, cmd /c, ...)
  if (SUBSHELL_BINARIES.has(base)) {
    const childIsPowerShell = base === 'pwsh' || base === 'powershell'
    for (let j = idx + 1; j < tokens.length; j++) {
      const arg = tokens[j]
      const argLower = arg.toLowerCase()
      if (
        argLower === '-c' ||
        argLower === '/c' ||
        argLower === '-command' ||
        argLower === '--command' ||
        (!childIsPowerShell && /^-[a-z]*c$/i.test(arg))
      ) {
        if (j + 1 < tokens.length) {
          results.push({
            command: tokens.slice(j + 1).join(' '),
            isPowerShell: childIsPowerShell,
          })
          break
        }
      }
    }
    return results
  }

  // 2. `env -S "..."` / `env --split-string "..."`
  if (base === 'env') {
    for (let j = idx + 1; j < tokens.length; j++) {
      const arg = tokens[j]
      if (arg === '--') break
      if (arg.startsWith('--split-string=')) {
        const val = arg.slice('--split-string='.length)
        if (val.trim()) results.push({ command: val, isPowerShell: false })
        break
      }
      if (
        arg === '-S' ||
        arg === '--split-string' ||
        (arg.startsWith('-') && !arg.startsWith('--') && arg.slice(1).includes('S'))
      ) {
        if (j + 1 < tokens.length) {
          results.push({ command: tokens.slice(j + 1).join(' '), isPowerShell: false })
        }
        break
      }
    }
    return results
  }

  // 3. `eval ...`, `iex ...`, `Invoke-Expression ...`
  if (EVAL_BINARIES.has(base)) {
    const childIsPs = base === 'iex' || base === 'invoke-expression' ? true : isPowerShell
    const rest = []
    for (let j = idx + 1; j < tokens.length; j++) {
      const arg = tokens[j]
      if (rest.length === 0 && (arg === '--' || arg.toLowerCase() === '-command')) continue
      rest.push(arg)
    }
    if (rest.length > 0) {
      results.push({ command: rest.join(' '), isPowerShell: childIsPs })
    }
    return results
  }

  // 4. `find ... -exec <cmd> \;` / `-execdir <cmd> +`
  if (base === 'find') {
    for (let j = idx + 1; j < tokens.length; j++) {
      const argLower = tokens[j].toLowerCase()
      if (argLower === '-exec' || argLower === '-execdir' || argLower === '-ok' || argLower === '-okdir') {
        const execTokens = []
        let k = j + 1
        while (k < tokens.length && tokens[k] !== ';' && tokens[k] !== '\\;' && tokens[k] !== '+') {
          execTokens.push(tokens[k])
          k++
        }
        if (execTokens.length > 0) {
          results.push({ tokens: execTokens, isPowerShell: false })
        }
        j = k
      }
    }
    return results
  }

  // 5. `xargs [flags] <cmd...>`
  if (base === 'xargs') {
    let j = idx + 1
    while (j < tokens.length && tokens[j].startsWith('-')) {
      const f = tokens[j]
      j++
      if (f === '--') break
      if (XARGS_VALUE_FLAGS.has(f) && j < tokens.length) {
        j++
      }
    }
    if (j < tokens.length) {
      results.push({ tokens: tokens.slice(j), isPowerShell: false })
    }
    return results
  }

  return results
}

function isGitBinary(token) {
  if (!token) return false
  const base = path.basename(token.replace(/\\/g, '/')).toLowerCase()
  return base === 'git' || base === 'git.exe'
}

function parseInlineGitAlias(configPair, aliases) {
  if (typeof configPair !== 'string') return
  const eqIdx = configPair.indexOf('=')
  if (eqIdx <= 0) return
  const key = configPair.slice(0, eqIdx).trim().toLowerCase()
  const val = configPair.slice(eqIdx + 1).trim()
  if (key.startsWith('alias.') && key.length > 'alias.'.length && val) {
    aliases.set(key.slice('alias.'.length), val)
  }
}

function parseGitInvocation(tokens) {
  let idx = skipLeadingWrappers(tokens)

  if (idx >= tokens.length || !isGitBinary(tokens[idx])) return null
  idx++

  const inlineAliases = new Map()
  // Skip global git flags before subcommand, capturing inline `-c alias.X=...`
  while (idx < tokens.length && tokens[idx].startsWith('-')) {
    const flag = tokens[idx]
    idx++
    if (flag === '-c') {
      if (idx < tokens.length) {
        parseInlineGitAlias(tokens[idx], inlineAliases)
        idx++
      }
    } else if (flag.startsWith('-c') && flag.length > 2 && flag.includes('=')) {
      parseInlineGitAlias(flag.slice(2), inlineAliases)
    } else if (GIT_GLOBAL_VALUE_FLAGS.has(flag)) {
      idx++ // consume flag value
    }
  }

  if (idx >= tokens.length) return null
  const subcommand = tokens[idx].toLowerCase()
  const restArgs = tokens.slice(idx + 1)

  if (inlineAliases.has(subcommand)) {
    const expansion = inlineAliases.get(subcommand)
    if (expansion.startsWith('!')) {
      return {
        shellAliasCommand: `${expansion.slice(1).trim()} ${restArgs.join(' ')}`.trim(),
      }
    }
    const expandedTokens = tokenizeSegment(expansion, { isPowerShell: false })
    if (expandedTokens.length > 0) {
      return {
        subcommand: expandedTokens[0].toLowerCase(),
        args: [...expandedTokens.slice(1), ...restArgs],
      }
    }
  }

  return {
    subcommand,
    args: restArgs,
  }
}

function hasShortFlag(args, flagChar) {
  for (const arg of args) {
    if (arg === '--') break
    if (arg.startsWith('--') || !arg.startsWith('-') || arg.length < 2) continue
    if (arg.slice(1).includes(flagChar)) return true
  }
  return false
}

function hasLongFlag(args, flagName) {
  for (const arg of args) {
    if (arg === '--') break
    if (arg === flagName || arg.startsWith(`${flagName}=`)) return true
  }
  return false
}

function evaluateGitSubcommand(subcommand, args, rawSegment) {
  // 1. Broad staging -> deny
  if (subcommand === 'add') {
    if (hasShortFlag(args, 'A') || hasLongFlag(args, '--all')) {
      return makeDecision('deny', 'gitGate.broadAdd', rawSegment)
    }
    let afterDashDash = false
    for (const arg of args) {
      if (!afterDashDash && arg === '--') {
        afterDashDash = true
        continue
      }
      if (!afterDashDash && arg.startsWith('-')) continue
      if (isBroadAddTarget(arg)) {
        return makeDecision('deny', 'gitGate.broadAdd', rawSegment)
      }
    }
    return { kind: 'allow' }
  }

  // 2. Destructive / history-rewriting -> force_ask
  if (subcommand === 'push') {
    const destructiveFlag =
      hasShortFlag(args, 'f') ||
      hasShortFlag(args, 'd') ||
      hasLongFlag(args, '--force') ||
      hasLongFlag(args, '--force-with-lease') ||
      hasLongFlag(args, '--force-if-includes') ||
      hasLongFlag(args, '--delete') ||
      hasLongFlag(args, '--mirror')

    const destructiveRefspec = args.some(
      a => !a.startsWith('-') && (a.startsWith('+') || a.startsWith(':')),
    )
    if (destructiveFlag || destructiveRefspec) {
      return makeDecision('force_ask', 'gitGate.forcePush', rawSegment)
    }
    return { kind: 'allow' }
  }

  if (subcommand === 'reset') {
    if (hasLongFlag(args, '--hard')) {
      return makeDecision('force_ask', 'gitGate.resetHard', rawSegment)
    }
    return { kind: 'allow' }
  }

  if (subcommand === 'clean') {
    const isDryRun = hasShortFlag(args, 'n') || hasLongFlag(args, '--dry-run')
    const isForce = hasShortFlag(args, 'f') || hasLongFlag(args, '--force')
    if (isForce && !isDryRun) {
      return makeDecision('force_ask', 'gitGate.cleanForce', rawSegment)
    }
    return { kind: 'allow' }
  }

  if (subcommand === 'branch') {
    const forceDelete =
      hasShortFlag(args, 'D') ||
      ((hasShortFlag(args, 'd') || hasLongFlag(args, '--delete')) &&
        (hasShortFlag(args, 'f') || hasLongFlag(args, '--force')))
    if (forceDelete) {
      return makeDecision('force_ask', 'gitGate.branchForceDelete', rawSegment)
    }
    return { kind: 'allow' }
  }

  if (subcommand === 'stash') {
    const action = args.find(a => !a.startsWith('-'))?.toLowerCase()
    if (action === 'drop' || action === 'clear') {
      return makeDecision('force_ask', 'gitGate.stashDrop', rawSegment)
    }
    return { kind: 'allow' }
  }

  if (subcommand === 'checkout') {
    const isForce = hasShortFlag(args, 'f') || hasLongFlag(args, '--force')
    const dashDashIdx = args.indexOf('--')
    const discardsPaths = dashDashIdx !== -1 && dashDashIdx < args.length - 1
    const discardsDot = args.some(a => !a.startsWith('-') && isCheckoutDiscardTarget(a))
    if (isForce || discardsPaths || discardsDot) {
      return makeDecision('force_ask', 'gitGate.checkoutDiscard', rawSegment)
    }
    return { kind: 'allow' }
  }

  if (subcommand === 'restore') {
    const isStaged = hasShortFlag(args, 'S') || hasLongFlag(args, '--staged')
    const isWorktree = hasShortFlag(args, 'W') || hasLongFlag(args, '--worktree')
    const affectsWorktree = !isStaged || isWorktree
    const hasTargets = args.some(a => a !== '--' && !a.startsWith('-'))
    if (affectsWorktree && hasTargets) {
      return makeDecision('force_ask', 'gitGate.restoreDiscard', rawSegment)
    }
    return { kind: 'allow' }
  }

  if (subcommand === 'switch') {
    const isDestructive =
      hasShortFlag(args, 'f') ||
      hasShortFlag(args, 'C') ||
      hasLongFlag(args, '--force') ||
      hasLongFlag(args, '--discard-changes') ||
      hasLongFlag(args, '--force-create')
    if (isDestructive) {
      return makeDecision('force_ask', 'gitGate.checkoutDiscard', rawSegment)
    }
    return { kind: 'allow' }
  }

  if (subcommand === 'filter-branch' || subcommand === 'filter-repo') {
    return makeDecision('force_ask', 'gitGate.rewriteHistory', rawSegment)
  }

  return { kind: 'allow' }
}

function makeDecision(severity, localeKey, command) {
  const displayReason = getBilingualText(localeKey, { command })
  if (severity === 'deny') {
    return {
      kind: 'deny',
      reason: displayReason.en,
      displayReason,
    }
  }
  return {
    kind: 'ask',
    forceAsk: true,
    reason: displayReason.en,
    displayReason,
  }
}

function severityRank(decision) {
  if (!decision || decision.kind === 'allow') return 0
  if (decision.kind === 'ask' && !decision.forceAsk) return 1
  if (decision.kind === 'ask' && decision.forceAsk) return 2
  if (decision.kind === 'deny') return 3
  return 0
}

export function extractShellCommand(args) {
  if (!args || typeof args !== 'object') return ''
  const raw =
    args.command ??
    args.CommandLine ??
    args.cmd ??
    args.script ??
    args.input ??
    args.text ??
    ''
  return typeof raw === 'string' ? raw : ''
}

function evaluateTokens(tokens, rawSegment, { isPowerShell = false, depth = 0 } = {}) {
  const parsed = parseGitInvocation(tokens)
  if (parsed) {
    if (parsed.shellAliasCommand && depth < MAX_SUBSHELL_DEPTH) {
      return evaluateCommandLine(parsed.shellAliasCommand, {
        isPowerShell: false,
        depth: depth + 1,
      })
    }
    if (parsed.subcommand) {
      return evaluateGitSubcommand(parsed.subcommand, parsed.args, rawSegment)
    }
  }

  if (depth < MAX_SUBSHELL_DEPTH) {
    const embedded = extractEmbeddedCommands(tokens, isPowerShell)
    let strictest = { kind: 'allow' }
    for (const item of embedded) {
      const dec = item.tokens
        ? evaluateTokens(item.tokens, rawSegment, {
            isPowerShell: item.isPowerShell,
            depth: depth + 1,
          })
        : evaluateCommandLine(item.command, {
            isPowerShell: item.isPowerShell,
            depth: depth + 1,
          })
      if (dec && severityRank(dec) > severityRank(strictest)) {
        strictest = dec
        if (strictest.kind === 'deny') break
      }
    }
    return strictest
  }

  return { kind: 'allow' }
}

function evaluateCommandLine(commandLine, { isPowerShell = false, depth = 0 } = {}) {
  let strictest = { kind: 'allow' }
  const segments = splitShellSegments(commandLine, { isPowerShell })
  for (const segment of segments) {
    const tokens = tokenizeSegment(segment, { isPowerShell })
    const decision = evaluateTokens(tokens, segment, { isPowerShell, depth })
    if (decision && severityRank(decision) > severityRank(strictest)) {
      strictest = decision
      if (strictest.kind === 'deny') break
    }
  }
  return strictest
}

const CODE_CHILD_PROC_RE = /\b(?:exec|execSync|execFile|execFileSync|spawn|spawnSync)\b/i
const CODE_GIT_HINT_RE = /\bgit\b/i
const CODE_SPAWN_GIT_ARRAY_RE = /\b(?:spawn|spawnSync|execFile|execFileSync)\s*\(\s*['"`](?:[^'"`\r\n]*[\\/])?git(?:\.exe)?['"`]\s*,\s*\[([^\]]*)\]/gi

function evaluateCodeExecGit(code) {
  if (!code || !CODE_CHILD_PROC_RE.test(code) || !CODE_GIT_HINT_RE.test(code)) {
    return { kind: 'allow' }
  }

  let strictest = { kind: 'allow' }
  const consider = dec => {
    if (dec && severityRank(dec) > severityRank(strictest)) {
      strictest = dec
    }
  }

  // 1. Check spawn/execFile('git', ['reset', '--hard']) array invocations
  CODE_SPAWN_GIT_ARRAY_RE.lastIndex = 0
  let sm
  while ((sm = CODE_SPAWN_GIT_ARRAY_RE.exec(code)) !== null) {
    const rawItems = sm[1] || ''
    const argTokens = ['git']
    const itemRe = /"([^"\r\n]*)"|'([^'\r\n]*)'|`([^`\r\n]*)`/g
    let im
    while ((im = itemRe.exec(rawItems)) !== null) {
      argTokens.push(im[1] ?? im[2] ?? im[3] ?? '')
    }
    if (argTokens.length > 1) {
      consider(evaluateTokens(argTokens, sm[0], { isPowerShell: false, depth: 0 }))
      if (strictest.kind === 'deny') return strictest
    }
  }

  // 2. Check string/template literals passed to exec/execSync (e.g. execSync('git reset --hard'))
  const litRe = /"([^"\r\n]+)"|'([^'\r\n]+)'|`([^`\r\n]+)`/g
  let lm
  while ((lm = litRe.exec(code)) !== null) {
    const lit = lm[1] ?? lm[2] ?? lm[3] ?? ''
    if (!CODE_GIT_HINT_RE.test(lit)) continue
    consider(evaluateCommandLine(lit, { isPowerShell: false, depth: 0 }))
    if (strictest.kind === 'deny') return strictest
  }

  return strictest
}

/**
 * Stateless destructive Git redline guard.
 * - `deny`: broad `git add` (-A/--all/./*:/).
 * - `force_ask`: irreversible/destructive git operations (force push, reset --hard, clean -f,
 *   branch -D, stash drop/clear, checkout discard, restore worktree, switch -f/-C, filter-branch/repo).
 * - `allow`: all normal operations (commit/push/merge/rebase/restore --staged/dry-run/read-only).
 */
export function evaluateGitGate({
  toolName,
  args,
  shellTools = DEFAULT_SHELL_TOOLS,
  enabled = true,
}) {
  if (!enabled) return { kind: 'allow' }
  if (toolName === 'run_code') {
    const code = typeof args?.code === 'string' ? args.code : ''
    return evaluateCodeExecGit(code)
  }
  const allowedTools = shellTools instanceof Set ? shellTools : new Set(shellTools || DEFAULT_SHELL_TOOLS)
  if (!allowedTools.has(toolName)) return { kind: 'allow' }

  const commandLine = extractShellCommand(args)
  if (!commandLine) {
    return { kind: 'allow' }
  }

  const isPowerShell = toolName === 'pwsh' || toolName === 'powershell'
  return evaluateCommandLine(commandLine, { isPowerShell, depth: 0 })
}
