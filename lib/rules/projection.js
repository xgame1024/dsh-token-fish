import { DEFAULT_RULES_BUDGET_TOKENS, estimateTokens } from '../core/tokens.js'

function matchesRuleSelector(rule, selectors) {
  if (!selectors || selectors.size === 0) return false
  return (
    selectors.has(rule.name) ||
    selectors.has(rule.id) ||
    selectors.has(rule.baseName) ||
    selectors.has(`${rule.baseName}.md`)
  )
}

/**
 * Project discovered rules into prompt sections while enforcing the non-builtin
 * aggregate token budget (default 20,000 tokens).
 *
 * Budget policy:
 * - Built-in `plugin` rules are exempt and always inlined in full.
 * - Non-builtin `always_on` rules are ordered by:
 *   explicit `config.alwaysOnRules` > tier priority (workspace nearest > project > user > bundle).
 * - Strict priority demotion: once a higher-priority rule exceeds the remaining budget, it and all
 *   subsequent lower-priority rules are demoted in full (never truncated) to the index with absolute
 *   path so a smaller lower-priority rule never jumps ahead of a demoted higher-priority rule.
 */
export function projectRules(rules, config = {}) {
  const rulesBudget = typeof config.rulesBudget === 'number' && config.rulesBudget >= 0
    ? config.rulesBudget
    : DEFAULT_RULES_BUDGET_TOKENS
  const disableSet = new Set(config.disableRules || [])
  const alwaysOnSet = new Set(config.alwaysOnRules || [])
  const ignoreAlwaysOnTiers = new Set(config._ignoreAlwaysOnTiers || [])

  const disabled = []
  const inlinedBuiltin = []
  const alwaysOnCandidates = []
  const onDemand = []
  const globRules = []
  const manual = []

  for (const rule of rules) {
    if (matchesRuleSelector(rule, disableSet)) {
      disabled.push(rule)
      continue
    }

    const explicitAlwaysOn = !ignoreAlwaysOnTiers.has(rule.tier) && matchesRuleSelector(rule, alwaysOnSet)
    const effectiveTrigger = explicitAlwaysOn ? 'always_on' : rule.trigger

    if (rule.isBuiltin && effectiveTrigger === 'always_on') {
      inlinedBuiltin.push({ ...rule, effectiveTrigger, explicitAlwaysOn })
      continue
    }

    if (effectiveTrigger === 'always_on') {
      alwaysOnCandidates.push({ ...rule, effectiveTrigger, explicitAlwaysOn })
    } else if (effectiveTrigger === 'model_decision') {
      onDemand.push({ ...rule, effectiveTrigger })
    } else if (effectiveTrigger === 'glob') {
      globRules.push({ ...rule, effectiveTrigger })
    } else {
      manual.push({ ...rule, effectiveTrigger })
    }
  }

  // Sort non-builtin always_on candidates: explicit config alwaysOnRules first, then discovery order
  alwaysOnCandidates.sort((a, b) => {
    const aExp = a.explicitAlwaysOn ? 0 : 1
    const bExp = b.explicitAlwaysOn ? 0 : 1
    if (aExp !== bExp) return aExp - bExp
    return a.order - b.order
  })

  const inlinedNonBuiltin = []
  const demoted = []
  let nonBuiltinTokensUsed = 0
  let nonBuiltinBytesUsed = 0
  let budgetExhausted = false

  for (const rule of alwaysOnCandidates) {
    const ruleTokens = typeof rule.tokens === 'number' && Number.isFinite(rule.tokens)
      ? rule.tokens
      : estimateTokens(rule.body)
    const normalizedRule = rule.tokens === ruleTokens ? rule : { ...rule, tokens: ruleTokens }

    if (!budgetExhausted && nonBuiltinTokensUsed + ruleTokens <= rulesBudget) {
      inlinedNonBuiltin.push(normalizedRule)
      nonBuiltinTokensUsed += ruleTokens
      nonBuiltinBytesUsed += rule.bytes || 0
    } else {
      budgetExhausted = true
      demoted.push({ ...normalizedRule, demotedReason: 'budget' })
    }
  }

  const normalizedBuiltin = inlinedBuiltin.map(r => {
    const ruleTokens = typeof r.tokens === 'number' && Number.isFinite(r.tokens)
      ? r.tokens
      : estimateTokens(r.body)
    return r.tokens === ruleTokens ? r : { ...r, tokens: ruleTokens }
  })
  const builtinTokens = normalizedBuiltin.reduce((sum, r) => sum + r.tokens, 0)
  const builtinBytes = normalizedBuiltin.reduce((sum, r) => sum + (r.bytes || 0), 0)

  return {
    rulesBudget,
    rulesBudgetUnit: 'tokens',
    nonBuiltinTokensUsed,
    builtinTokens,
    nonBuiltinBytesUsed,
    builtinBytes,
    inlinedBuiltin: normalizedBuiltin,
    inlinedNonBuiltin,
    inlined: [...normalizedBuiltin, ...inlinedNonBuiltin],
    demoted,
    onDemand,
    indexEntries: [...demoted, ...onDemand],
    globRules,
    manual,
    disabled,
  }
}

export function renderRuleBodies(projection) {
  const blocks = []
  for (const rule of projection.inlined) {
    const header = `### [${rule.tier}${rule.bundleName ? `:${rule.bundleName}` : ''}] ${rule.name}`
    blocks.push(`${header}\n\n${rule.body}`)
  }
  return blocks.join('\n\n---\n\n')
}

export function renderRuleIndex(projection) {
  if (!projection.indexEntries || projection.indexEntries.length === 0) return ''
  const lines = [
    'The following rules are available on demand. Read the full file with native `read` when relevant:',
  ]
  for (const rule of projection.indexEntries) {
    const tag = rule.demotedReason === 'budget' ? ' [demoted: budget]' : ''
    const desc = rule.description ? ` — ${rule.description}` : ''
    lines.push(`- **${rule.name}** (${rule.tier}${tag})${desc} → \`${rule.filePath}\``)
  }
  return lines.join('\n')
}
