// Secret scrubbing, for everything a human reads and everything clank writes down: tool calls and
// their output in the transcript, the Terminal panel, a Markdown export, a text file preview, the
// cards built from a repo's config, and the gateway's own warnings.
//
// The model is not filtered. It is the one that has to use a credential the user gave it, so the
// conversation it sees keeps the plain text; the copies the user, the logs and an export can reach
// do not. That is why this runs in the web UI and here, never on the wire to the endpoint.
//
// Keep the block below in step with web/src/lib/redact.ts: tests/redact.test.mjs compares them.

export const MASK = "[redacted]"

const RULES = [
// RULES-BEGIN
  // A private key, header to footer.
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[redacted private key]"],
  // Tokens with a recognisable shape: the prefix stays, so the reader can tell what it was.
  [/\b(gh[pousr]_|github_pat_|glpat-|xox[abposr]-|sk-)[A-Za-z0-9_-]{16,}/g, "$1[redacted]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "AKIA[redacted]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "eyJ[redacted]"],
  // "Authorization: Bearer ..." and a bare bearer token.
  [/(\bAuthorization\s*:\s*)(\w+)\s+[^\s"'\\]+/gi, "$1$2 [redacted]"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, "$1 [redacted]"],
  // A password inside a URL: keep the user, drop the password.
  [/([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+@/gi, "$1[redacted]@"],
  // --password=..., --token ... on a command line.
  [/(\s--?(?:password|passwd|token|api-?key|secret|auth-token)(?:=|\s+))(["']?)[^\s"']+\2/gi, "$1[redacted]"],
  // password=..., OPENCODE_SERVER_PASSWORD=..., "api_key": "..." in output, env dumps and JSON.
  // A value that is only digits is a count (input_tokens: 16600), not a secret.
  [/(\b[A-Za-z0-9_]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret|auth[_-]?token|secret[_-]?key)[A-Za-z0-9_]*["']?\s*[:=]\s*)(["']?)(?=[^\s"'&,;\\)]*[A-Za-z])[^\s"'&,;\\)]{6,}\2/gi, "$1$2[redacted]$2"],
  // sshpass -p ...
  [/(\bsshpass\s+-p\s+)\S+/g, "$1[redacted]"],
// RULES-END
]

/** Every secret shape in a text replaced by a marker, or the text unchanged if there is none. */
export function redact(text) {
  if (typeof text !== "string" || !text) return text
  let out = text
  for (const [re, to] of RULES) out = out.replace(re, to)
  return out
}

// A memory must never hold a credential, and it cannot be masked (the model reads it verbatim), so
// it is refused instead. Detection is looser than masking: a private key header with no footer, or
// the first two segments of a JWT, are enough to refuse a memory but not enough to cut a display.
// Non-global copies, since .test() would otherwise remember its position.
const SHAPES = [
  ...RULES.map(([re]) => new RegExp(re.source, re.flags.replace("g", ""))),
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./,
]

/** True when a text looks like it carries a token, a key or a password. */
export function looksSecret(text) {
  return typeof text === "string" && SHAPES.some((re) => re.test(text))
}
