const BUILTIN_SECRET_PATTERNS = [
  {
    name: 'pem-private-key',
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/,
  },
  {
    name: 'aws-access-key',
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  },
  {
    name: 'github-token',
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/,
  },
  {
    name: 'anthropic-api-key',
    regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/,
  },
  {
    name: 'openai-or-deepseek-key',
    regex: /\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}\b/,
  },
  {
    name: 'stripe-live-key',
    regex: /\b(?:sk|rk)_live_[0-9A-Za-z]{20,}\b/,
  },
  {
    name: 'google-api-key',
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/,
  },
  {
    name: 'slack-token',
    regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/,
  },
  {
    name: 'jwt-token',
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  },
]

function compileExtraPatterns(extraPatterns) {
  if (!Array.isArray(extraPatterns) || extraPatterns.length === 0) return []
  const compiled = []
  for (let i = 0; i < extraPatterns.length; i++) {
    const raw = extraPatterns[i]
    if (typeof raw !== 'string' || !raw.trim()) continue
    try {
      compiled.push({ name: `custom-secret-${i + 1}`, regex: new RegExp(raw) })
    } catch {
      // Ignore malformed user regex rather than crashing
    }
  }
  return compiled
}

/**
 * Detect private keys or secrets without ever echoing matched secret values.
 */
export function detectSecrets(text, extraPatterns = []) {
  const content = String(text ?? '')
  if (!content) return { hasSecret: false, matches: [] }

  const matches = []
  const patterns = [...BUILTIN_SECRET_PATTERNS, ...compileExtraPatterns(extraPatterns)]
  for (const { name, regex } of patterns) {
    if (regex.test(content)) {
      matches.push(name)
    }
  }

  return {
    hasSecret: matches.length > 0,
    matches,
  }
}
