// Secret scrubbing, for everything a human reads and everything clank writes down: tool calls and
// their output in the transcript, the Terminal panel, a Markdown export, a text file preview, the
// cards built from a repo's config, and the gateway's own warnings.
//
// The chat's model is not filtered. It is the one that has to use a credential the user gave it, so
// the conversation it sees keeps the plain text; the copies the user, the logs and an export can
// reach do not. The one exception on the wire is a summary written by a model on another service
// (`redactChat`): it only has to describe the work, never to use a credential.
//
// Keep the block below in step with web/src/lib/redact.ts: tests/redact.test.mjs compares them.

export const MASK = "[redacted]"

const RULES = [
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

const SECRET_KEY = /password|passwd|secret|token|api[_-]?key|access[_-]?key|authorization|private[_-]?key/i
// Cut-off keys and tokens, which the display rules let through: here a false alarm costs nothing.
const CUT_OFF = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*$/, "[redacted private key]"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.?/g, "eyJ[redacted]"],
]
const strict = (text) => CUT_OFF.reduce((out, [re, to]) => out.replace(re, to), redact(text))

function walk(value, key = "") {
  if (typeof value === "string") {
    // {"token": "abc123def"}: only the name says what it is. A number of tokens is not a secret.
    if (SECRET_KEY.test(key) && /[A-Za-z]/.test(value) && /^\S{6,}$/.test(value)) return MASK
    return strict(value)
  }
  if (Array.isArray(value)) return value.map((item) => walk(item, key))
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, k)]))
  return value
}

/** A tool call's arguments, JSON in a string: masked inside, so it still parses. */
function redactArguments(text) {
  try {
    return JSON.stringify(walk(JSON.parse(text)))
  } catch {
    return strict(text)
  }
}

/**
 * A chat completions request with every secret we can recognise masked and its pictures left out
 * (nothing here can look inside one). Message structure and tool call ids stay as they were.
 */
export function redactChat(body) {
  const content = (value) =>
    typeof value === "string"
      ? strict(value)
      : Array.isArray(value)
        ? value.map((part) => (part?.type === "text" ? { ...part, text: strict(part.text) } : { type: "text", text: "[attachment left out]" }))
        : value
  const messages = (Array.isArray(body?.messages) ? body.messages : []).map((m) => ({
    ...m,
    ...(m.content !== undefined ? { content: content(m.content) } : {}),
    ...(typeof m.reasoning_content === "string" ? { reasoning_content: strict(m.reasoning_content) } : {}),
    ...(typeof m.reasoning === "string" ? { reasoning: strict(m.reasoning) } : {}),
    ...(Array.isArray(m.tool_calls)
      ? { tool_calls: m.tool_calls.map((c) => ({ ...c, function: { ...c.function, arguments: redactArguments(String(c.function?.arguments ?? "")) } })) }
      : {}),
  }))
  for (const m of messages) delete m.reasoning_details
  return { ...body, messages }
}
