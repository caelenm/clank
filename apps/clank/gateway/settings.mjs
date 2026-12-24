// clank's settings and everything derived from them:
//
//   /state/settings.json            the settings themselves (no secrets), gateway-only volume
//   /state/secrets/*                the endpoints' API keys and remote MCP servers' secrets: the
//                                   gateway adds them on the way out (sandboxproxy.mjs)
//   /state/git-credentials          one https://user:token@host line per remote, added the same way
//   /config/opencode/opencode.json  provider blocks pointing at the gateway, model and small_model
//   /config/gitconfig               url.insteadOf to the gateway, safe.directory, commit identity
//   /egress/rules.conf              Squid rules: who may use the proxy and where they may go
//   /egress/socks.json              the SOCKS5 proxy public web traffic goes through, when it is on
//
// The server container mounts /config but never /state or /egress, so the agent can't read a key
// or widen its own network access. (Without a sandbox URL, in tests, keys and git credentials are
// in /config as before 0.4.25.)
import fs from "node:fs"
import { REPLAY_MODES } from "./efficiency.mjs"
import { SOCKS_DEFAULT, normalizeSocks } from "./socks.mjs"
import { contextTrimFile, featureConfig, normalizeCompaction, normalizeSearch, normalizeSubagents, readerModel, subagentLimitFile } from "./features.mjs"
import path from "node:path"
import crypto from "node:crypto"

export const PROVIDER_ID = "clank"
// Umbrel's SearXNG app: its alias on the app network, then its container name.
export const SEARXNG_DEFAULT = "http://searxng-web:8080"
export const SEARXNG_CANDIDATES = [SEARXNG_DEFAULT, "http://searxng_web_1:8080"]

export const defaults = () => ({
  version: 1,
  internet: false,
  // "off": model endpoint and git hosts only; "registries": plus package registries; "on": the web
  egress: "off",
  // Hosts a pack keeps after its install (opted in on the install card), by pack id
  packHosts: {},
  // MCP servers clank manages in opencode.json (Settings → Tools), and remote ones' hosts
  mcp: {},
  mcpHosts: [],
  // Hosts the user allowed when the agent asked (egress_request)
  allowedHosts: [],
  personalization: { name: "", useMemories: true, agentMemories: true },
  endpoint: {
    name: "",
    baseURL: "",
    headers: {},
    models: [],
    defaultModel: "",
    smallModel: "",
    hasKey: false,
  },
  // More OpenAI-compatible endpoints, each with its own provider block ("clank-<id>") and key.
  endpoints: [],
  // Global picks, as "<providerID>/<modelID>" ("" for none). Bare ids mean the first endpoint.
  defaultModel: "",
  // New Chat sessions' model ("" = the same as defaultModel, which is Code's and opencode's own).
  chatModel: "",
  smallModel: "",
  remotes: [],
  stt: { provider: "off", baseURL: "", model: "whisper-1", hasKey: false },
  tts: { provider: "off", voice: "af_heart", speed: 1, baseURL: "", model: "tts-1", externalVoice: "alloy", hasKey: false },
  newBranchPerSession: false,
  // Each Code session in a repo works in its own git worktree (server-api.mjs worktreeAdd).
  worktreePerSession: true,
  // Settings → Agents: opencode's subagents (off until opted in), how many at once, their model
  subagents: { enabled: false, max: 4, model: "" },
  // Settings → Search: opencode's own web search, or the user's SearXNG through clank's tool
  // Umbrel's SearXNG app is found and used on its own until you pick a provider (`chosen`).
  search: { provider: "builtin", searxngURL: SEARXNG_DEFAULT, chosen: false },
  // Settings → Model endpoint → Compaction: opencode's own; percent full when it runs, and the
  // model that writes the summary ("" for automatic: the cheapest by input rate). `strategy`:
  // "auto" trims self-hosted endpoints' history with no model call and summarizes remote ones';
  // "trim" or "summarize" does that everywhere (OPENCODE_CONTEXT_TRIM_FILE, patches/0007).
  // `budget` and `promptBudget` cap input tokens per request and per prompt for remote endpoints in
  // input token efficiency mode (an opt-in per endpoint, `efficiency`; patches/0008 to 0011); 0
  // turns one off. `reader`: a self-hosted model ("<providerID>/<model>") that reads big tool
  // results for them and runs the explore subagent ("" for none).
  compaction: { auto: true, percent: 90, model: "", strategy: "auto", budget: 24000, promptBudget: 300000, reader: "" },
  // Settings → Model endpoints → Usage: a weekly input-token allowance to show spending against
  // (0 = none), and the weekday it resets on (0 = Sunday … 6 = Saturday, UTC).
  usage: { weeklyCap: 0, resetDay: 1 },
  // Settings → Interface
  ui: { sidePanel: true },
  // Settings → Git: Gitea remotes whose CI and pull requests clank watches, by remote id
  ciWatch: {},
  // Settings → Internet & sandbox: the network kill switch. Only self-hosted model endpoints
  // (Ollama) stay reachable: no git hosts, Kiwix, SearXNG, local services or public web.
  offline: false,
  // The SOCKS5 proxy the agent's public web traffic goes through. Its password is in /state/socks-password.
  socks: { ...SOCKS_DEFAULT },
  // Docker-network addresses (such as kiwix_web_1:8080) reachable whenever the kill switch is off.
  localServices: [],
  // Offline library (Kiwix) for the /kiwix and /wiki skills: where the agent reaches it, and
  // where your browser does (for the links in its answers; empty = no links).
  kiwix: { url: "http://kiwix_web_1:8080", publicUrl: "" },
})

export function writeFileAtomic(file, text, mode = 0o644) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`
  fs.writeFileSync(tmp, text, { mode })
  fs.chmodSync(tmp, mode)
  fs.renameSync(tmp, file)
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"))
  } catch {
    return fallback
  }
}

// ---------------------------------------------------------------------------------------------
// URLs and hosts

export function parseUrl(text) {
  try {
    const url = new URL(String(text).trim())
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined
    return url
  } catch {
    return undefined
  }
}

/** The same URL, ignoring a trailing slash. */
export const sameUrl = (a, b) => Boolean(a && b && a.href.replace(/\/+$/, "") === b.href.replace(/\/+$/, ""))

/**
 * Headers for a call to the model endpoint. The saved key and headers go only to the saved
 * endpoint: testing another URL (Settings, before saving) uses only what was typed with it, so
 * no request can send the saved key to an address of its choosing.
 */
export function endpointHeaders(input = {}, saved = { headers: {}, apiKey: "" }, sameEndpoint = true) {
  const typed = typeof input.apiKey === "string" && input.apiKey ? input.apiKey : ""
  const key = typed || (sameEndpoint ? saved.apiKey : "")
  return {
    "content-type": "application/json",
    ...(input.headers ?? (sameEndpoint ? saved.headers : undefined) ?? {}),
    ...(key ? { authorization: `Bearer ${key}` } : {}),
  }
}

/** A saved endpoint by id; no id means the first one. An id not saved yet is none. */
export const savedEndpoint = (endpoints, id) => (id ? endpoints.find((e) => e.id === id) : endpoints[0])

/**
 * Where a call to a model endpoint goes and with which headers. `input` comes from Settings (an
 * endpoint id, and the URL, key and headers in the form, saved or not). The saved key and headers
 * of that endpoint are sent only to that endpoint's saved URL.
 */
export function endpointRequest(endpoints, apiKey, input = {}) {
  const endpoint = savedEndpoint(endpoints, input.endpointId)
  const stored = parseUrl(endpoint?.baseURL ?? "")
  const base = input.baseURL ? parseUrl(input.baseURL) : stored
  const saved = { headers: endpoint?.headers ?? {}, apiKey: endpoint ? apiKey(endpoint.id) : "" }
  return { base, headers: endpointHeaders(input, saved, sameUrl(base, stored)) }
}

export function hostEntry(text) {
  const url = parseUrl(text)
  if (!url) return undefined
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80
  return { host: url.hostname.toLowerCase().replace(/^\[|\]$/g, ""), port }
}

// Underscores are allowed: Docker names containers like gitea_server_1.
const HOST_RE = /^[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?)*$/
export const isHostName = (h) => HOST_RE.test(h)
const isIPv4 = (h) => /^\d{1,3}(\.\d{1,3}){3}$/.test(h)

/** A local service for fully offline mode: a host (container name or IP) and its port. */
export function normalizeLocalService(input) {
  const host = String(input?.host ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "")
  const port = Number(input?.port)
  if (!(HOST_RE.test(host) || isIPv4(host))) throw new UserError("Host: a container name such as kiwix_web_1, or an IP address")
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UserError("Port: 1 to 65535")
  return { host, port }
}

/** The whole local services list, checked and deduplicated, in the order given. */
export function normalizeLocalServices(list) {
  if (!Array.isArray(list)) throw new UserError("services must be a list")
  const out = []
  const seen = new Set()
  for (const item of list) {
    const entry = normalizeLocalService(item)
    const key = `${entry.host}:${entry.port}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(entry)
  }
  if (out.length > 32) throw new UserError("At most 32 local services")
  return out
}

/** The offline library's addresses: where the agent reaches Kiwix, and where your browser does. */
export function normalizeKiwix(input, current) {
  const next = { ...current }
  for (const [key, label] of [["url", "Kiwix URL"], ["publicUrl", "Public Kiwix URL"]]) {
    if (input?.[key] === undefined) continue
    const text = String(input[key]).trim()
    const url = text ? parseUrl(text) : undefined
    if (text && !url) throw new UserError(`${label} must be an http(s) URL, e.g. http://kiwix_web_1:8080`)
    next[key] = url ? url.href.replace(/\/+$/, "") : ""
  }
  return next
}

// ---------------------------------------------------------------------------------------------
// Egress rules

/** Package registries opened by the "Registries only" mode (plus installed packs' own). */
export const REGISTRIES = [
  "pypi.org",
  "files.pythonhosted.org",
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "crates.io",
  "index.crates.io",
  "static.crates.io",
  "proxy.golang.org",
  "sum.golang.org",
  "conda.anaconda.org",
  "repo.maven.apache.org",
]

const mergeEntries = (entries) => {
  const byHost = new Map()
  for (const e of entries) {
    const ports = byHost.get(e.host) ?? new Set()
    ports.add(e.port)
    byHost.set(e.host, ports)
  }
  return [...byHost].map(([host, ports]) => ({ host, ports: [...ports].sort((a, b) => a - b) }))
}

/**
 * The always-reachable hosts in two parts. `configured` are addresses the user typed into
 * Settings (endpoint, git remotes, MCP servers, SearXNG, Kiwix): they may be private (Ollama on
 * the LAN, Gitea on Umbrel's network), so they come before the private-address deny. `public` are
 * hosts the agent asked for or a pack keeps: their names come from elsewhere and could resolve to
 * a private address, so they only ever reach public ones.
 */
export function allowlistParts(settings) {
  // Every model endpoint (Settings → Model endpoints), then every git remote.
  const all = [settings.endpoint, ...(settings.endpoints ?? [])].filter((e) => e?.baseURL)
  const endpoints = all.map((e) => e.baseURL)
  // The kill switch keeps only self-hosted endpoints (Ollama on the LAN or on Umbrel).
  const selfHosted = mergeEntries(all.filter((e) => endpointHosting(e) === "self").map((e) => hostEntry(e.baseURL)).filter(Boolean))
  const configured = [...endpoints, ...settings.remotes.map((r) => r.baseURL)].map(hostEntry).filter(Boolean)
  for (const host of settings.mcpHosts ?? []) configured.push({ host, port: 443 })
  if (settings.search?.provider === "searxng") {
    const e = hostEntry(settings.search.searxngURL)
    if (e) configured.push(e)
  }
  if (settings.kiwix?.url) {
    const e = hostEntry(settings.kiwix.url)
    if (e) configured.push(e)
  }
  const trusted = mergeEntries(configured)
  const known = new Set(trusted.map((e) => e.host))
  const requested = []
  for (const hosts of Object.values(settings.packHosts ?? {})) for (const host of hosts) requested.push({ host, port: 443 })
  for (const host of settings.allowedHosts ?? []) requested.push({ host, port: 443 })
  return { configured: trusted, public: mergeEntries(requested.filter((e) => !known.has(e.host))), selfHosted }
}

/** "self" (on your own hardware: green) or "remote" (someone else's: yellow). Unset: by the address. */
export function endpointHosting(endpoint) {
  if (endpoint?.hosting === "self" || endpoint?.hosting === "remote") return endpoint.hosting
  return endpoint?.baseURL && !isLocalHost(endpoint.baseURL) ? "remote" : "self"
}

/** Hosts the server may always reach: the LLM endpoint, every git remote, hosts packs keep. */
export function allowlist(settings) {
  if (settings.offline) return allowlistParts(settings).selfHosted
  const endpoints = [settings.endpoint, ...(settings.endpoints ?? [])]
  const entries = [...endpoints.map((e) => e?.baseURL), ...settings.remotes.map((r) => r.baseURL)]
    .map(hostEntry)
    .filter(Boolean)
  for (const hosts of Object.values(settings.packHosts ?? {})) for (const host of hosts) entries.push({ host, port: 443 })
  for (const host of settings.mcpHosts ?? []) entries.push({ host, port: 443 })
  for (const host of settings.allowedHosts ?? []) entries.push({ host, port: 443 })
  if (settings.search?.provider === "searxng") {
    const e = hostEntry(settings.search.searxngURL)
    if (e) entries.push(e)
  }
  // The offline library (Kiwix) is a local service the user set up: its host is always reachable,
  // so the /kiwix and /wiki skills work whether or not fully offline mode is on.
  if (settings.kiwix?.url) {
    const e = hostEntry(settings.kiwix.url)
    if (e) entries.push(e)
  }
  const byHost = new Map()
  for (const e of entries) {
    const ports = byHost.get(e.host) ?? new Set()
    ports.add(e.port)
    byHost.set(e.host, ports)
  }
  return [...byHost].map(([host, ports]) => ({ host, ports: [...ports].sort((a, b) => a - b) }))
}

/** Umbrel's container names (<app>_<service>_<n>): other apps on the Docker network. */
export const DOCKER_NAME_RE = "^[a-z0-9][a-z0-9-]*_[a-z0-9_-]+_[0-9]+$"
/**
 * Other apps' containers the agent never reaches, by service name: their databases, caches and
 * queues, Docker daemons, and Bitcoin/Lightning nodes and Tor (a wallet's RPC speaks HTTP).
 */
export const DOCKER_BACKEND_RE =
  "_(db|database|postgres|postgresql|pg|pgbouncer|mysql|mariadb|mongo|mongodb|redis|valkey|keydb|memcached|cache|broker|queue|rabbitmq|nats|kafka|zookeeper|elasticsearch|opensearch|clickhouse|influxdb|couchdb|etcd|docker|dind|socket-proxy|docker-proxy|bitcoind|bitcoin|lnd|lightning|clightning|cln|electrs|fulcrum|electrumx|tor|tor_server|tor_proxy)(-?[0-9]+)?_[0-9]+$"
/** Ports of other apps the agent never reaches, whatever the service is called (same reasons). */
export const DOCKER_BACKEND_PORTS = [22, 2375, 2376, 2379, 2380, 3306, 5432, 5672, 5984, 6379, 8086, 8332, 8333, 9050, 9051, 9200, 9300, 10009, 11211, 18332, 18443, 27017, 28332, 28333, 50001, 50002]

/**
 * Squid rules for /egress/rules.conf. `clients` are the sandbox subnets; none means deny all.
 * `mode` is off, registries or on; `registries` and `temporary` (a pack's install window) are
 * hosts opened on ports 80 and 443. `local` services (Docker-network addresses such as
 * kiwix_web_1:8080) and other Umbrel apps' web services are reachable in every mode.
 * `offline` (the network kill switch) keeps only `selfHosted` (self-hosted model endpoints)
 * reachable and closes everything else, whatever `mode` is.
 * `socks` ({ host, port }) sends what is public through the user's SOCKS5 proxy (clank-socks, this
 * Squid's parent). Addresses typed into Settings and other Umbrel apps are still reached directly.
 */
export function egressRules({ clients, allow, requested = [], internet, mode = internet ? "on" : "off", registries = [], temporary = [], offline = false, local = [], selfHosted = [], docker = true, socks }) {
  const lines = ["# Written by the clank gateway. Edits here are overwritten.", `# internet: ${mode}`]
  if (!clients.length) {
    lines.push("# The sandbox network is not known yet: nothing goes out.", "http_access deny all")
    return lines.join("\n") + "\n"
  }
  lines.push(`acl clank_clients src ${clients.join(" ")}`, "http_access deny !clank_clients")
  const hostRule = (prefix, entry, ports) => {
    lines.push(
      isIPv4(entry.host) ? `acl ${prefix}_host dst ${entry.host}` : `acl ${prefix}_host dstdomain ${entry.host}`,
      `acl ${prefix}_port port ${ports.join(" ")}`,
      `http_access allow ${prefix}_host ${prefix}_port`,
      ...(socks && !offline ? [`always_direct allow ${prefix}_host ${prefix}_port`] : []),
    )
  }
  const publicRule = (prefix, entry, ports) => {
    lines.push(`acl ${prefix}_host dstdomain ${entry.host}`, `acl ${prefix}_port port ${ports.join(" ")}`, `http_access allow ${prefix}_host ${prefix}_port`)
  }
  // The kill switch: the self-hosted model endpoints and nothing else.
  if (offline) {
    lines.push("# Network kill switch: only self-hosted model endpoints.")
    selfHosted.forEach((entry, i) => {
      if (!(HOST_RE.test(entry.host) || isIPv4(entry.host))) return
      hostRule(`self${i}`, entry, [...new Set([...entry.ports, 80, 443])].sort((a, b) => a - b))
    })
    lines.push("http_access deny all")
    return lines.join("\n") + "\n"
  }
  if (socks) {
    lines.push(
      "# SOCKS5 proxy on: only the always_direct hosts below are reached directly. Everything else goes",
      "# through clank-socks or fails; it never falls back to a direct connection.",
      "cache_peer 127.0.0.1 parent 3129 0 no-query no-digest no-netdb-exchange default name=clank_socks connect-fail-limit=1000000",
      "never_direct allow all",
    )
    // The agent uses the proxy through Squid's rules only, never on its own.
    if (HOST_RE.test(socks.host) || isIPv4(socks.host))
      lines.push(
        isIPv4(socks.host) ? `acl socks_host dst ${socks.host}` : `acl socks_host dstdomain ${socks.host}`,
        `acl socks_port port ${Number(socks.port)}`,
        "http_access deny socks_host socks_port",
      )
  }
  // Addresses the user typed into Settings, on their own ports: these may be private.
  allow.forEach((entry, i) => {
    if (!(HOST_RE.test(entry.host) || isIPv4(entry.host))) return
    hostRule(`allow${i}`, entry, [...new Set([...entry.ports, 80, 443])].sort((a, b) => a - b))
  })
  // The local services the user listed, each on its own port.
  local.forEach((entry, i) => {
    if (!entry || !(HOST_RE.test(entry.host) || isIPv4(entry.host))) return
    const port = Number(entry.port)
    if (!Number.isInteger(port) || port < 1 || port > 65535) return
    hostRule(`local${i}`, entry, [port])
  })
  // Other apps on Umbrel's Docker network, by container name (internet off included), as web apps:
  // HTTP on their own port, or a tunnel to 443 only, so a raw connection to a database or an SSH
  // port is never made. Never their databases, Docker daemons or Bitcoin/Lightning nodes (by
  // service name and by port), and never clank's own containers (the gateway, egress itself).
  if (docker)
    lines.push(
      "# Other Umbrel apps' containers (<app>_<service>_<n>), as web apps: never a tunnel to a port",
      "# other than 443, never their databases, Docker daemons or wallets; never clank's own.",
      "acl clank_self dstdom_regex -i ^caelen-clank_",
      "http_access deny clank_self",
      `acl docker_apps dstdom_regex -i ${DOCKER_NAME_RE}`,
      `acl docker_backends dstdom_regex -i ${DOCKER_BACKEND_RE}`,
      `acl docker_backend_ports port ${DOCKER_BACKEND_PORTS.join(" ")}`,
      "http_access deny docker_apps CONNECT !tls_port",
      "http_access deny docker_apps docker_backends",
      "http_access deny docker_apps docker_backend_ports",
      "http_access allow docker_apps",
      ...(socks ? ["always_direct allow docker_apps"] : []),
    )
  // Everything below was not typed in by the user: never a tunnel to another port, and never a
  // private address (LAN, the Umbrel host, other apps), whatever a host name resolves to.
  lines.push(
    "# Nothing below reaches a private address (LAN, Umbrel, other apps) or tunnels to a port other than 443.",
    "http_access deny CONNECT !tls_port",
    "http_access deny private_dst",
  )
  requested.forEach((entry, i) => {
    if (!HOST_RE.test(entry.host) || isIPv4(entry.host)) return
    publicRule(`req${i}`, entry, [80, 443])
  })
  const open = (hosts, name, why) => {
    const valid = [...new Set(hosts)].filter((h) => HOST_RE.test(h)).sort()
    if (!valid.length) return
    lines.push(`# ${why}`, `acl ${name} dstdomain ${valid.join(" ")}`, `http_access allow ${name} web_ports`)
  }
  if (temporary.length) open(temporary, "install_window", "A pack is installing: its download hosts, until it finishes.")
  if (mode === "registries") open([...REGISTRIES, ...registries], "registries", "Registries only: package registries on 80/443.")
  if (mode === "on") lines.push("# Internet on: any public host on 80/443.", "http_access allow web_ports")
  lines.push("http_access deny all")
  return lines.join("\n") + "\n"
}

// ---------------------------------------------------------------------------------------------
// opencode.json provider block (V1 format, which V2 still reads)

/** The facts clank keeps from an endpoint's metadata: vision and where it and the prices came from. */
export function modelFacts(m) {
  const out = {}
  for (const field of ["tools", "parallel", "structured", "helperPriceUncertain"]) {
    if (typeof m?.[field] === "boolean") out[field] = m[field]
  }
  if (typeof m?.vision === "boolean") out.vision = m.vision
  if (["endpoint", "guess", "learned"].includes(m?.visionSource)) out.visionSource = m.visionSource
  if (m?.ratesSource === "endpoint") out.ratesSource = "endpoint"
  return out
}

/**
 * opencode's provider block for one endpoint. With `proxied` (the gateway's sandbox-side address
 * for it, see sandboxproxy.mjs), opencode talks to the gateway, which adds the key and headers:
 * the agent's container never holds them. Without it (tests), the key is a {file:} reference.
 */
export function providerBlock(endpoint, keyFile, proxied) {
  const models = {}
  for (const m of endpoint.models) {
    if (!m.id) continue
    const entry = { name: m.name || m.id }
    const limit = {}
    if (Number(m.context) > 0) limit.context = Number(m.context)
    if (Number(m.output) > 0) limit.output = Number(m.output)
    if (Object.keys(limit).length) entry.limit = limit
    // A model that takes images gets them. One known not to is declared text-only, so opencode
    // swaps every image (a pasted picture, Cowork's page previews) for a note instead of sending
    // it to an endpoint that refuses the whole request. Unknown: opencode's default (images).
    if (m.vision === true) {
      entry.attachment = true
      entry.modalities = { input: ["text", "image"], output: ["text"] }
    } else if (m.vision === false) {
      entry.attachment = false
      entry.modalities = { input: ["text"], output: ["text"] }
    }
    // Prices only as the endpoint published them (gateway/modelinfo.mjs); a reported usage.cost
    // still wins per request (patches/0001-cost-source.patch).
    const r = m.ratesSource === "endpoint" ? m.rates : undefined
    if (r && [r.input, r.output, r.cacheRead, r.cacheWrite].some((v) => Number(v) > 0)) {
      entry.cost = { input: Number(r.input) || 0, output: Number(r.output) || 0 }
      if (Number(r.cacheRead) > 0) entry.cost.cache_read = Number(r.cacheRead)
      if (Number(r.cacheWrite) > 0) entry.cost.cache_write = Number(r.cacheWrite)
    }
    models[m.id] = entry
  }
  if (proxied) return { npm: "@ai-sdk/openai-compatible", name: endpoint.name || "Model endpoint", options: { baseURL: proxied, apiKey: "clank" }, models }
  const options = { baseURL: endpoint.baseURL.replace(/\/+$/, "") }
  if (endpoint.hasKey) options.apiKey = `{file:${keyFile}}`
  if (endpoint.headers && Object.keys(endpoint.headers).length) options.headers = { ...endpoint.headers }
  return { npm: "@ai-sdk/openai-compatible", name: endpoint.name || "Model endpoint", options, models }
}

/** The provider id for an endpoint: the first one is "clank", the rest "clank-<id>". */
export function providerIDFor(id) {
  return !id || id === PROVIDER_ID ? PROVIDER_ID : `${PROVIDER_ID}-${id}`
}

/** Default and small models are stored as "<providerID>/<modelID>"; a bare id means the first endpoint. */
export function modelRef(ref, endpoints) {
  const text = String(ref ?? "").trim()
  if (!text) return ""
  for (const e of endpoints ?? []) {
    const pid = e.providerID ?? providerIDFor(e.id)
    if (text.startsWith(`${pid}/`) && text.length > pid.length + 1) return text
  }
  const first = endpoints?.[0]
  return `${first?.providerID ?? PROVIDER_ID}/${text}`
}

/** The model id in `ref` when it belongs to `providerID`, else undefined. */
export function modelIDFor(ref, providerID) {
  const text = String(ref ?? "")
  return text.startsWith(`${providerID}/`) ? text.slice(providerID.length + 1) : undefined
}

/**
 * Writes one provider block per endpoint (the first as "clank", the rest "clank-<id>") and the
 * global model and small_model. `providers` is [{ providerID, endpoint, keyFile }].
 */
export function mergeProviders(current, providers, defaultModel = "", smallModel = "", sandboxUrl = "") {
  const next = { ...current }
  next.$schema ??= "https://opencode.ai/config.json"
  next.provider = { ...(current.provider ?? {}) }
  const ids = new Set()
  for (const { providerID, endpoint, keyFile } of providers) {
    if (endpoint.baseURL) next.provider[providerID] = providerBlock(endpoint, keyFile, sandboxUrl ? llmProxyUrl(sandboxUrl, providerID) : undefined)
    else delete next.provider[providerID]
    for (const m of endpoint.models ?? []) if (m.id) ids.add(`${providerID}/${m.id}`)
  }
  // Any provider block clank wrote for an endpoint that is gone goes with it.
  for (const id of Object.keys(next.provider)) {
    if (id.startsWith(`${PROVIDER_ID}-`) && !providers.some((p) => p.providerID === id)) delete next.provider[id]
  }
  const ref = modelRef(defaultModel, providers.map((p) => ({ id: p.providerID, providerID: p.providerID })))
  if (ref && ids.has(ref)) next.model = ref
  else if (String(next.model ?? "").startsWith(`${PROVIDER_ID}/`) || providers.some((p) => String(next.model ?? "").startsWith(`${p.providerID}/`))) delete next.model
  const small = modelRef(smallModel, providers.map((p) => ({ id: p.providerID, providerID: p.providerID })))
  if (small && ids.has(small)) next.small_model = small
  else if (String(next.small_model ?? "").startsWith(`${PROVIDER_ID}/`) || providers.some((p) => String(next.small_model ?? "").startsWith(`${p.providerID}/`))) delete next.small_model
  return next
}

/** Where the agent's container reaches an endpoint through the gateway. */
export const llmProxyUrl = (sandboxUrl, providerID) => `${sandboxUrl.replace(/\/+$/, "")}/llm/${providerID}`
/** Where the agent's container reaches a git remote through the gateway (git `insteadOf`). */
export const gitProxyUrl = (sandboxUrl, remoteID) => `${sandboxUrl.replace(/\/+$/, "")}/git/${remoteID}/`

/** The original single-endpoint version, kept for callers and tests. */
export function mergeOpencodeConfig(current, endpoint, keyFile) {
  return mergeProviders(
    current,
    [{ providerID: PROVIDER_ID, endpoint, keyFile }],
    endpoint.defaultModel ? `${PROVIDER_ID}/${endpoint.defaultModel}` : "",
    endpoint.smallModel ? `${PROVIDER_ID}/${endpoint.smallModel}` : "",
  )
}

// ---------------------------------------------------------------------------------------------
// Git credentials and config

export function credentialKey(baseURL) {
  const url = parseUrl(baseURL)
  if (!url) return undefined
  return `${url.protocol}//${url.host.toLowerCase()}`
}

export function parseCredentials(text) {
  const map = new Map()
  for (const line of text.split("\n")) {
    const url = parseUrl(line)
    if (!url || !url.password) continue
    map.set(`${url.protocol}//${url.host.toLowerCase()}`, {
      username: decodeURIComponent(url.username),
      token: decodeURIComponent(url.password),
    })
  }
  return map
}

export function formatCredentials(map) {
  return (
    [...map]
      .map(([key, c]) => {
        const url = new URL(key)
        url.username = encodeURIComponent(c.username || "git")
        url.password = encodeURIComponent(c.token)
        return url.href.replace(/\/$/, "")
      })
      .join("\n") + (map.size ? "\n" : "")
  )
}

/** Global git excludes: clank's own chat storage at the workspace root. */
export const GIT_IGNORE = "# Written by the clank gateway: clank's chat uploads and files (/workspace/.chats).\n/.chats/\n"

const gitQuote = (v) => `"${String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, " ")}"`

export function gitconfig(remotes, identityDir, sandboxUrl = "") {
  const lines = [
    "# Written by the clank gateway (Settings -> Git). Edits here are overwritten.",
    // With sandboxUrl, tokens stay in the gateway: git reaches each remote's host through it
    // (url.insteadOf below) and the gateway adds the token. Otherwise (tests) git's credential store.
    ...(sandboxUrl ? [] : ["[credential]", "\thelper = store --file=/config/git-credentials"]),
    "[init]",
    "\tdefaultBranch = main",
    "[safe]",
    "\tdirectory = *",
    "[push]",
    "\tautoSetupRemote = true",
    // clank keeps chat uploads and files in /workspace/.chats: never commit them, even from a repo
    // someone made at /workspace itself.
    "[core]",
    `\texcludesFile = ${path.join(identityDir, "ignore")}`,
  ]
  const fallback = remotes.find((r) => r.commitName || r.commitEmail)
  if (fallback) {
    lines.push("[user]")
    if (fallback.commitName) lines.push(`\tname = ${gitQuote(fallback.commitName)}`)
    if (fallback.commitEmail) lines.push(`\temail = ${gitQuote(fallback.commitEmail)}`)
  }
  if (sandboxUrl) {
    for (const r of remotes) {
      const url = parseUrl(r.baseURL)
      if (!url) continue
      lines.push(`[url ${gitQuote(gitProxyUrl(sandboxUrl, r.id))}]`, `\tinsteadOf = ${gitQuote(url.href.replace(/\/*$/, "/"))}`)
    }
  }
  for (const r of remotes) {
    const url = parseUrl(r.baseURL)
    if (!url || !(r.commitName || r.commitEmail)) continue
    lines.push(
      `[includeIf ${gitQuote(`hasconfig:remote.*.url:${url.protocol}//${url.host}/**`)}]`,
      `\tpath = ${path.join(identityDir, `identity-${r.id}.conf`)}`,
    )
  }
  return lines.join("\n") + "\n"
}

export function identityConfig(remote) {
  const lines = ["[user]"]
  if (remote.commitName) lines.push(`\tname = ${gitQuote(remote.commitName)}`)
  if (remote.commitEmail) lines.push(`\temail = ${gitQuote(remote.commitEmail)}`)
  return lines.join("\n") + "\n"
}

// ---------------------------------------------------------------------------------------------
// The store

/**
 * Before clank 0.4.25 the model keys and git tokens sat in /config, which the agent's container
 * mounts. Moves them to the gateway's state volume (once; a key already there wins).
 */
export function moveSecrets(configDir, stateDir, log = console) {
  const moves = [[path.join(configDir, "git-credentials"), path.join(stateDir, "git-credentials")]]
  const oldDir = path.join(configDir, "secrets")
  try {
    for (const name of fs.readdirSync(oldDir)) if (name.startsWith("llm-api-key")) moves.push([path.join(oldDir, name), path.join(stateDir, "secrets", name)])
  } catch {}
  for (const [from, to] of moves) {
    try {
      if (!fs.existsSync(from)) continue
      if (!fs.existsSync(to) && fs.statSync(from).size > 0) {
        fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 })
        fs.writeFileSync(to, fs.readFileSync(from), { mode: 0o600 })
      }
      fs.rmSync(from, { force: true })
      log.info?.(`moved ${path.basename(from)} out of the agent's reach`)
    } catch (error) {
      log.warn?.(`moving ${from}: ${error.message}`)
    }
  }
}

export function createSettings({ stateDir, configDir, egressDir, sandboxUrl = "", log = console }) {
  const file = path.join(stateDir, "settings.json")
  // With sandboxUrl, the model keys and git tokens live in the gateway's own volume, which the
  // agent's container doesn't mount (sandboxproxy.mjs adds them to its requests).
  const secretDir = sandboxUrl ? path.join(stateDir, "secrets") : path.join(configDir, "secrets")
  const keyFile = path.join(secretDir, "llm-api-key")
  const keyFileFor = (id) => (!id || id === PROVIDER_ID ? keyFile : path.join(secretDir, `llm-api-key-${id}`))
  const sttKeyFile = path.join(stateDir, "stt-api-key")
  const ttsKeyFile = path.join(stateDir, "tts-api-key")
  const socksPasswordFile = path.join(stateDir, "socks-password")
  const credFile = sandboxUrl ? path.join(stateDir, "git-credentials") : path.join(configDir, "git-credentials")
  if (sandboxUrl) moveSecrets(configDir, stateDir, log)
  const gitFile = path.join(configDir, "gitconfig")
  const identityDir = path.join(configDir, "git")
  const opencodeFile = path.join(configDir, "opencode", "opencode.json")
  const rulesFile = path.join(egressDir, "rules.conf")
  const socksFile = path.join(egressDir, "socks.json")
  const statusFile = path.join(configDir, "clank", "status.json")
  const subagentsFile = path.join(configDir, "clank", "subagents.json")
  const contextFile = path.join(configDir, "clank", "context.json")
  let clients = []

  const raw = readJson(file, {})
  let state = { ...defaults(), ...raw }
  if (!["off", "registries", "on"].includes(state.egress)) state.egress = state.internet ? "on" : "off"
  state.internet = state.egress === "on"
  let temporary = []
  let packRegistries = []
  state.endpoint = { id: PROVIDER_ID, ...defaults().endpoint, ...state.endpoint }
  state.endpoints = Array.isArray(state.endpoints)
    ? state.endpoints
        .filter((e) => e && typeof e === "object")
        .map((e, i) => ({ id: String(e.id ?? `endpoint-${i + 2}`), ...defaults().endpoint, ...e }))
    : []
  // Before multiple endpoints, the picks lived on the first endpoint as bare model ids.
  if (typeof raw.defaultModel !== "string") state.defaultModel = state.endpoint.defaultModel ? `${PROVIDER_ID}/${state.endpoint.defaultModel}` : ""
  if (typeof raw.smallModel !== "string") state.smallModel = state.endpoint.smallModel ? `${PROVIDER_ID}/${state.endpoint.smallModel}` : ""
  const refEndpoints = [{ id: PROVIDER_ID, providerID: PROVIDER_ID }, ...state.endpoints.map((e) => ({ id: e.id, providerID: providerIDFor(e.id) }))]
  if (state.defaultModel) state.defaultModel = modelRef(state.defaultModel, refEndpoints)
  if (state.smallModel) state.smallModel = modelRef(state.smallModel, refEndpoints)
  state.chatModel = typeof state.chatModel === "string" && state.chatModel ? modelRef(state.chatModel, refEndpoints) : ""
  state.stt = migrateStt({ ...defaults().stt, provider: undefined, ...state.stt })
  state.tts = { ...defaults().tts, ...state.tts }
  state.personalization = { ...defaults().personalization, ...state.personalization }
  state.subagents = { ...defaults().subagents, ...state.subagents }
  state.search = { ...defaults().search, ...state.search }
  if (!state.search.searxngURL) state.search.searxngURL = SEARXNG_DEFAULT
  // Before 0.4.21 there was no `chosen`: a saved SearXNG was the user's pick, the built-in maybe not.
  if (raw.search && raw.search.chosen === undefined) state.search.chosen = raw.search.provider === "searxng"
  state.compaction = { ...defaults().compaction, ...state.compaction }
  for (const endpoint of [state.endpoint, ...(state.endpoints ?? [])]) {
    if (!endpoint?.baseURL || endpoint.retained !== undefined) continue
    endpoint.retained = 50
    endpoint.efficiency = endpointHosting(endpoint) === "remote"
    endpoint.helperApproval = ""
  }
  state.usage = { ...defaults().usage, ...state.usage }
  state.ui = { ...defaults().ui, ...state.ui }
  state.ciWatch = { ...(state.ciWatch ?? {}) }
  state.offline = Boolean(state.offline)
  state.socks = { ...SOCKS_DEFAULT, ...state.socks }
  // A hand-edited file may hold bad entries: keep the valid ones, drop the rest rather than fail.
  state.localServices = (Array.isArray(state.localServices) ? state.localServices : [])
    .flatMap((x) => {
      try {
        return [normalizeLocalService(x)]
      } catch {
        return []
      }
    })
    .filter((x, i, all) => all.findIndex((y) => y.host === x.host && y.port === x.port) === i)
  state.kiwix = { ...defaults().kiwix, ...state.kiwix }

  const save = () => writeFileAtomic(file, JSON.stringify(state, null, 2) + "\n", 0o600)

  const socksPassword = () => (fs.existsSync(socksPasswordFile) ? fs.readFileSync(socksPasswordFile, "utf8") : "")

  function writeEgress() {
    const parts = allowlistParts(state)
    const socks = state.socks.enabled ? state.socks : undefined
    // Before the rules that need it. With the setting off the file goes, password and all.
    if (socks) writeFileAtomic(socksFile, JSON.stringify({ host: socks.host, port: socks.port, username: socks.username, password: socks.username ? socksPassword() : "" }) + "\n", 0o600)
    writeFileAtomic(
      rulesFile,
      egressRules({
        clients,
        allow: parts.configured,
        requested: parts.public,
        mode: state.egress,
        registries: packRegistries,
        temporary,
        offline: state.offline,
        local: state.localServices,
        selfHosted: parts.selfHosted,
        socks,
      }),
      0o644,
    )
    if (!socks) fs.rmSync(socksFile, { force: true })
    // What the agent's env_status tool reports (read-only information; the rules above decide).
    writeFileAtomic(
      statusFile,
      JSON.stringify(
        {
          internet: state.offline ? "off" : state.egress,
          offline: state.offline,
          socks: Boolean(socks) && !state.offline,
          localServices: state.offline ? [] : state.localServices.map((s) => `${s.host}:${s.port}`),
          dockerApps: !state.offline,
          alwaysReachable: allowlist(state).map((a) => a.host),
          registries: state.egress === "registries" && !state.offline ? [...REGISTRIES, ...packRegistries] : [],
          search: state.offline ? { provider: "off" } : state.search.provider === "searxng" ? { provider: "searxng", url: state.search.searxngURL } : { provider: "builtin" },
          kiwix: state.offline ? { url: "", publicUrl: "" } : { url: state.kiwix.url, publicUrl: state.kiwix.publicUrl },
          updated: Date.now(),
        },
        null,
        2,
      ) + "\n",
    )
  }

  function writeGit() {
    const creds = fs.existsSync(credFile) ? parseCredentials(fs.readFileSync(credFile, "utf8")) : new Map()
    fs.mkdirSync(identityDir, { recursive: true })
    for (const r of state.remotes) {
      if (r.commitName || r.commitEmail)
        writeFileAtomic(path.join(identityDir, `identity-${r.id}.conf`), identityConfig(r))
    }
    writeFileAtomic(path.join(identityDir, "ignore"), GIT_IGNORE)
    writeFileAtomic(gitFile, gitconfig(state.remotes, identityDir, sandboxUrl))
    // Drop credentials for hosts no remote uses any more.
    const keep = new Set(state.remotes.map((r) => credentialKey(r.baseURL)))
    for (const key of [...creds.keys()]) if (!keep.has(key)) creds.delete(key)
    writeFileAtomic(credFile, formatCredentials(creds), 0o600)
  }

  /** Every endpoint with its provider id and key file: the first is "clank", the rest "clank-<id>". */
  function allEndpoints() {
    return [
      { id: PROVIDER_ID, providerID: PROVIDER_ID, endpoint: state.endpoint, keyFile },
      ...state.endpoints.map((e) => ({ id: e.id, providerID: providerIDFor(e.id), endpoint: e, keyFile: keyFileFor(e.id) })),
    ]
  }
  // The first endpoint is a placeholder once every endpoint was deleted: it isn't shown.
  const isPlaceholder = (id, e) => id === PROVIDER_ID && !e.baseURL && !e.name && !(e.models ?? []).length
  function publicEndpoints() {
    return allEndpoints().filter(({ id, endpoint }) => !isPlaceholder(id, endpoint)).map(({ id, providerID, endpoint, keyFile }) => ({
      id,
      providerID,
      name: endpoint.name,
      baseURL: endpoint.baseURL,
      hosting: endpointHosting(endpoint),
      efficiency: Boolean(endpoint.efficiency),
      retained: endpoint.retained,
      remoteSince: endpoint.remoteSince,
      deviceGroup: endpoint.deviceGroup ?? "",
      localProfile: endpoint.localProfile ?? "auto",
      savingsMode: endpoint.savingsMode ?? "background",
      helperMaxOutput: endpoint.helperMaxOutput === 0 ? 0 : endpoint.helperMaxOutput === 64 ? 64 : 128,
      compactor: endpoint.compactor ?? "",
      helperApproval: endpoint.helperApproval ?? "",
      helperPricing: endpoint.helperPricing ?? "metadata",
      ...(endpoint.replay ? { replay: endpoint.replay } : {}),
      headers: endpoint.headers ?? {},
      models: endpoint.models ?? [],
      hasKey: fs.existsSync(keyFile),
    }))
  }

  /** Every model of every endpoint as "<providerID>/<model>". */
  const allRefs = () => allEndpoints().flatMap(({ providerID, endpoint }) => (endpoint.models ?? []).filter((m) => m.id).map((m) => `${providerID}/${m.id}`))

  let helperChanged
  function writeOpencode() {
    helperChanged?.()
    const current = readJson(opencodeFile, {})
    const p = state.personalization
    const providers = allEndpoints().map(({ providerID, endpoint, keyFile }) => ({ providerID, endpoint, keyFile }))
    const merged = rememberRule(mergeProviders(current, providers, state.defaultModel, state.smallModel, sandboxUrl), p.useMemories && p.agentMemories)
    const unified = providers.some(p => p.endpoint?.retained !== undefined)
    const policy = unified ? { ...state.compaction, strategy: "trim", reader: "", model: "", promptBudget: 0 } : state.compaction
    const reader = readerModel(policy, allEndpoints(), sandboxUrl)
    const withFeatures = featureConfig(merged, {
      subagents: state.subagents,
      search: state.search,
      compaction: policy,
      endpoint: state.endpoint,
      providerID: PROVIDER_ID,
      refs: allRefs(),
      reader,
    })
    writeFileAtomic(opencodeFile, JSON.stringify(withFeatures, null, 2) + "\n")
    writeFileAtomic(subagentsFile, subagentLimitFile(state.subagents, Boolean(reader)))
    writeFileAtomic(contextFile, contextTrimFile(policy, allEndpoints(), reader))
  }

  return {
    get: () => state,
    onHelperChange(fn) { helperChanged = fn },
    files: { keyFile, credFile, gitFile, opencodeFile, rulesFile, sttKeyFile },
    setClients(next) {
      clients = next
      writeEgress()
    },
    writeAll() {
      writeEgress()
      writeGit()
      try {
        writeOpencode()
      } catch (e) {
        log.warn?.(`opencode.json: ${e.message}`)
      }
    },
    setSubagents(input) {
      state.subagents = normalizeSubagents(input, state.subagents)
      save()
      writeOpencode()
    },
    setSearch(input, { auto = false } = {}) {
      state.search = { ...normalizeSearch(input, state.search), chosen: auto ? Boolean(state.search.chosen) : true }
      save()
      writeOpencode()
      writeEgress()
    },
    /** What one model of an endpoint took in place of earlier steps' reasoning (efficiency.mjs probeReasoning). */
    setReplay(endpointId, model, replay) {
      const id = endpointId === undefined || endpointId === PROVIDER_ID ? PROVIDER_ID : String(endpointId)
      const target = id === PROVIDER_ID ? state.endpoint : state.endpoints.find((e) => e.id === id)
      if (!target) throw new UserError("No such endpoint", 404)
      if (!(target.models ?? []).some((m) => m.id === model)) throw new UserError("No such model on this endpoint", 404)
      if (!REPLAY_MODES.includes(replay?.mode)) throw new UserError("Replay must be empty, placeholder or full")
      target.replay = { ...(target.replay ?? {}), [model]: { mode: replay.mode, reason: String(replay.reason ?? "").slice(0, 400), at: new Date().toISOString() } }
      save()
      writeOpencode()
    },
    setCompaction(input) {
      const self = allEndpoints().filter(({ endpoint }) => endpoint.baseURL && endpointHosting(endpoint) === "self")
      const selfRefs = self.flatMap(({ providerID, endpoint }) => (endpoint.models ?? []).filter((m) => m.id).map((m) => `${providerID}/${m.id}`))
      state.compaction = normalizeCompaction(input, state.compaction, [...state.endpoint.models, ...allRefs().map((ref) => ({ ref }))], selfRefs)
      save()
      writeOpencode()
    },
    setUsage(input) {
      const next = { ...state.usage }
      if (input.weeklyCap !== undefined) {
        const n = input.weeklyCap === null || input.weeklyCap === "" ? NaN : Number(input.weeklyCap)
        if (!Number.isInteger(n) || n < 0 || n > 1e12) throw new UserError("Weekly allowance: a whole number of tokens, or 0 for none")
        next.weeklyCap = n
      }
      if (input.resetDay !== undefined) {
        const d = Number(input.resetDay)
        if (!Number.isInteger(d) || d < 0 || d > 6) throw new UserError("Reset day: 0 (Sunday) to 6 (Saturday)")
        next.resetDay = d
      }
      state.usage = next
      save()
    },
    setUi(input) {
      if (input.sidePanel !== undefined) state.ui = { ...state.ui, sidePanel: Boolean(input.sidePanel) }
      save()
    },
    setCiWatch(remoteId, on) {
      if (!state.remotes.some((r) => r.id === remoteId)) throw new UserError("No such remote", 404)
      const next = { ...state.ciWatch }
      if (on) next[remoteId] = true
      else delete next[remoteId]
      state.ciWatch = next
      save()
    },
    setInternet(on) {
      this.setEgress(on ? "on" : "off")
    },
    setEgress(mode) {
      if (!["off", "registries", "on"].includes(mode)) throw new UserError("mode must be off, registries or on")
      state.egress = mode
      state.internet = mode === "on"
      save()
      writeEgress()
      log.info?.(`internet ${mode}`)
    },
    /** Settings → Internet & sandbox: fully offline mode (allowlist and local services only). */
    setOffline(on) {
      state.offline = Boolean(on)
      helperChanged?.()
      save()
      writeEgress()
      log.info?.(`fully offline ${state.offline ? "on" : "off"}`)
    },
    /** Settings → Internet & sandbox: the SOCKS5 proxy. An empty password clears it; none keeps it. */
    setSocks(input) {
      const next = normalizeSocks(input, state.socks)
      if (!next.username) fs.rmSync(socksPasswordFile, { force: true })
      else if (input.password) writeFileAtomic(socksPasswordFile, input.password, 0o600)
      else if (input.password === "") fs.rmSync(socksPasswordFile, { force: true })
      state.socks = next
      save()
      writeEgress()
      log.info?.(`SOCKS5 proxy ${next.enabled ? "on" : "off"}`)
    },
    socksPassword,
    /** Settings → Internet & sandbox: the local services fully offline mode may reach. */
    setLocalServices(list) {
      state.localServices = normalizeLocalServices(list)
      save()
      writeEgress()
    },
    /** Settings → Internet & sandbox: the offline library's addresses (the /kiwix and /wiki skills). */
    setKiwix(input) {
      state.kiwix = normalizeKiwix(input, state.kiwix)
      save()
      writeEgress()
    },
    /** Opens `hosts` until the returned function is called (a pack's install window). */
    openWindow(hosts) {
      const added = [...new Set(hosts)]
      temporary = [...temporary, ...added]
      writeEgress()
      return () => {
        for (const h of added) temporary.splice(temporary.indexOf(h), 1)
        writeEgress()
      }
    },
    window: () => [...new Set(temporary)],
    /** Registries of installed packs, opened in "Registries only" mode. */
    setPackRegistries(hosts) {
      packRegistries = [...new Set(hosts)]
      writeEgress()
    },
    packRegistries: () => packRegistries,
    setPersonalization(input) {
      const p = { ...state.personalization }
      if (input.name !== undefined) {
        const name = String(input.name).replace(/\s+/g, " ").trim()
        if (name.length > 60 || /[<>{}\n]/.test(name)) throw new UserError("Name: up to 60 characters")
        p.name = name
      }
      if (input.avatar !== undefined) {
        // A small square picture the browser has already resized (data URL), or "" to remove it.
        const avatar = String(input.avatar)
        if (avatar && (avatar.length > 200_000 || !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(avatar)))
          throw new UserError("Profile picture: a PNG, JPEG or WebP image under 150 KB")
        p.avatar = avatar
      }
      if (input.useMemories !== undefined) p.useMemories = Boolean(input.useMemories)
      if (input.agentMemories !== undefined) p.agentMemories = Boolean(input.agentMemories)
      state.personalization = p
      save()
      writeOpencode()
    },
    addAllowedHost(host) {
      state.allowedHosts = [...new Set([...(state.allowedHosts ?? []), host])]
      save()
      writeEgress()
    },
    removeAllowedHost(host) {
      state.allowedHosts = (state.allowedHosts ?? []).filter((h) => h !== host)
      save()
      writeEgress()
    },
    setMcp(map) {
      state.mcp = map
      save()
    },
    setMcpHosts(hosts) {
      state.mcpHosts = [...new Set(hosts)]
      save()
      writeEgress()
    },
    setPackHosts(id, hosts) {
      if (hosts?.length) state.packHosts = { ...state.packHosts, [id]: [...new Set(hosts)] }
      else {
        const { [id]: _, ...rest } = state.packHosts
        state.packHosts = rest
      }
      save()
      writeEgress()
    },
    setNewBranchPerSession(on) {
      state.newBranchPerSession = Boolean(on)
      save()
    },
    setWorktreePerSession(on) {
      state.worktreePerSession = Boolean(on)
      save()
    },
    endpoints: () => publicEndpoints(),
    /**
     * What an endpoint's metadata says about its models (gateway/modelinfo.mjs): vision always,
     * prices when the endpoint publishes them, context and output only where none is set yet (or,
     * for context, where the stored one is bigger than the window the server runs).
     */
    applyModelInfo(id, info) {
      const endpoint = id === PROVIDER_ID ? state.endpoint : state.endpoints.find((e) => e.id === id)
      if (!endpoint || !info) return
      let changed = false
      endpoint.models = (endpoint.models ?? []).map((m) => {
        const x = info[m.id]
        if (!x) return m
        // What a refused request taught (learnNoVision) beats a guess from the model's name.
        const facts = m.visionSource === "learned" ? { ...modelFacts(x), vision: m.vision, visionSource: "learned" } : modelFacts(x)
        const next = { ...m, ...facts }
        if (x.rates && x.ratesSource === "endpoint") {
          next.rates = { ...x.rates }
          next.helperPriceUncertain = Boolean(x.helperPriceUncertain)
        }
        if (!next.context && Number(x.context) > 0) next.context = Number(x.context)
        // A stored size bigger than the window the server runs (Ollama's num_ctx) is never right:
        // opencode would not compact in time and the server would cut the conversation instead.
        else if (x.contextSource === "runtime" && Number(x.context) > 0 && next.context > Number(x.context)) next.context = Number(x.context)
        if (!next.output && Number(x.output) > 0) next.output = Number(x.output)
        if (JSON.stringify(next) !== JSON.stringify(m)) changed = true
        return next
      })
      if (!changed) return
      save()
      writeOpencode()
    },
    /**
     * The endpoint refused a request because it had an image in it: this model is text-only from
     * now on (opencode then replaces images with a note). Returns whether anything changed.
     */
    learnNoVision(providerID, modelID) {
      const found = allEndpoints().find((e) => e.providerID === providerID)
      const model = found?.endpoint.models?.find((m) => m.id === modelID)
      if (!model) throw new UserError("No such model", 404)
      if (model.vision === false && model.visionSource === "learned") return false
      model.vision = false
      model.visionSource = "learned"
      save()
      writeOpencode()
      log.info?.(`${providerID}/${modelID} refused an image: marked text-only`)
      return true
    },
    /** Every endpoint, one to many models, saved together with the global default and small model. */
    setEndpoints(input) {
      const body = Array.isArray(input) ? { endpoints: input } : input ?? {}
      // Every endpoint may go: with none, the first is an empty placeholder and no provider is written.
      const list = Array.isArray(body.endpoints) ? body.endpoints : []
      const used = new Set()
      // Which provider each kept endpoint had, so picks follow an endpoint that moves to the front.
      const moved = new Map()
      const clean = (raw, i) => {
        if (!raw || typeof raw !== "object") throw new UserError("Endpoint must be an object")
        const srcId = raw.id === undefined || raw.id === PROVIDER_ID ? PROVIDER_ID : String(raw.id)
        const existing = srcId === PROVIDER_ID ? state.endpoint : state.endpoints.find((e) => e.id === srcId)
        const current = i === 0 ? existing ?? state.endpoint : existing ?? defaults().endpoint
        let id = i === 0 ? PROVIDER_ID : String(raw.id ?? "").trim().toLowerCase()
        if (i > 0 && (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(id) || id === PROVIDER_ID)) {
          id = String(raw.name ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30) || "endpoint"
          if (id === PROVIDER_ID) id = "endpoint"
        }
        if (i > 0) {
          const base = id
          let n = 2
          while (used.has(id)) id = `${base}-${n++}`
        }
        used.add(id)
        const baseURL = raw.baseURL !== undefined ? String(raw.baseURL) : current.baseURL
        const url = baseURL ? parseUrl(baseURL) : undefined
        if (baseURL && !url) throw new UserError("Base URL must be an http(s) URL")
        const models = Array.isArray(raw.models)
          ? raw.models
              .filter((m) => m && typeof m.id === "string" && m.id.trim())
              .map((m) => ({
                id: m.id.trim(),
                name: String(m.name ?? "").trim(),
                context: Number(m.context) || 0,
                output: Number(m.output) || 0,
                modes: Array.isArray(m.modes) ? m.modes.filter((x) => ["build", "plan", "auto"].includes(x)) : undefined,
                rates: m.rates
                  ? {
                      input: Number(m.rates.input) || 0,
                      output: Number(m.rates.output) || 0,
                      cacheRead: Number(m.rates.cacheRead) || 0,
                      cacheWrite: Number(m.rates.cacheWrite) || 0,
                    }
                  : undefined,
                ...modelFacts(m),
              }))
          : current.models
        const headers = {}
        for (const [k, v] of Object.entries(raw.headers ?? current.headers ?? {})) {
          if (/^[A-Za-z0-9-]+$/.test(k) && typeof v === "string") headers[k] = v
        }
        const file = keyFileFor(id)
        if (existing) moved.set(providerIDFor(srcId), providerIDFor(id))
        // The old first endpoint was removed and another moved up: its key moves with it.
        if (i === 0 && srcId !== PROVIDER_ID && existing && typeof raw.apiKey !== "string" && !raw.clearKey) {
          const from = keyFileFor(srcId)
          if (fs.existsSync(from)) writeFileAtomic(file, fs.readFileSync(from, "utf8"), 0o600)
          else fs.rmSync(file, { force: true })
        }
        if (typeof raw.apiKey === "string") {
          if (raw.apiKey) writeFileAtomic(file, raw.apiKey.trim(), 0o600)
          else fs.rmSync(file, { force: true })
        } else if (raw.clearKey) fs.rmSync(file, { force: true })
        const hosting = raw.hosting === "self" || raw.hosting === "remote" ? raw.hosting : current.hosting
        const href = url ? url.href.replace(/\/+$/, "") : ""
        // Input token efficiency mode, and what the endpoint took in place of earlier reasoning (asked again when its URL changes).
        const retained = raw.retained ?? current.retained
        if (retained !== undefined && (!Number.isInteger(retained) || retained < 10 || retained > 100)) throw new UserError("Context retained must be 10–100%")
        const efficiency = retained !== undefined ? endpointHosting({ baseURL: href, hosting }) === "remote" : raw.efficiency !== undefined ? Boolean(raw.efficiency) : Boolean(current.efficiency)
        // Per model; a model that is gone takes its answer with it.
        const ids = new Set(models.map((m) => m.id))
        const kept = current.baseURL === href ? Object.entries(current.replay ?? {}).filter(([model, r]) => ids.has(model) && REPLAY_MODES.includes(r?.mode)) : []
        const replay = kept.length ? Object.fromEntries(kept) : undefined
        return {
          id,
          name: String(raw.name ?? current.name ?? "").trim(),
          baseURL: href,
          ...(hosting ? { hosting } : {}),
          ...(efficiency ? { efficiency } : {}),
          ...(retained !== undefined ? { retained } : {}),
          ...(endpointHosting({ baseURL: href, hosting }) === "remote" ? {
            remoteSince: current.baseURL === href && endpointHosting(current) === "remote" && current.remoteSince ? current.remoteSince : Date.now(),
          } : {}),
          deviceGroup: String(raw.deviceGroup ?? current.deviceGroup ?? "").trim().slice(0, 64),
          localProfile: ["auto", "light", "balanced", "fast"].includes(raw.localProfile) ? raw.localProfile : current.localProfile ?? "auto",
          savingsMode: ["high", "max", "background"].includes(raw.savingsMode) ? raw.savingsMode : current.savingsMode ?? "background",
          helperMaxOutput: (raw.helperMaxOutput ?? current.helperMaxOutput) === 0 ? 0 : (raw.helperMaxOutput ?? current.helperMaxOutput) === 64 ? 64 : 128,
          compactor: String(raw.compactor ?? current.compactor ?? ""),
          helperApproval: efficiency ? String(raw.helperApproval ?? current.helperApproval ?? "") : "",
          helperPricing: (raw.helperPricing ?? current.helperPricing) === "free" ? "free" : "metadata",
          ...(replay ? { replay } : {}),
          headers,
          models,
          hasKey: fs.existsSync(file),
        }
      }
      const next = list.map(clean)
      // Keys of endpoints that are gone go with them.
      const keep = new Set([...(next.length ? [PROVIDER_ID] : []), ...next.slice(1).map((e) => e.id)])
      for (const e of state.endpoints) if (!keep.has(e.id)) fs.rmSync(keyFileFor(e.id), { force: true })
      if (!next.length) fs.rmSync(keyFile, { force: true })
      state.endpoint = next.length ? { ...next[0], id: PROVIDER_ID } : { id: PROVIDER_ID, ...defaults().endpoint }
      state.endpoints = next.slice(1)
      // Picks that named a provider whose endpoint moved follow it.
      const follow = (ref) => {
        const text = String(ref ?? "")
        for (const [from, to] of moved) if (from !== to && text.startsWith(`${from}/`)) return `${to}/${text.slice(from.length + 1)}`
        return text
      }
      if (body.defaultModel === undefined) state.defaultModel = follow(state.defaultModel)
      if (body.smallModel === undefined) state.smallModel = follow(state.smallModel)
      if (body.chatModel === undefined) state.chatModel = follow(state.chatModel)
      for (const role of ["model", "explore", "reviewer"]) {
        if (state.subagents?.[role]) state.subagents[role] = follow(state.subagents[role])
      }
      if (state.compaction?.model) state.compaction = { ...state.compaction, model: follow(state.compaction.model) }
      const refs = new Set(allEndpoints().flatMap(({ providerID, endpoint }) => (endpoint.models ?? []).map((m) => `${providerID}/${m.id}`)))
      if (body.defaultModel !== undefined) {
        const ref = modelRef(body.defaultModel, allEndpoints())
        state.defaultModel = refs.has(ref) ? ref : ""
      } else if (state.defaultModel) {
        const ref = modelRef(state.defaultModel, allEndpoints())
        state.defaultModel = refs.has(ref) ? ref : ""
      }
      if (body.smallModel !== undefined) {
        const ref = modelRef(body.smallModel, allEndpoints())
        state.smallModel = refs.has(ref) ? ref : ""
      } else if (state.smallModel) {
        const ref = modelRef(state.smallModel, allEndpoints())
        state.smallModel = refs.has(ref) ? ref : ""
      }
      if (body.chatModel !== undefined) {
        const ref = body.chatModel ? modelRef(body.chatModel, allEndpoints()) : ""
        state.chatModel = refs.has(ref) ? ref : ""
      } else if (state.chatModel) {
        const ref = modelRef(state.chatModel, allEndpoints())
        state.chatModel = refs.has(ref) ? ref : ""
      }
      // Keep the first endpoint's old fields in step, for automatic compaction's fallback order.
      state.endpoint.defaultModel = modelIDFor(state.defaultModel, PROVIDER_ID) ?? ""
      state.endpoint.smallModel = modelIDFor(state.smallModel, PROVIDER_ID) ?? ""
      save()
      writeOpencode()
      writeEgress()
    },
    /** The first endpoint alone (older clients, tests, and the "one endpoint" form). */
    setEndpoint(input) {
      const endpoints = allEndpoints()
      const primary = { ...state.endpoint, ...input, id: PROVIDER_ID }
      const next = endpoints.map(({ id, endpoint }) => (id === PROVIDER_ID ? primary : { ...endpoint, id }))
      this.setEndpoints({
        endpoints: next,
        ...(input.defaultModel !== undefined ? { defaultModel: modelRef(input.defaultModel, allEndpoints()) } : {}),
        ...(input.smallModel !== undefined ? { smallModel: modelRef(input.smallModel, allEndpoints()) } : {}),
        ...(input.chatModel !== undefined ? { chatModel: input.chatModel ? modelRef(input.chatModel, allEndpoints()) : "" } : {}),
      })
    },
    apiKey: (id) => {
      const file = keyFileFor(id)
      return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : ""
    },
    setStt(input) {
      const baseURL = input.baseURL ?? state.stt.baseURL
      const url = baseURL ? parseUrl(baseURL) : undefined
      if (baseURL && !url) throw new UserError("Speech-to-text URL must be an http(s) URL")
      const provider = input.provider ?? (input.baseURL !== undefined ? (url ? "external" : "off") : state.stt.provider)
      if (!PROVIDERS.includes(provider)) throw new UserError("provider must be off, builtin or external")
      if (provider === "external" && !url) throw new UserError("Set the speech-to-text endpoint's URL")
      if (typeof input.apiKey === "string") {
        if (input.apiKey) writeFileAtomic(sttKeyFile, input.apiKey.trim(), 0o600)
        else fs.rmSync(sttKeyFile, { force: true })
      }
      state.stt = {
        provider,
        baseURL: url ? url.href.replace(/\/+$/, "") : "",
        model: String(input.model || state.stt.model || "whisper-1"),
        hasKey: fs.existsSync(sttKeyFile),
      }
      save()
    },
    sttKey: () => (fs.existsSync(sttKeyFile) ? fs.readFileSync(sttKeyFile, "utf8").trim() : ""),
    setTts(input) {
      const cur = state.tts
      const baseURL = input.baseURL ?? cur.baseURL
      const url = baseURL ? parseUrl(baseURL) : undefined
      if (baseURL && !url) throw new UserError("Text-to-speech URL must be an http(s) URL")
      const provider = input.provider ?? cur.provider
      if (!PROVIDERS.includes(provider)) throw new UserError("provider must be off, builtin or external")
      if (provider === "external" && !url) throw new UserError("Set the text-to-speech endpoint's URL")
      const speed = Number(input.speed ?? cur.speed)
      if (!(speed >= 0.5 && speed <= 2)) throw new UserError("speed must be between 0.5 and 2")
      const voice = String(input.voice ?? cur.voice)
      if (!/^[a-z]{2}_[a-z]+$/.test(voice)) throw new UserError("Unknown voice")
      if (typeof input.apiKey === "string") {
        if (input.apiKey) writeFileAtomic(ttsKeyFile, input.apiKey.trim(), 0o600)
        else fs.rmSync(ttsKeyFile, { force: true })
      }
      state.tts = {
        provider,
        voice,
        speed: Math.round(speed * 100) / 100,
        baseURL: url ? url.href.replace(/\/+$/, "") : "",
        model: String(input.model || cur.model || "tts-1").slice(0, 200),
        externalVoice: String(input.externalVoice || cur.externalVoice || "alloy").slice(0, 100),
        hasKey: fs.existsSync(ttsKeyFile),
      }
      save()
    },
    ttsKey: () => (fs.existsSync(ttsKeyFile) ? fs.readFileSync(ttsKeyFile, "utf8").trim() : ""),
    remote: (id) => state.remotes.find((r) => r.id === id),
    token(remote) {
      if (!fs.existsSync(credFile)) return undefined
      return parseCredentials(fs.readFileSync(credFile, "utf8")).get(credentialKey(remote.baseURL))?.token
    },
    saveRemote(input) {
      const type = ["github", "gitea", "generic"].includes(input.type) ? input.type : "generic"
      const baseURL = type === "github" ? "https://github.com" : String(input.baseURL ?? "").trim()
      const url = parseUrl(baseURL)
      if (!url) throw new UserError("Base URL must be an http(s) URL")
      const existing = input.id ? state.remotes.find((r) => r.id === input.id) : undefined
      const clash = state.remotes.find(
        (r) => r.id !== existing?.id && credentialKey(r.baseURL) === credentialKey(url.href),
      )
      if (clash) throw new UserError(`${url.host} is already set up as "${clash.name || clash.type}"`)
      const remote = {
        id: existing?.id ?? crypto.randomBytes(6).toString("hex"),
        type,
        name: String(input.name ?? "").trim() || (type === "github" ? "GitHub" : type === "gitea" ? "Gitea" : url.host),
        baseURL: url.origin + url.pathname.replace(/\/+$/, ""),
        username: String(input.username ?? "").trim(),
        commitName: String(input.commitName ?? "").trim(),
        commitEmail: String(input.commitEmail ?? "").trim(),
      }
      const creds = fs.existsSync(credFile) ? parseCredentials(fs.readFileSync(credFile, "utf8")) : new Map()
      const key = credentialKey(remote.baseURL)
      if (existing && credentialKey(existing.baseURL) !== key) {
        const old = creds.get(credentialKey(existing.baseURL))
        creds.delete(credentialKey(existing.baseURL))
        if (old && !input.token) creds.set(key, old)
      }
      if (typeof input.token === "string" && input.token.trim())
        creds.set(key, { username: remote.username || "git", token: input.token.trim() })
      else if (creds.has(key)) creds.set(key, { ...creds.get(key), username: remote.username || "git" })
      writeFileAtomic(credFile, formatCredentials(creds), 0o600)
      state.remotes = existing ? state.remotes.map((r) => (r.id === remote.id ? remote : r)) : [...state.remotes, remote]
      save()
      writeGit()
      writeEgress()
      return remote
    },
    removeRemote(id) {
      state.remotes = state.remotes.filter((r) => r.id !== id)
      fs.rmSync(path.join(identityDir, `identity-${id}.conf`), { force: true })
      save()
      writeGit()
      writeEgress()
    },
    readOpencodeConfig: () => (fs.existsSync(opencodeFile) ? fs.readFileSync(opencodeFile, "utf8") : "{}\n"),
    writeOpencodeConfig(text) {
      let parsed
      try {
        parsed = JSON.parse(text)
      } catch (error) {
        throw new UserError(`Not valid JSON: ${error.message}`)
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new UserError("Must be a JSON object")
      writeFileAtomic(opencodeFile, text.endsWith("\n") ? text : text + "\n")
    },
  }
}

const PROVIDERS = ["off", "builtin", "external"]

const REMEMBER = { action: "clank_remember", resource: "*", effect: "deny" }
const isRemember = (r) => r?.action === REMEMBER.action && r?.effect === "deny"
/** With agent memories off, the remember tool is denied, which takes it out of every agent's tools. */
export function rememberRule(config, enabled) {
  const next = { ...config }
  const strip = (list) => (list ?? []).filter((r) => !isRemember(r))
  const top = strip(config.permissions)
  next.permissions = enabled ? top : [...top, REMEMBER]
  if (!next.permissions.length) delete next.permissions
  // Chat (and chat with search off) allow clank tools in their own rules, so they need their own deny.
  const agents = { ...(config.agents ?? {}) }
  for (const id of ["chat", "chat_offline"]) {
    const kept = strip(agents[id]?.permissions)
    const list = enabled ? kept : [...kept, REMEMBER]
    if (list.length) agents[id] = { ...(agents[id] ?? {}), permissions: list }
    else if (agents[id]) {
      const { permissions: _, ...rest } = agents[id]
      if (Object.keys(rest).length) agents[id] = rest
      else delete agents[id]
    }
  }
  if (Object.keys(agents).length) next.agents = agents
  else delete next.agents
  return next
}

/** Before 0.2, speech-to-text was an endpoint or nothing. */
export function migrateStt(stt) {
  if (PROVIDERS.includes(stt.provider)) return stt
  return { ...stt, provider: stt.baseURL ? "external" : "off" }
}

export class UserError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}

/** Whether a URL's host is local: a private address or an internal Docker name (no dot, or an underscore). */
export function isLocalHost(url) {
  let host
  try {
    host = new URL(url).hostname.replace(/^\[|\]$/g, "")
  } catch {
    return false
  }
  if (!host) return false
  if (host === "localhost" || !host.includes(".") || host.includes("_") || /\.(local|internal|lan)$/.test(host)) return true
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host)
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])]
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
  }
  return host === "::1" || /^f[cd]/i.test(host) || /^fe80/i.test(host)
}
