export const DEFAULT_RULES_BUDGET_TOKENS = 20000

function isCjkOrFullwidth(cp) {
  return (
    (cp >= 0x3000 && cp <= 0x303f) || // CJK symbols and punctuation
    (cp >= 0x3040 && cp <= 0x30ff) || // Hiragana & Katakana
    (cp >= 0x3400 && cp <= 0x4dbf) || // CJK Extension A
    (cp >= 0x4e00 && cp <= 0x9fff) || // CJK Unified Ideographs
    (cp >= 0xac00 && cp <= 0xd7af) || // Hangul Syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility Ideographs
    (cp >= 0xff00 && cp <= 0xffef) || // Halfwidth and Fullwidth Forms
    (cp >= 0x20000 && cp <= 0x2fa1f)  // CJK Extensions B-F & Compat Supplement
  )
}

function isAsciiAlphaNum(cp) {
  return (
    (cp >= 0x30 && cp <= 0x39) || // 0-9
    (cp >= 0x41 && cp <= 0x5a) || // A-Z
    (cp >= 0x61 && cp <= 0x7a)    // a-z
  )
}

function isAsciiWhitespace(cp) {
  return cp === 0x20 || cp === 0x09 || cp === 0x0a || cp === 0x0d || cp === 0x0b || cp === 0x0c
}

/**
 * Deterministic, zero-dependency token estimator calibrated for modern BPE tokenizers:
 * - ASCII letters/digits & whitespace: ~0.25 tokens/char (~4 chars/token)
 * - ASCII punctuation/symbols (code-heavy): ~0.5 tokens/char
 * - CJK / Hangul / Kana / fullwidth & non-ASCII code points (incl. emoji): ~1.0 token/code point
 */
export function estimateTokens(text) {
  const str = String(text ?? '')
  if (!str) return 0

  let units = 0 // quarter-tokens (1 token = 4 units) to avoid floating-point drift
  for (let i = 0; i < str.length; ) {
    const cp = str.codePointAt(i)
    i += cp > 0xffff ? 2 : 1

    if (cp <= 0x7f) {
      if (isAsciiAlphaNum(cp) || isAsciiWhitespace(cp)) {
        units += 1 // 0.25 token
      } else {
        units += 2 // 0.5 token
      }
    } else if (isCjkOrFullwidth(cp)) {
      units += 4 // 1.0 token
    } else {
      units += 4 // 1.0 token per non-ASCII code point (emoji, accented/other scripts)
    }
  }

  return Math.ceil(units / 4)
}
