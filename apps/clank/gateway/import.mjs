// Settings → Tools → Import: MCP servers and permission rules from Claude Code (.mcp.json, settings.json,
// .claude.json) or Codex (config.toml), pasted or picked as a file. A preview says what each part
// becomes; saving writes it once, as the same entries and rules you could have made by hand. Nothing
// keeps following the source file, and clank doesn't look for it: its containers can't see your home.
//
//   exact or not at all   a server or rule that has no exact counterpart here is listed as skipped
//                         with the reason. An imported rule never loosens one you have.
//   secrets               environment values and headers are kept as secrets (mcp.mjs) unless they are
//                         plainly settings. The preview returns their names, never their values.
//   not imported          bypass and approval modes, sandbox settings, hooks, sign-in tokens
import { normalizeEntry } from "./mcp.mjs"
import { looksSecret, redact } from "./redact.mjs"
import { UserError } from "./settings.mjs"

const MAX_TEXT = 512 * 1024
const isObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v)
const isStrings = (v) => Array.isArray(v) && v.every((x) => typeof x === "string")

// ---- TOML ----

/**
 * The part of TOML that Codex's config uses: tables, arrays of tables, dotted and quoted keys, one-line
 * strings, numbers, booleans, arrays and inline tables. Anything else (dates, multi-line strings) is an
 * error that names the line, never a guess.
 */
export function parseToml(text) {
  let i = 0
  const fail = (what) => {
    throw new UserError(`Can't read this TOML, line ${text.slice(0, i).split("\n").length}: ${what}`)
  }
  const space = () => {
    while (text[i] === " " || text[i] === "\t") i++
  }
  const comment = () => {
    if (text[i] === "#") while (i < text.length && text[i] !== "\n") i++
  }
  const blank = () => {
    for (;;) {
      while (i < text.length && /\s/.test(text[i])) i++
      if (text[i] !== "#") return
      comment()
    }
  }
  const lineEnd = () => {
    space()
    comment()
    if (text[i] === "\r") i++
    if (i < text.length && text[i] !== "\n") fail("something is left over at the end of the line")
    i++
  }
  const ESC = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\" }
  const string = () => {
    const quote = text[i]
    if (text.startsWith(quote.repeat(3), i)) fail("multi-line strings aren't supported")
    let out = ""
    for (i++; ; i++) {
      if (i >= text.length || text[i] === "\n") fail("a string isn't closed")
      if (text[i] === quote) return i++, out
      if (quote === "'" || text[i] !== "\\") {
        out += text[i]
        continue
      }
      const c = text[++i]
      if (c === "u" || c === "U") {
        const hex = text.slice(i + 1, i + 1 + (c === "u" ? 4 : 8))
        const code = /^([0-9a-fA-F]{4}|[0-9a-fA-F]{8})$/.test(hex) ? parseInt(hex, 16) : NaN
        if (!(code <= 0x10ffff) || (code >= 0xd800 && code <= 0xdfff)) fail("a bad \\u escape")
        out += String.fromCodePoint(code)
        i += hex.length
      } else if (Object.hasOwn(ESC, c ?? "")) out += ESC[c]
      else fail("an unknown escape in a string")
    }
  }
  const key = () => {
    const parts = []
    for (;;) {
      space()
      if (text[i] === '"' || text[i] === "'") parts.push(string())
      else {
        const m = /^[A-Za-z0-9_-]+/.exec(text.slice(i, i + 200))
        if (!m) fail("a key was expected")
        parts.push(m[0])
        i += m[0].length
      }
      if (parts.at(-1) === "__proto__") fail("that key isn't allowed")
      space()
      if (text[i] !== ".") return parts
      i++
    }
  }
  const value = (depth = 0) => {
    if (depth > 20) fail("too deeply nested")
    const c = text[i]
    if (c === '"' || c === "'") return string()
    if (c === "[") {
      const out = []
      for (i++; ; ) {
        blank()
        if (text[i] === "]") return i++, out
        out.push(value(depth + 1))
        blank()
        if (text[i] === ",") i++
        else if (text[i] !== "]") fail("a comma or ] was expected")
      }
    }
    if (c === "{") {
      const out = {}
      i++
      space()
      if (text[i] === "}") return i++, out
      for (;;) {
        assign(out, depth + 1)
        space()
        if (text[i] === "}") return i++, out
        if (text[i++] !== ",") fail("a comma or } was expected")
      }
    }
    const word = /^[^\s,\]}#]+/.exec(text.slice(i, i + 200))?.[0] ?? ""
    let v
    if (word === "true" || word === "false") v = word === "true"
    else if (/^[+-]?(0|[1-9](_?\d)*)(\.\d(_?\d)*)?([eE][+-]?\d+)?$/.test(word)) v = Number(word.replaceAll("_", ""))
    else fail("a value of a kind that isn't supported")
    i += word.length
    return v
  }
  // Tables made by a [header] or a dotted key may be added to; a value may not be set twice.
  const closed = new WeakSet()
  const step = (at, k) => {
    if (!Object.hasOwn(at, k)) at[k] = {}
    const next = Array.isArray(at[k]) ? at[k].at(-1) : at[k]
    if (!isObject(next) || closed.has(next)) fail(`${k} is set twice`)
    return next
  }
  const assign = (table, depth) => {
    const parts = key()
    if (text[i++] !== "=") fail("an = was expected")
    space()
    const at = parts.slice(0, -1).reduce(step, table)
    if (Object.hasOwn(at, parts.at(-1))) fail(`${parts.at(-1)} is set twice`)
    const v = value(depth)
    if (isObject(v)) closed.add(v)
    at[parts.at(-1)] = v
  }
  const root = {}
  const headers = new Set()
  let table = root
  for (;;) {
    blank()
    if (i >= text.length) return root
    if (text[i] !== "[") {
      assign(table)
      lineEnd()
      continue
    }
    const many = text[i + 1] === "["
    i += many ? 2 : 1
    const parts = key()
    if (!text.startsWith(many ? "]]" : "]", i)) fail("a ] was expected")
    i += many ? 2 : 1
    if (many) {
      const at = parts.slice(0, -1).reduce(step, root)
      const list = (at[parts.at(-1)] ??= [])
      if (!Array.isArray(list) || (list.length && !isObject(list[0]))) fail(`${parts.at(-1)} is set twice`)
      list.push((table = {}))
      // Its sub-tables start over with each element.
      for (const name of headers) if (name.startsWith(JSON.stringify(parts).slice(0, -1))) headers.delete(name)
    } else {
      table = parts.reduce(step, root)
      const name = JSON.stringify(parts)
      if (headers.has(name)) fail(`[${parts.join(".")}] appears twice`)
      headers.add(name)
    }
    lineEnd()
  }
}

// ---- MCP servers ----

const toId = (name) => String(name).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "")
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,60}$/
const SECRET_NAME = /KEY|TOKEN|SECRET|PASS|PWD|AUTH|CRED|PRIVATE|COOKIE|SESSION|SIGN|CERT|DSN|CONN/i
/** A value that is plainly a setting. Everything else is treated as a secret. */
const isSetting = (name, value) =>
  !SECRET_NAME.test(name) && !looksSecret(`${name}=${value}`) && /^(|true|false|on|off|yes|no|\d{1,6}|debug|info|warn|warning|error|production|development|https?:\/\/[^\s@?#]+)$/i.test(value)
/** A path on the computer the file came from: absolute, ~, a drive, or relative to a folder that isn't here. */
const HOST_PATH = /(^|=)(~|[A-Za-z]:[\\/]|\\\\|\.\.?([\\/]|$)|\/(?!workspace(\/|$)))/

// Fields that only tune a server. Leaving one out changes neither what it can do nor what it may be asked.
const TUNING = new Set(["timeout", "alwaysLoad", "description", "startup_timeout_sec", "startup_timeout_ms", "tool_timeout_sec", "required"])
const CLAUDE_FIELDS = new Set(["type", "command", "args", "env", "url", "headers", "disabled", "oauth"])
const CODEX_FIELDS = new Set(["command", "args", "env", "env_vars", "url", "bearer_token_env_var", "http_headers", "env_http_headers", "enabled", "disabled_tools"])

class Skip extends Error {}

function convertServer(name, raw, codex) {
  const skip = (why) => {
    throw new Skip(why)
  }
  if (!isObject(raw)) skip("it isn't a server entry")
  const known = codex ? CODEX_FIELDS : CLAUDE_FIELDS
  const unknown = Object.keys(raw).filter((k) => !known.has(k) && !TUNING.has(k))
  if (unknown.includes("enabled_tools")) skip("it limits which tools may be used, which clank can't keep for a whole server")
  if (unknown.includes("cwd")) skip("it starts in a folder on your computer")
  if (unknown.length) skip(`it uses a setting clank doesn't have: ${unknown.join(", ")}`)
  const notes = Object.keys(raw).filter((k) => TUNING.has(k)).map((k) => `${k} was left out`)
  const type = raw.type ?? (raw.url !== undefined ? "http" : "stdio")
  if (type === "sse") skip("it uses the old SSE transport, which clank doesn't speak")
  if (!["stdio", "http", "streamable-http"].includes(type)) skip("its type isn't one clank knows")
  const remote = type !== "stdio"
  if (remote ? raw.command !== undefined : raw.url !== undefined) skip("it has both a command and a URL")
  const id = toId(name)
  const secretValues = {}
  const secretNames = []
  const environment = {}
  const secret = (key, value) => {
    if (secretNames.includes(key)) skip(`${key} is set twice`)
    secretNames.push(key)
    // A reference to a variable on your computer: only its name comes along.
    if (typeof value === "string" && value && !value.includes("${")) secretValues[key] = value
  }
  const record = (value, what) => {
    if (value === undefined) return []
    if (!isObject(value) || !Object.values(value).every((v) => typeof v === "string")) skip(`its ${what} isn't a list of names and texts`)
    return Object.entries(value)
  }
  const input = { id, title: String(name), type: remote ? "remote" : "local", enabled: codex ? raw.enabled !== false : raw.disabled !== true }

  if (remote) {
    if (typeof raw.url !== "string" || raw.url.includes("${")) skip("its URL isn't a plain URL")
    let url
    try {
      url = new URL(raw.url)
    } catch {
      skip("its URL isn't a plain URL")
    }
    if (url.username || url.password || [...url.searchParams].some(([k, v]) => SECRET_NAME.test(k) || looksSecret(v))) skip("its URL has a secret in it, which the agent could read. Add it by hand with the secret as a header")
    if (/^(localhost|127\.|\[::1\])/.test(url.hostname)) skip("it runs on your own computer, which is a different address from inside clank")
    input.url = raw.url
    const header = (key, value) => {
      const upper = key.toUpperCase().replaceAll("-", "_")
      if (key.includes("_") || !ENV_NAME.test(upper)) skip(`clank can't send a header named ${key}`)
      secret(upper, value)
    }
    for (const [k, v] of record(codex ? raw.http_headers : raw.headers, "headers")) header(k, v)
    for (const [k] of record(raw.env_http_headers, "headers")) header(k)
    if (raw.bearer_token_env_var !== undefined) secret("AUTHORIZATION")
    if (raw.oauth !== undefined) {
      if (!isObject(raw.oauth) || Object.keys(raw.oauth).length) notes.push("its own OAuth client was left out")
      input.auth = "oauth"
    }
    if (raw.env !== undefined || raw.env_vars !== undefined || raw.args !== undefined) skip("it mixes a URL with settings for a command")
  } else {
    if (typeof raw.command !== "string" || !raw.command || (raw.args !== undefined && !isStrings(raw.args))) skip("it has no command")
    let command = [raw.command, ...(raw.args ?? [])]
    // Windows starts npx through cmd; here it starts by itself.
    if (/^cmd(\.exe)?$/i.test(command[0]) && /^\/c$/i.test(command[1] ?? "") && command[2]) command = command.slice(2)
    if (command.some((c) => c.includes("${"))) skip("its command uses a variable of your computer")
    if (looksSecret(` ${command.join(" ")}`)) skip("its command has a secret in it, which the agent could read. Add it by hand with the secret as an environment variable")
    if (command.some((c) => HOST_PATH.test(c))) skip("its command uses a path on your computer, which clank's containers can't see")
    if (/^(docker|podman|wsl|cmd|powershell|pwsh|osascript|open)(\.exe)?$/i.test(command[0])) skip(`${command[0]} isn't available in clank's containers`)
    input.command = command
    for (const [k, v] of record(raw.env, "environment")) {
      if (!ENV_NAME.test(k)) skip(`clank can't set a variable named ${k}`)
      const fallback = /^\$\{\w+:-([^{}]*)\}$/.exec(v)?.[1]
      if (isSetting(k, fallback ?? v)) environment[k] = fallback ?? v
      else secret(k, v)
    }
    if (raw.env_vars !== undefined && !isStrings(raw.env_vars)) skip("its env_vars isn't a list of names")
    for (const k of raw.env_vars ?? []) {
      if (!ENV_NAME.test(k)) skip(`clank can't set a variable named ${k}`)
      secret(k)
    }
    if (raw.headers !== undefined || raw.http_headers !== undefined || raw.oauth !== undefined) skip("it mixes a command with settings for a URL")
  }
  const rules = []
  if (raw.disabled_tools !== undefined) {
    if (!isStrings(raw.disabled_tools)) skip("its disabled_tools isn't a list of names")
    for (const tool of raw.disabled_tools) {
      if (!/^[\w-]+$/.test(tool)) skip("a name in its disabled_tools isn't a tool name")
      rules.push({ action: `${id}_${tool}`, resource: "*", effect: "deny" })
    }
  }
  Object.assign(input, { environment, secretNames, secretValues })
  try {
    normalizeEntry(input)
  } catch (error) {
    skip(error.message)
  }
  return { id, input, notes, rules }
}

// ---- Permission rules ----

/** Claude's file patterns are gitignore's; these are the ones that mean the same as a list of clank's. */
function filePatterns(pattern) {
  let p = pattern
  if (/^(\/\/|~|[A-Za-z]:)/.test(p)) throw new Skip("it names a folder on your computer, which has another path here")
  if (/[\\?[\]!{}]/.test(p) || !p) throw new Skip("its pattern has no exact form here")
  // A lone * or ** anywhere, and no single * inside a path: here * also matches across folders.
  if (p === "*" || p === "**" || p === "/**" || p === "./**") return ["*"]
  let anchored = false
  if (/^\.?\//.test(p)) {
    anchored = true
    p = p.replace(/^\.?\//, "")
  }
  let below = false
  if (p.endsWith("/**")) {
    below = true
    p = p.slice(0, -3)
  } else if (p.endsWith("/")) throw new Skip("its pattern has no exact form here")
  if (p.startsWith("**/") && !anchored) p = p.slice(3)
  else if (p.includes("/") || below) anchored = true
  // A * that ends the pattern takes the rest of the name and, if that is a folder, all of it: so does clank's.
  if (!below && /^[^*]+\*$/.test(p)) return anchored ? [p] : [p, `*/${p}`]
  if (p.includes("*")) {
    // *.pem at any depth is the one wildcard that means the same: a file name's end.
    if (!anchored && !below && /^\*[^*/]+$/.test(p)) return [p, `${p}/*`]
    throw new Skip("its pattern has no exact form here: * would also match across folders")
  }
  const own = below ? [`${p}/*`] : [p, `${p}/*`]
  return anchored ? own : [...own, ...own.map((x) => `*/${x}`)]
}

/** One Claude rule as clank rules, or a Skip with the reason. */
export function convertRule(text, effect) {
  const m = /^([A-Za-z_][\w-]*)(?:\((.*)\))?$/s.exec(String(text).trim())
  if (!m) throw new Skip("it isn't a rule clank understands")
  const [, tool, spec] = m
  const any = spec === undefined || spec === "*"
  const make = (action, resources) => resources.map((resource) => ({ action, resource, effect }))
  if (tool === "Bash") {
    if (any) return make("shell", ["*"])
    if (!spec || /[?\\\n]/.test(spec)) throw new Skip("its pattern has no exact form here")
    const command = spec.endsWith(":*") ? `${spec.slice(0, -2)} *` : spec
    if (command.includes(":*")) throw new Skip("its pattern has no exact form here")
    return make("shell", [command])
  }
  if (tool === "Read" || tool === "Edit") return make(tool.toLowerCase(), any ? ["*"] : filePatterns(spec))
  if (tool === "Write" || tool === "MultiEdit" || tool === "NotebookEdit") throw new Skip("clank has one rule for every way of changing a file: use Edit")
  if (tool === "WebSearch" && any) return make("websearch", ["*"])
  if (tool === "WebFetch") {
    if (any) return make("webfetch", ["*"])
    const host = /^domain:([a-z0-9-]+(\.[a-z0-9-]+)+)$/i.exec(spec)?.[1]?.toLowerCase()
    if (!host) throw new Skip("its pattern has no exact form here")
    if (effect !== "allow") throw new Skip("a rule on addresses can be got around. Block the site in Internet & sandbox instead")
    return make("webfetch", [`https://${host}`, `https://${host}/*`])
  }
  if (tool === "Skill" && spec && /^[\w-]+$/.test(spec)) return make("skill", [spec])
  const mcp = /^mcp__(.+?)__([\w-]+)$/.exec(tool)
  if (mcp && spec === undefined) return make(`${toId(mcp[1])}_${mcp[2]}`, ["*"])
  if (tool.startsWith("mcp__")) throw new Skip("a rule for a whole server is set with the server's agents, in Tools")
  throw new Skip("clank has no tool with this name")
}

const RENAMED = { bash: "shell", write: "edit", patch: "edit", apply_patch: "edit", task: "subagent" }
/** The rules in an opencode.json section, native and in the older `permission` form, in the order they apply. */
function existing(section) {
  const out = []
  const old = section?.permission
  if (typeof old === "string") out.push({ action: "*", resource: "*", effect: old })
  else if (isObject(old))
    for (const [key, rule] of Object.entries(old)) {
      const action = RENAMED[key] ?? key
      if (typeof rule === "string") out.push({ action, resource: "*", effect: rule })
      else if (isObject(rule)) for (const [resource, effect] of Object.entries(rule)) out.push({ action, resource, effect })
    }
  for (const r of Array.isArray(section?.permissions) ? section.permissions : []) if (r?.action) out.push({ ...r, resource: r.resource ?? "*" })
  return out
}

/** Whether some text matches both patterns (* is any text, ? any character; a final " *" is optional). */
export function overlaps(a, b) {
  const forms = (p) => (p.endsWith(" *") ? [p, p.slice(0, -2)] : [p])
  const meet = (x, y) => {
    let row = Array(y.length + 1).fill(false)
    row[0] = true
    for (let j = 1; j <= y.length; j++) row[j] = row[j - 1] && y[j - 1] === "*"
    for (let i = 1; i <= x.length; i++) {
      const next = [row[0] && x[i - 1] === "*"]
      for (let j = 1; j <= y.length; j++) {
        const [c, d] = [x[i - 1], y[j - 1]]
        if (c === "*" || d === "*") next[j] = row[j] || next[j - 1] || row[j - 1]
        else next[j] = row[j - 1] && (c === d || c === "?" || d === "?")
      }
      row = next
    }
    return row[y.length]
  }
  return forms(a).some((x) => forms(b).some((y) => meet(x, y)))
}

const STRICT = { allow: 0, ask: 1, deny: 2 }
// opencode's own rules for Build (packages/schema/src/agent.ts): it asks before reading .env files.
const BUILT_IN = [
  { action: "read", resource: "*.env", effect: "ask" },
  { action: "read", resource: "*.env.*", effect: "ask" },
]
/** What every agent that can work on code may do already, so asking first is never looser. Not so for edits: Plan can't. */
const EVERYWHERE = new Set(["shell", "read", "webfetch", "websearch"])

/** The rule you have that an imported one would loosen, if any. */
function stricter(config, rule) {
  const agents = ["build", "general"].flatMap((id) => [...existing(config.agent?.[id]), ...existing(config.agents?.[id])])
  return [...BUILT_IN, ...existing(config), ...agents].find((r) => STRICT[r.effect] > STRICT[rule.effect] && overlaps(r.action, rule.action) && overlaps(r.resource, rule.resource))
}

/**
 * opencode.json with the rules added. The last matching rule wins there, and in Claude deny beats ask
 * beats allow, so they go in as allow, ask, deny. Allows are for Build only: opencode applies top-level
 * rules after each agent's own, so there they would let Plan edit. Denies are for every agent.
 */
export function mergeRules(config, rules) {
  const next = { ...config, agents: { ...(config.agents ?? {}) } }
  if (config.permissions !== undefined && !Array.isArray(config.permissions)) throw new UserError("permissions in opencode.json isn't a list. Fix it in Settings → Permissions first.")
  const same = (a) => (b) => a.action === b.action && a.resource === b.resource && a.effect === b.effect
  const add = (list, more) => {
    const fresh = more.filter((r, n) => more.findIndex(same(r)) === n)
    // Moved to the end when it's there already, so its place is right again.
    return [...(list ?? []).filter((r) => !fresh.some(same(r))), ...fresh]
  }
  const addTo = (id, more) => {
    if (more.length) next.agents[id] = { ...(next.agents[id] ?? {}), permissions: add(next.agents[id]?.permissions, more) }
  }
  const of = (effect) => rules.filter((r) => r.effect === effect)
  const wide = of("ask").filter((r) => EVERYWHERE.has(r.action))
  const narrow = of("ask").filter((r) => !EVERYWHERE.has(r.action))
  const deny = of("deny")
  if (wide.length + deny.length) next.permissions = add(config.permissions, [...wide, ...deny])
  addTo("build", [...of("allow"), ...of("ask"), ...deny])
  addTo("general", narrow)
  // Agents with rules of their own apply those after the top-level ones.
  const own = Object.keys(next.agents).filter((id) => id !== "build" && Array.isArray(next.agents[id]?.permissions))
  for (const id of new Set(["chat", "chat_offline", ...own])) addTo(id, deny)
  if (!Object.keys(next.agents).length) delete next.agents
  return next
}

// ---- The import ----

/** Everything a file becomes: servers to add, rules to add, and what is left out and why. */
export function planImport(text, { config = {}, serverIds = [] } = {}) {
  if (typeof text !== "string" || !text.trim()) throw new UserError("Paste the file's content first")
  if (text.length > MAX_TEXT) throw new UserError("That file is too large to be a settings file")
  const body = text.replace(/^\uFEFF/, "")
  let source
  const codex = !body.trimStart().startsWith("{")
  if (codex) source = parseToml(body)
  else
    try {
      source = JSON.parse(body)
    } catch {
      // Node's message quotes the text, which may hold a secret.
      throw new UserError("That isn't valid JSON")
    }
  const servers = []
  const rules = []
  const skipped = []
  const taken = new Set(serverIds)
  const attempt = (kind, name, run) => {
    try {
      run()
    } catch (error) {
      if (!(error instanceof Skip)) throw error
      skipped.push({ kind, name, reason: error.message })
    }
  }

  const list = codex ? source.mcp_servers : source.mcpServers
  if (list !== undefined && !isObject(list)) throw new UserError(`${codex ? "mcp_servers" : "mcpServers"} isn't a list of servers`)
  const addRules = (converted, from) => {
    for (const rule of converted) {
      const kept = stricter(config, rule)
      if (kept) throw new Skip(`a stricter rule stays in place: ${kept.effect} ${kept.action} ${kept.resource}`)
    }
    const search = converted.some((r) => r.action === "read" && r.effect !== "allow")
    rules.push({ from, rules: converted, ...(search ? { note: "Search and shell commands can still show these files." } : {}) })
  }
  for (const [name, raw] of Object.entries(list ?? {}))
    attempt("server", name, () => {
      const server = convertServer(name, raw, codex)
      if (taken.has(server.id)) throw new Skip(`${server.id} is already added`)
      taken.add(server.id)
      servers.push(server)
    })

  const permissions = codex ? undefined : source.permissions
  if (permissions !== undefined && !isObject(permissions)) throw new UserError("permissions isn't an object")
  for (const effect of ["allow", "ask", "deny"]) {
    const entries = permissions?.[effect]
    if (entries === undefined) continue
    if (!isStrings(entries)) throw new UserError(`permissions.${effect} isn't a list of rules`)
    for (const entry of entries)
      attempt("rule", redact(`${effect} ${entry}`), () => {
        if (looksSecret(entry)) throw new Skip("it has a secret in it, which the agent could read")
        addRules(convertRule(entry, effect), `${effect} ${entry}`)
      })
  }

  // Everything else in the file is named, so nothing seems to have come along that didn't.
  const REASON = {
    defaultMode: "clank has its own modes",
    approval_policy: "clank has its own modes",
    sandbox_mode: "clank's container is the sandbox",
    sandbox_workspace_write: "clank's container is the sandbox",
    sandbox: "clank's container is the sandbox",
    additionalDirectories: "folders are shared with clank in Folders",
  }
  const used = new Set(["$schema", "mcpServers", "mcp_servers", ...(codex ? [] : ["permissions"])])
  const rest = [...Object.keys(source).filter((k) => !used.has(k)), ...Object.keys(permissions ?? {}).filter((k) => !["allow", "ask", "deny"].includes(k))]
  for (const name of rest) skipped.push({ kind: "setting", name, reason: REASON[name] ?? "not imported" })
  if (list === undefined && permissions === undefined) throw new UserError("There are no MCP servers or permission rules in that file")
  return { format: codex ? "codex" : "claude", servers, rules, skipped }
}

export function createImport({ settings, mcp }) {
  function plan(text) {
    let config
    try {
      config = JSON.parse(settings.readOpencodeConfig())
    } catch {
      throw new UserError("opencode.json can't be read. Fix it in Settings → Permissions first.")
    }
    const inConfig = isObject(config.mcp) ? [...Object.keys(config.mcp), ...Object.keys(isObject(config.mcp.servers) ? config.mcp.servers : {})] : []
    return { config, ...planImport(text, { config, serverIds: [...Object.keys(settings.get().mcp ?? {}), ...inConfig, "clank", "servers"] }) }
  }
  /** What the browser is shown. Secret values stay out, also of what it sent itself. */
  const view = ({ format, servers, rules, skipped }) => ({
    format,
    servers: servers.map(({ id, input, notes, rules }) => ({
      id,
      title: input.title,
      type: input.type,
      command: input.command,
      url: input.url,
      environment: input.environment,
      secrets: input.secretNames.map((name) => ({ name, hasValue: Object.hasOwn(input.secretValues, name) })),
      enabled: input.enabled,
      notes: [...notes, ...rules.map((r) => `its tool ${r.action.slice(id.length + 1)} stays off`)],
    })),
    rules,
    skipped,
  })
  return {
    preview: (body) => view(plan(body.text)),
    /** Adds the picked servers (`servers`: ids) and, with `rules`, every rule of the preview. */
    async save(body) {
      const { config, ...found } = plan(body.text)
      const ids = isStrings(body.servers) ? body.servers : []
      const servers = found.servers.filter((s) => ids.includes(s.id))
      if (servers.length !== new Set(ids).size) throw new UserError("The servers changed since the preview. Preview it again.", 409)
      const rules = [...(body.rules === true ? found.rules.flatMap((r) => r.rules) : []), ...servers.flatMap((s) => s.rules)]
      if (!servers.length && !rules.length) throw new UserError("Nothing is picked")
      // Rules first: a server's tools that stay off are off before it starts.
      if (rules.length) settings.writeOpencodeConfig(JSON.stringify(mergeRules(config, rules), null, 2) + "\n")
      const list = servers.length ? await mcp.saveAll(servers.map((s) => s.input)) : await mcp.list()
      return { added: servers.map((s) => s.id), rules: rules.length, mcp: list }
    },
  }
}
