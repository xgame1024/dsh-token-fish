import os from 'node:os'
import path from 'node:path'
import { parseFrontmatter, safeReadTextSync } from '../core/fs-utils.js'
import { getLocaleText } from '../core/locale.js'
import {
  canonicalizePath,
  isPathInside,
  resolveAgainst,
  toPosixPath,
} from '../core/paths.js'
import { detectSecrets } from '../core/secrets.js'

export const WRITE_TOOLS = new Set([
  'write',
  'edit',
  'write_file',
  'edit_file',
  'multi_edit',
  'patch',
])

export const SHELL_TOOLS = new Set([
  'pwsh',
  'bash',
  'terminal_send',
])

export const CODE_EXEC_TOOLS = new Set([
  'run_code',
])

export const FILE_ACCESS_TOOLS = new Set([
  ...WRITE_TOOLS,
  'read',
  'read_file',
  'view_file',
])

const SHELL_WRITE_HINT_RE =
  /(?:>>?|<<|\b(?:set-content|add-content|out-file|new-item|new-itemproperty|set-item|remove-item|move-item|copy-item|rename-item|clear-content|sc|ac|ni|ri|rm|del|erase|rmdir|rd|mv|move|cp|copy|ren|mkdir|md|touch|tee|truncate|chmod|chown|ln|robocopy|xcopy)\b|\bsed\s+-i\b|\b(?:node|python|python3|perl|ruby|powershell|pwsh)\b|::(?:writealltext|writeallbytes|writealllines|appendalltext|create|copy|move|delete|openwrite)\b)/i

const CODE_WRITE_HINT_RE =
  /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|openSync|mkdir|mkdirSync|rm|rmSync|unlink|unlinkSync|rename|renameSync|copyFile|copyFileSync|cp|cpSync|createWriteStream|truncate|truncateSync|chmod|chmodSync|exec|execSync|execFile|execFileSync|spawn|spawnSync|fork|chdir)\b|\bfs\.(?:promises\.)?open\b/i

const CODE_CHDIR_RE = /\bprocess\.chdir\s*\(\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|`([^`\r\n]+)`)\s*\)/gi

function isMemorySaveCall(toolName, args) {
  if (toolName === 'memory_save') return true
  if (toolName === 'memory') {
    return String(args?.action || '').trim().toLowerCase() === 'save'
  }
  return false
}

function extractShellCommandText(args) {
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

const CD_CMD_RE = /\b(?:cd|chdir|set-location|sl|push-location|pushd)\b(?:\s+-[a-z]+)*\s+("([^"]+)"|'([^']+)'|([^\s;|&]+))/gi

const DATA_ROOT_REF_RE =
  /(?:\.dsh[\\/]+token-fish|(?:\$env:|\$\{|\$|%)dsh_home\}?%?(?:[\\/]+token-fish)?)/i

const UNRESOLVED_VAR_RE = /(?:\$\{[^}]+\}|\$env:[a-z0-9_]+|\$[a-z_][a-z0-9_]*|%[a-z0-9_]+%|\$\()/i

function expandKnownShellVars(token, dshHome) {
  const home = os.homedir()
  let out = String(token || '')
  out = out.replace(/(?:\$env:dsh_home|\$\{dsh_home\}|\$dsh_home|%dsh_home%)/gi, dshHome)
  out = out.replace(/(?:\$env:(?:userprofile|home)|\$\{(?:userprofile|home)\}|\$(?:userprofile|home)|%(?:userprofile|home)%)/gi, home)
  return out
}

function extractShellPathCandidates(cmd) {
  const candidates = new Set()
  const addCleaned = raw => {
    if (!raw) return
    let s = String(raw).trim()
    if (!s) return
    // Strip wrapping quotes
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
      s = s.slice(1, -1).trim()
    }
    if (!s) return
    // Strip leading redirection operators (1>>, >>, >) or flag prefixes (-Path:, --out=)
    s = s.replace(/^(?:\d*>>?|<<)/, '').trim()
    const eqIdx = s.indexOf('=')
    if (eqIdx > 0 && /^--?[a-z0-9_-]+=/i.test(s)) {
      s = s.slice(eqIdx + 1).trim()
    }
    const colonFlag = s.match(/^-[a-z][a-z0-9_-]*:(.+)$/i)
    if (colonFlag) {
      s = colonFlag[1].trim()
    }
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
      s = s.slice(1, -1).trim()
    }
    if (s) candidates.add(s)
  }

  // Extract quoted strings (including string literals & template literals inside scripts)
  const quoteRe = /"([^"\r\n]+)"|'([^'\r\n]+)'|`([^`\r\n]+)`/g
  let m
  while ((m = quoteRe.exec(cmd)) !== null) {
    const inner = m[1] ?? m[2] ?? m[3] ?? ''
    addCleaned(inner)
    // Also inspect nested single/double quoted literals inside a quoted script string
    const nestedRe = /'([^'\r\n]+)'|"([^"\r\n]+)"/g
    let nm
    while ((nm = nestedRe.exec(inner)) !== null) {
      addCleaned(nm[1] ?? nm[2] ?? '')
    }
    // Also scan whitespace/delimiter separated tokens inside quoted script
    for (const part of inner.split(/[\s,;()]+/)) {
      if (part) addCleaned(part)
    }
  }

  // Extract unquoted shell / JS call tokens
  for (const tok of cmd.split(/[\s;|&(),]+/)) {
    if (tok) addCleaned(tok)
  }

  return Array.from(candidates)
}

function checkSubagentShellDataRootWrite(args, sessionState, dataRoot, lang) {
  if (!sessionState?.isSubagent) return { kind: 'allow' }
  const cmd = extractShellCommandText(args)
  if (!cmd || !SHELL_WRITE_HINT_RE.test(cmd)) return { kind: 'allow' }

  const canonicalRoot = canonicalizePath(dataRoot)
  const canonicalDshHome = canonicalizePath(path.dirname(canonicalRoot))
  const canonicalScratch = sessionState.scratchDir ? canonicalizePath(sessionState.scratchDir) : ''
  const normRootPosix = toPosixPath(canonicalRoot).toLowerCase()
  const normDshHomePosix = toPosixPath(canonicalDshHome).toLowerCase()
  const normScratchPosix = canonicalScratch ? toPosixPath(canonicalScratch).toLowerCase() : ''
  const normCmdPosix = toPosixPath(cmd).toLowerCase()
  const cwd = sessionState.cwd || process.cwd()

  const deny = targetPath => ({
    kind: 'deny',
    reason: getLocaleText(lang, 'guard.subagentWriteDenied', {
      scratchDir: sessionState.scratchDir || '<scratchDir>',
      targetPath: targetPath || canonicalRoot,
    }),
  })

  // 1. If current cwd is already inside <dataRoot> outside scratchDir, deny writes
  const canonicalCwd = canonicalizePath(cwd)
  if (isPathInside(canonicalCwd, canonicalRoot) && (!canonicalScratch || !isPathInside(canonicalCwd, canonicalScratch))) {
    return deny(canonicalCwd)
  }

  // 2. Check explicit directory changes (`cd` / `Set-Location` / `pushd`) into <dshHome> or <dataRoot> outside scratch
  CD_CMD_RE.lastIndex = 0
  let cdMatch
  while ((cdMatch = CD_CMD_RE.exec(cmd)) !== null) {
    const rawDest = cdMatch[2] ?? cdMatch[3] ?? cdMatch[4] ?? ''
    if (!rawDest) continue
    const expandedDest = expandKnownShellVars(rawDest, canonicalDshHome)
    if (UNRESOLVED_VAR_RE.test(expandedDest)) {
      if (DATA_ROOT_REF_RE.test(rawDest) || toPosixPath(rawDest).toLowerCase().includes('.dsh')) {
        return deny(canonicalRoot)
      }
      continue
    }
    const resolvedDest = canonicalizePath(resolveAgainst(expandedDest, cwd))
    if (
      (isPathInside(resolvedDest, canonicalDshHome) || isPathInside(resolvedDest, canonicalRoot)) &&
      (!canonicalScratch || !isPathInside(resolvedDest, canonicalScratch))
    ) {
      return deny(resolvedDest)
    }
  }

  // 3. Quick check: does the command reference <dataRoot>, <dshHome>/.dsh, or DSH_HOME at all?
  const mentionsDataRoot =
    normCmdPosix.includes(normRootPosix) ||
    normCmdPosix.includes(normDshHomePosix) ||
    (normScratchPosix && normCmdPosix.includes(normScratchPosix)) ||
    DATA_ROOT_REF_RE.test(cmd) ||
    /(?:^|[\s"'\\/])\.dsh(?:$|[\s"'\\/])/i.test(cmd)
  if (!mentionsDataRoot) return { kind: 'allow' }

  // 4. Parse path candidates, expand known shell vars, canonicalize, and verify strict containment in scratchDir
  const candidates = extractShellPathCandidates(cmd)
  let sawValidScratchTarget = false
  let sawAnyDataRootTarget = false

  for (const rawTok of candidates) {
    const rawPosixLower = toPosixPath(rawTok).toLowerCase()
    const tokenMentionsSensitive =
      rawPosixLower.includes(normRootPosix) ||
      rawPosixLower.includes(normDshHomePosix) ||
      (normScratchPosix && rawPosixLower.includes(normScratchPosix)) ||
      DATA_ROOT_REF_RE.test(rawTok) ||
      /(?:^|[\\/])\.dsh(?:$|[\\/])/i.test(rawTok)

    if (!tokenMentionsSensitive) continue
    sawAnyDataRootTarget = true

    const expanded = expandKnownShellVars(rawTok, canonicalDshHome)
    // Reject unresolved dynamic variables or parent-traversal inside sensitive path tokens
    if (UNRESOLVED_VAR_RE.test(expanded)) {
      return deny(canonicalRoot)
    }

    const resolved = canonicalizePath(resolveAgainst(expanded, cwd))
    if (isPathInside(resolved, canonicalRoot)) {
      if (!canonicalScratch || !isPathInside(resolved, canonicalScratch)) {
        return deny(resolved)
      }
      sawValidScratchTarget = true
    } else if (isPathInside(resolved, canonicalDshHome)) {
      // Writing to <dshHome> itself or traversing out of scratch into <dshHome>
      if (/(?:^|[\\/])\.\.(?:$|[\\/])/.test(expanded) || rawPosixLower.includes('token-fish')) {
        return deny(resolved)
      }
    }
  }

  // Fail closed if the command mentions <dataRoot>/DSH_HOME/token-fish but no clean scratch target could be verified
  if (
    !sawValidScratchTarget &&
    (normCmdPosix.includes(normRootPosix) || DATA_ROOT_REF_RE.test(cmd))
  ) {
    return deny(canonicalRoot)
  }
  if (!sawAnyDataRootTarget && (normCmdPosix.includes(normRootPosix) || DATA_ROOT_REF_RE.test(cmd))) {
    return deny(canonicalRoot)
  }

  return { kind: 'allow' }
}

function checkCodeExecDataRootGuard(args, sessionState, dataRoot, extraSecretPatterns, lang) {
  const code = typeof args?.code === 'string' ? args.code : ''
  if (!code) return { kind: 'allow' }

  const hasWriteHint = CODE_WRITE_HINT_RE.test(code)
  if (!hasWriteHint) return { kind: 'allow' }

  const canonicalRoot = canonicalizePath(dataRoot)
  const canonicalDshHome = canonicalizePath(path.dirname(canonicalRoot))
  const canonicalBrain = sessionState?.brainDir ? canonicalizePath(sessionState.brainDir) : path.join(canonicalRoot, 'brain')
  const canonicalScratch = sessionState?.scratchDir ? canonicalizePath(sessionState.scratchDir) : ''
  const normRootPosix = toPosixPath(canonicalRoot).toLowerCase()
  const normDshHomePosix = toPosixPath(canonicalDshHome).toLowerCase()
  const normScratchPosix = canonicalScratch ? toPosixPath(canonicalScratch).toLowerCase() : ''
  const normBrainPosix = toPosixPath(canonicalBrain).toLowerCase()
  const runtimeBrainRe = /runtime[\\/][^\\/]+[\\/]brain(?:[\\/]|$)/i
  const normCodePosix = toPosixPath(code).toLowerCase()
  const cwd = sessionState?.cwd || process.cwd()

  const mentionsDataRoot =
    normCodePosix.includes(normRootPosix) ||
    normCodePosix.includes(normDshHomePosix) ||
    (normScratchPosix && normCodePosix.includes(normScratchPosix)) ||
    DATA_ROOT_REF_RE.test(code) ||
    /(?:^|[\s"'`\\/])\.dsh(?:$|[\s"'`\\/])/i.test(code) ||
    /\bprocess\.env\.DSH_HOME\b/i.test(code)

  // 1. Subagent write isolation for run_code (direct Node fs / child_process)
  if (sessionState?.isSubagent) {
    const deny = targetPath => ({
      kind: 'deny',
      reason: getLocaleText(lang, 'guard.subagentWriteDenied', {
        scratchDir: sessionState.scratchDir || '<scratchDir>',
        targetPath: targetPath || canonicalRoot,
      }),
    })

    const canonicalCwd = canonicalizePath(cwd)
    if (isPathInside(canonicalCwd, canonicalRoot) && (!canonicalScratch || !isPathInside(canonicalCwd, canonicalScratch))) {
      return deny(canonicalCwd)
    }

    CODE_CHDIR_RE.lastIndex = 0
    let cm
    while ((cm = CODE_CHDIR_RE.exec(code)) !== null) {
      const rawDest = cm[1] ?? cm[2] ?? cm[3] ?? ''
      if (!rawDest) continue
      const expanded = expandKnownShellVars(rawDest, canonicalDshHome)
      if (UNRESOLVED_VAR_RE.test(expanded)) {
        if (DATA_ROOT_REF_RE.test(rawDest) || toPosixPath(rawDest).toLowerCase().includes('.dsh')) {
          return deny(canonicalRoot)
        }
        continue
      }
      const resolvedDest = canonicalizePath(resolveAgainst(expanded, cwd))
      if (
        (isPathInside(resolvedDest, canonicalDshHome) || isPathInside(resolvedDest, canonicalRoot)) &&
        (!canonicalScratch || !isPathInside(resolvedDest, canonicalScratch))
      ) {
        return deny(resolvedDest)
      }
    }

    if (mentionsDataRoot) {
      const subRes = checkSubagentShellDataRootWrite(
        { command: code },
        sessionState,
        dataRoot,
        lang,
      )
      if (subRes.kind !== 'allow') return subRes
      // Extra guard: direct process.env.DSH_HOME / os.homedir() combined with token-fish outside scratch
      if (/\bprocess\.env\.DSH_HOME\b/i.test(code) && (!normScratchPosix || !normCodePosix.includes(normScratchPosix))) {
        return deny(canonicalRoot)
      }
    }
  }

  // 2. Secret redline for root or subagent writing into non-brain <dataRoot> via run_code
  if (mentionsDataRoot) {
    const touchesNonBrainDataRoot =
      (normCodePosix.includes(normRootPosix) && !normCodePosix.includes(normBrainPosix) && !runtimeBrainRe.test(normCodePosix)) ||
      (DATA_ROOT_REF_RE.test(code) && !normCodePosix.includes(normBrainPosix) && !/\bbrain[\\/]/.test(normCodePosix) && !runtimeBrainRe.test(normCodePosix))
    if (touchesNonBrainDataRoot) {
      const secretCheck = detectSecrets(code, extraSecretPatterns)
      if (secretCheck.hasSecret) {
        return {
          kind: 'deny',
          reason: getLocaleText(lang, 'guard.secretDetected', {
            targetPath: canonicalRoot,
            matches: secretCheck.matches.join(', '),
          }),
        }
      }
    }
  }

  return { kind: 'allow' }
}

export function extractTargetPath(args, cwd) {
  if (!args || typeof args !== 'object') return null
  const raw =
    args.path ??
    args.file_path ??
    args.filePath ??
    args.Path ??
    args.target ??
    args.TargetFile ??
    args.destination
  if (typeof raw !== 'string' || !raw.trim()) return null
  return canonicalizePath(resolveAgainst(raw.trim(), cwd))
}

export function extractWrittenContent(args) {
  if (!args || typeof args !== 'object') return ''
  const parts = []
  for (const key of [
    'content',
    'Content',
    'replacement',
    'Replacement',
    'new_str',
    'newString',
    'new_string',
    'text',
    'patch',
    'diff',
  ]) {
    if (typeof args[key] === 'string') parts.push(args[key])
  }
  const edits = args.edits || args.Edits
  if (Array.isArray(edits)) {
    for (const item of edits) {
      if (item && typeof item === 'object') {
        if (typeof item.replacement === 'string') parts.push(item.replacement)
        if (typeof item.Replacement === 'string') parts.push(item.Replacement)
        if (typeof item.new_str === 'string') parts.push(item.new_str)
        if (typeof item.newString === 'string') parts.push(item.newString)
        if (typeof item.new_string === 'string') parts.push(item.new_string)
      }
    }
  }
  return parts.join('\n')
}

export function checkDataRootPreToolUse({
  toolName,
  args,
  sessionState,
  dataRoot,
  extraSecretPatterns = [],
  lang = 'zh',
}) {
  // Subagents cannot write memories into <dataRoot>/memory/
  if (isMemorySaveCall(toolName, args)) {
    if (sessionState?.isSubagent) {
      return {
        kind: 'deny',
        reason: getLocaleText(lang, 'guard.subagentWriteDenied', {
          scratchDir: sessionState.scratchDir || '<scratchDir>',
          targetPath: path.join(dataRoot, 'memory'),
        }),
      }
    }
    return { kind: 'allow' }
  }

  // Best-effort shell guard for subagents targeting <dataRoot> outside shared scratch/
  if (SHELL_TOOLS.has(toolName)) {
    return checkSubagentShellDataRootWrite(args, sessionState, dataRoot, lang)
  }

  // Best-effort guard for PTC run_code direct Node fs / child_process writes into <dataRoot>
  if (CODE_EXEC_TOOLS.has(toolName)) {
    return checkCodeExecDataRootGuard(args, sessionState, dataRoot, extraSecretPatterns, lang)
  }

  if (!WRITE_TOOLS.has(toolName)) return { kind: 'allow' }

  const targetPath = extractTargetPath(args, sessionState?.cwd)
  if (!targetPath || !isPathInside(targetPath, dataRoot)) {
    return { kind: 'allow' }
  }

  // 1. Subagent write isolation: only brain/<rootSessionId>/scratch/ is writable under <dataRoot>
  if (sessionState?.isSubagent) {
    const allowedScratch = sessionState.scratchDir
    if (!allowedScratch || !isPathInside(targetPath, allowedScratch)) {
      return {
        kind: 'deny',
        reason: getLocaleText(lang, 'guard.subagentWriteDenied', {
          scratchDir: allowedScratch || '<scratchDir>',
          targetPath,
        }),
      }
    }
  }

  // 2. Private key / secret redline for all non-brain paths inside <dataRoot>
  if (!isInBrainArea(targetPath, dataRoot, sessionState)) {
    const content = extractWrittenContent(args)
    const check = detectSecrets(content, extraSecretPatterns)
    if (check.hasSecret) {
      return {
        kind: 'deny',
        reason: getLocaleText(lang, 'guard.secretDetected', {
          targetPath,
          matches: check.matches.join(', '),
        }),
      }
    }
  }

  return { kind: 'allow' }
}

/**
 * True when targetPath lies in a session brain area. Supports both the legacy
 * layout (<dataRoot>/brain/<session>) and the per-platform runtime layout
 * (<dataRoot>/runtime/<platform>/brain/<session>).
 */
function isInBrainArea(targetPath, dataRoot, sessionState) {
  if (!targetPath) return false
  if (sessionState?.brainDir && isPathInside(targetPath, sessionState.brainDir)) return true
  if (sessionState?.scratchDir && isPathInside(targetPath, sessionState.scratchDir)) return true
  if (isPathInside(targetPath, path.join(dataRoot, 'brain'))) return true
  const runtimeRoot = path.join(dataRoot, 'runtime')
  if (isPathInside(targetPath, runtimeRoot)) {
    const rel = toPosixPath(path.relative(canonicalizePath(runtimeRoot), canonicalizePath(targetPath)))
    const segments = rel.split('/')
    if (segments.length >= 2 && segments[1].toLowerCase() === 'brain') return true
  }
  return false
}

/**
 * Pure read-only check for Artifact `requestFeedback: true` review gate.
 * Called during `tools/post-execute` (waterfall) so the notice can be appended
 * immutably to the returned PostToolDecision content.
 */
export function checkArtifactReviewGate({
  toolName,
  args,
  result,
  sessionState,
  dataRoot,
  lang = 'zh',
}) {
  if (result?.isError || result?.ok === false) return { appendNotice: null }
  if (!WRITE_TOOLS.has(toolName)) return { appendNotice: null }

  const targetPath = extractTargetPath(args, sessionState?.cwd)
  if (!targetPath || !isPathInside(targetPath, dataRoot)) {
    return { appendNotice: null }
  }

  if (!isInBrainArea(targetPath, dataRoot, sessionState)) {
    return { appendNotice: null }
  }

  const inSessionBrain = sessionState?.brainDir && isPathInside(targetPath, sessionState.brainDir)
  const inScratch = sessionState?.scratchDir && isPathInside(targetPath, sessionState.scratchDir)
  if (inSessionBrain && !inScratch && targetPath.toLowerCase().endsWith('.md')) {
    const text = safeReadTextSync(targetPath)
    if (text !== null) {
      const { data } = parseFrontmatter(text)
      if (data?.requestFeedback === true) {
        return {
          appendNotice: getLocaleText(lang, 'guard.artifactFeedbackGate', {
            filePath: targetPath,
          }),
        }
      }
    }
  }
  return { appendNotice: null }
}

/**
 * Read-only `tools/result` observer: triggers Git snapshot and skill hot-reload
 * without ever mutating frozen `result`. (Note: `memory_save` enqueues snapshot
 * directly inside the tool execute path to avoid duplicate enqueues.)
 */
export function handleDataRootPostToolUse({
  toolName,
  args,
  result,
  sessionState,
  dataRoot,
  lang = 'zh',
  onSnapshot,
  onSkillsInvalidate,
}) {
  if (result?.isError || result?.ok === false) return { appendNotice: null }
  if (!WRITE_TOOLS.has(toolName)) return { appendNotice: null }

  const targetPath = extractTargetPath(args, sessionState?.cwd)
  if (!targetPath) {
    return { appendNotice: null }
  }

  if (!isPathInside(targetPath, dataRoot)) {
    const targetPosix = toPosixPath(targetPath).toLowerCase()
    if (
      /(?:^|\/)\.agents?\/(?:skills|plugins)(?:\/|$)/.test(targetPosix) ||
      /(?:^|\/)\.agents?\/(?:skills|plugins)\.json$/.test(targetPosix)
    ) {
      onSkillsInvalidate?.()
    }
    return { appendNotice: null }
  }

  if (isInBrainArea(targetPath, dataRoot, sessionState)) {
    return checkArtifactReviewGate({ toolName, args, result, sessionState, dataRoot, lang })
  }

  // Non-brain write inside <dataRoot>: trigger Git snapshot and hot-reload skills if needed
  onSnapshot?.(targetPath)

  const rel = toPosixPath(path.relative(canonicalizePath(dataRoot), targetPath)).toLowerCase()
  if (
    rel.startsWith('skills/') ||
    rel.startsWith('bundles/') ||
    rel === 'skills.json' ||
    rel === 'plugins.json' ||
    rel === 'config.json'
  ) {
    onSkillsInvalidate?.()
  }

  return { appendNotice: null }
}
