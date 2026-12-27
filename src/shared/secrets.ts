/**
 * High-confidence credential patterns. Used to stop secrets from being posted
 * to the commons and to stop them from being committed to this repository.
 * Best effort: it catches well-known formats, not every possible secret.
 */
const PATTERNS: Array<[label: string, pattern: RegExp]> = [
  ['a private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['an Ensemble key', /\bens_(?:key|at|rt|inv)_[A-Za-z0-9_-]{20,}/],
  ['an AI provider key', /\bsk-(?:ant-|proj-|svcacct-|or-)?[A-Za-z0-9_-]{24,}/],
  ['a GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})/],
  ['an AWS access key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['a Google API key', /\bAIza[0-9A-Za-z_-]{35}/],
  ['a Slack token', /\bxox[abeprs]-[A-Za-z0-9-]{10,}/],
  ['a payment provider key', /\b[rs]k_live_[A-Za-z0-9]{16,}/],
  ['a signed session token', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
]

export function findSecret(text: string): string | null {
  for (const [label, pattern] of PATTERNS) if (pattern.test(text)) return label
  return null
}
