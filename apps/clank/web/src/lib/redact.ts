// Secret scrubbing for the browser: the transcript, the tool rows, the Terminal panel, a Markdown
// export, a text file preview and session titles. The model still sees the plain text - it is the
// one that has to use a credential it was given - but nothing the user reads does.
//
// Keep the block below in step with gateway/redact.mjs: tests/redact.test.mjs compares them.

export const MASK = "[redacted]"

const RULES: [RegExp, string][] = [
// RULES-BEGIN
  // Every repeat that a long line could restart again and again has a limit: these run on whole files.
  // A private key, header to footer.
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]{0,20000}?-----END [A-Z ]*PRIVATE KEY-----/g, "[redacted private key]"],
  // Tokens with a recognisable shape: the prefix stays, so the reader can tell what it was.
  [/\b(gh[pousr]_|github_pat_|glpat-|xox[abposr]-|sk-)[A-Za-z0-9_-]{16,}/g, "$1[redacted]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "AKIA[redacted]"],
  [/\beyJ[A-Za-z0-9_-]{8,2048}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "eyJ[redacted]"],
  // "Authorization: Bearer ..." and a bare bearer token.
  [/(\bAuthorization\s*:\s*)(\w+)\s+[^\s"'\\]+/gi, "$1$2 [redacted]"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, "$1 [redacted]"],
  // A password inside a URL: keep the user, drop the password.
  [/([a-z][a-z0-9+.-]{0,30}:\/\/[^\s:/@]+:)[^\s@/]+@/gi, "$1[redacted]@"],
  // --password=..., --token ... on a command line.
  [/(\s--?(?:password|passwd|token|api-?key|secret|auth-token)(?:=|\s+))(["']?)[^\s"']+\2/gi, "$1[redacted]"],
  // password=..., OPENCODE_SERVER_PASSWORD=..., "api_key": "..." in output, env dumps and JSON.
  // A value that is only digits is a count (input_tokens: 16600), not a secret.
  [/((?:password|passwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret|auth[_-]?token|secret[_-]?key)[A-Za-z0-9_]{0,100}["']?\s*[:=]\s*)(["']?)(?=[^\s"'&,;\\)]*[A-Za-z])[^\s"'&,;\\)]{6,}\2/gi, "$1$2[redacted]$2"],
  // sshpass -p ...
  [/(\bsshpass\s+-p\s+)\S+/g, "$1[redacted]"],
// RULES-END
]

/** Every secret shape in a text replaced by a marker, or the text unchanged if there is none. */
export function redact(text: string | undefined | null): string {
  if (typeof text !== "string" || !text) return ""
  let out = text
  for (const [re, to] of RULES) out = out.replace(re, to)
  return out
}
