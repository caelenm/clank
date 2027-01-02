// clank gateway. Umbrel's app proxy (with Umbrel's login) sends every request here.
//
//   /api/*, /openapi.json  -> the opencode server, with its password added (SSE and WebSocket too)
//   /clank/api/*           -> Settings: endpoint, git remotes, repos, branches, internet, usage
//   everything else        -> the web UI (single-page app)
//
// Requests from the sandbox network (the agent's own container) are refused, so the agent can't
// reach Settings or the authenticated API through the gateway.
import http from "node:http"
import net from "node:net"
import fs from "node:fs"
import path from "node:path"
import { createNetGuard, normalizeAddress, originAllowed, writeAllowed } from "./netguard.mjs"
import { createSettings, endpointHosting, isLocalHost, UserError, parseUrl, allowlist, endpointRequest, savedEndpoint, PROVIDER_ID, REGISTRIES, SEARXNG_CANDIDATES } from "./settings.mjs"
import { createServerApi, createGit } from "./server-api.mjs"
import { createCiWatch } from "./ciwatch.mjs"
import { addressUrl, createBrowserView } from "./browser.mjs"
import { createSkills } from "./skills.mjs"
import { probeReasoning } from "./efficiency.mjs"
import { modelInfo, modelsPath } from "./modelinfo.mjs"
import { testRemote, listRepos, ownerRepo } from "./remotes.mjs"
import { autoAllowedFor, createAutoApprover, createAutoModes } from "./autoapprove.mjs"
import { createChangedFiles, createPageViewer, listShared, serveFile, writeZip, zipEntries } from "./files.mjs"
import { createSpeechClient, createSpeechModels, speechInstalled } from "./speech.mjs"
import { createPacks } from "./packs.mjs"
import { createPreview } from "./preview.mjs"
import { createProcs } from "./procs.mjs"
import { createSessions } from "./sessions.mjs"
import { createEraser, createStorage, createStore } from "./storage.mjs"
import { runDoctor } from "./doctor.mjs"
import { createMcp, MCP_CATALOG } from "./mcp.mjs"
import { createImport } from "./import.mjs"
import { createMcpOAuth, CALLBACK_HTML, CALLBACK_JS } from "./mcpoauth.mjs"
import { redact } from "./redact.mjs"
import { createTrust } from "./trust.mjs"
import { createEditor } from "./editor.mjs"
import { BODY_MAX as IMAGE_BODY, createImages } from "./images.mjs"
import { createRequests } from "./requests.mjs"
import { detectProject } from "./detect.mjs"
import { createMemories } from "./memories.mjs"
import { sq } from "./server-api.mjs"
import { KillSwitchError, installKillSwitch } from "./killswitch.mjs"
import { normalizeSocks, testSocks } from "./socks.mjs"
import { createSearch } from "./search.mjs"
import { createIncognito, isIncognito } from "./incognito.mjs"
import { createLocalAuth, hostAllowed, parseAllowedHosts, LOCKED_HTML, PAIR_HTML, PAIR_JS } from "./localauth.mjs"
import { createFolders } from "./folders.mjs"
import { checkpointWriter } from "./checkpoints.mjs"
import { instructionIndex } from "./efficiency.mjs"
import { createSandboxProxy } from "./sandboxproxy.mjs"
import { createUsage } from "./usage.mjs"
import { createAutomations } from "./automations.mjs"

const env = process.env
const PORT = Number(env.PORT ?? 8080)
const SERVER_URL = env.CLANK_SERVER_URL ?? "http://caelen-clank_server_1:4096"
const SERVER_HOST = env.CLANK_SERVER_HOST ?? new URL(SERVER_URL).hostname
const PASSWORD = env.OPENCODE_SERVER_PASSWORD ?? ""
const WEB_ROOT = env.CLANK_WEB_ROOT ?? "/app/web"
const WORKSPACE = env.CLANK_WORKSPACE ?? "/workspace"
const CONFIG_DIR = env.CLANK_CONFIG_DIR ?? "/config"
const SPEECH_DIR = env.CLANK_SPEECH_DIR ?? "/speech"
const PACKAGES_DIR = env.CLANK_PACKAGES ?? "/opt/packages"
const CACHE_DIR = env.XDG_CACHE_HOME ?? "/home/oc/.cache"
const RESOURCES = { memory: env.CLANK_MEM_LIMIT ?? "4g", cpus: env.CLANK_CPUS ?? "2", pids: env.CLANK_PIDS_LIMIT ?? "2048" }
// Local mode (the Windows and Mac apps): no Umbrel login in front, so the gateway signs browsers in itself
// (localauth.mjs) and serves only the Host names it was published under.
const LOCAL = env.CLANK_AUTH === "local"
const ALLOWED_HOSTS = parseAllowedHosts(env.CLANK_ALLOWED_HOSTS)
const HOST_URL = env.CLANK_HOST_URL ?? ""
// Which desktop app runs this gateway (CLANK_PLATFORM): names it in Settings → Folders.
const HOST_OS = ["mac", "linux"].includes(env.CLANK_PLATFORM) ? env.CLANK_PLATFORM : "windows"

const log = {
  info: (...a) => console.log(new Date().toISOString(), ...a),
  warn: (...a) => console.warn(new Date().toISOString(), "WARN", ...a),
}

if (!PASSWORD) log.warn("OPENCODE_SERVER_PASSWORD is empty; the server will refuse the gateway")
if (LOCAL && !ALLOWED_HOSTS.length) log.warn("CLANK_AUTH=local without CLANK_ALLOWED_HOSTS: every request will be refused")
const localAuth = LOCAL ? createLocalAuth({ stateDir: env.CLANK_STATE_DIR ?? "/state", log }) : undefined
const folders = createFolders({ url: LOCAL ? HOST_URL : "", token: env.CLANK_HOST_TOKEN ?? "", hostOS: HOST_OS, log })

const settings = createSettings({
  stateDir: env.CLANK_STATE_DIR ?? "/state",
  configDir: env.CLANK_CONFIG_DIR ?? "/config",
  egressDir: env.CLANK_EGRESS_DIR ?? "/egress",
  // The agent's container reaches model endpoints and git remotes through the gateway, which adds
  // the keys (sandboxproxy.mjs): its name on the sandbox network. Empty turns that off (tests).
  sandboxUrl: env.CLANK_SANDBOX_URL ?? "http://clank-gateway:8090",
  log,
})
settings.writeAll()

// The kill switch covers the gateway's own calls too: only clank's containers and self-hosted endpoints.
installKillSwitch({
  isOffline: () => settings.get().offline,
  internal: () =>
    [SERVER_URL, env.CLANK_SPEECH_URL ?? "http://caelen-clank_speech_1:8000", "http://localhost", "http://127.0.0.1", ...(HOST_URL ? [HOST_URL] : [])]
      .map((u) => new URL(u).hostname.toLowerCase())
      .concat(new URL(SERVER_URL).hostname),
  selfHosted: () => {
    const { images } = settings.get()
    return [...allowlist(settings.get()).map((e) => e.host), ...(images.baseURL && endpointHosting(images) === "self" ? [new URL(images.baseURL).hostname.toLowerCase()] : [])]
  },
})

const guard = createNetGuard({
  serverHost: SERVER_HOST,
  blockHosts: (env.CLANK_EGRESS_HOST ?? "caelen-clank_egress_1").split(",").filter(Boolean),
  // Umbrel's app proxy, by container name (<app-id>_app_proxy_1): the only client served.
  proxyHosts: (env.CLANK_PROXY_HOST ?? "caelen-clank_app_proxy_1").split(",").filter(Boolean),
  log,
  onChange: (cidrs) => settings.setClients(cidrs),
})
// Tests run the gateway without a sandbox; never set this on the Umbrel.
const trustAll = env.CLANK_GATEWAY_TRUST_ALL === "1"

const speechModels = createSpeechModels({ dir: SPEECH_DIR, baseUrl: env.CLANK_HF_URL ?? "https://huggingface.co", log })
const SPEECH_INSTALLED = speechInstalled(env.CLANK_PROFILES)
const speech = createSpeechClient({ url: env.CLANK_SPEECH_URL ?? "http://caelen-clank_speech_1:8000", installed: SPEECH_INSTALLED })

const serverApi = createServerApi({ serverUrl: SERVER_URL, password: PASSWORD })
const git = createGit({ shell: serverApi.shell, workspace: WORKSPACE })
const reloadLocations = () => serverApi.request("POST", "/api/location/reload")
const skills = createSkills({
  dir: path.join(env.CLANK_CONFIG_DIR ?? "/config", "plugins"),
  opencodeDir: path.join(env.CLANK_CONFIG_DIR ?? "/config", "opencode"),
  legacyDir: path.join(env.CLANK_CONFIG_DIR ?? "/config", "skills"),
  baseUrl: env.CLANK_SKILLS_URL ?? "https://raw.githubusercontent.com", reload: () => serverApi.request("POST", "/api/location/reload"),
  // A skill that needs a connector (Linear, GitHub…) says so until it's set up in Tools.
  connector: (id) => {
    const base = MCP_CATALOG.find((c) => c.id === id)
    const e = mcp.server(id)
    const ready = Boolean(e?.enabled) && (e.auth !== "oauth" || mcpOAuth.status(id).connected)
    return { id, title: e?.title ?? base?.title ?? id, ready }
  },
  log })
const browserView = createBrowserView({ host: new URL(SERVER_URL).hostname, port: Number(env.CLANK_BROWSER_PORT ?? 9222), log })
const ciWatch = createCiWatch({
  settings,
  stateDir: env.CLANK_STATE_DIR ?? "/state",
  requestsDir: path.join(env.CLANK_CONFIG_DIR ?? "/config", "state", "watch"),
  request: serverApi.request,
  resolveDir: (dir) => git.origin(dir),
  log,
})
const SANDBOX_URL = env.CLANK_SANDBOX_URL ?? "http://clank-gateway:8090"
// Sign-in for remote MCP servers: tokens stay in /state/oauth, the sandbox port adds them.
const mcpOAuth = createMcpOAuth({ stateDir: env.CLANK_STATE_DIR ?? "/state", server: (id) => mcp.server(id), log })
const instructions = instructionIndex()
const tokenUsage = createUsage({ stateDir: env.CLANK_STATE_DIR ?? "/state", log })
// Summaries the gateway wrote itself up to 0.4.36: nothing reads them any more.
fs.rmSync(path.join(env.CLANK_STATE_DIR ?? "/state", "summary-cache.json"), { force: true })
const mcp = createMcp({
  oauth: mcpOAuth,
  settings,
  configDir: env.CLANK_CONFIG_DIR ?? "/config",
  stateDir: env.CLANK_STATE_DIR ?? "/state",
  // Remote MCP servers go through the gateway's sandbox port, which adds their secrets; local ones
  // with secrets run in the mcp container (server/clank-mcp-host.mjs), which alone mounts them.
  sandboxUrl: SANDBOX_URL,
  mcpHostUrl: env.CLANK_MCP_HOST_URL ?? "http://clank-mcp:9000",
  // Only when it's mounted (it is in every compose file from 0.4.27 on).
  mcpSecretsDir: [env.CLANK_MCP_SECRETS_DIR ?? "/mcp-secrets"].find((d) => fs.existsSync(d)) ?? "",
  request: serverApi.request,
  reload: reloadLocations,
  log,
})
const importer = createImport({ settings, mcp })
try {
  // opencode may already be running with the old entries: reload it once it answers.
  if (mcp.writeConfig()) setTimeout(() => void reloadLocations().catch((e) => log.warn?.(`reload after MCP fix: ${e.message}`)), 15_000)
} catch (e) {
  log.warn?.(`opencode.json MCP entries: ${e.message}`)
}
const trust = createTrust({
  stateDir: env.CLANK_STATE_DIR ?? "/state",
  configDir: env.CLANK_CONFIG_DIR ?? "/config",
  policyDir: env.CLANK_POLICY_DIR ?? "/policy",
  workspace: WORKSPACE,
  reload: reloadLocations,
  log,
})
trust.render()
// Scheduled prompts: your approval, and their spending limits (automations.mjs).
const automations = createAutomations({ stateDir: env.CLANK_STATE_DIR ?? "/state", policyDir: env.CLANK_POLICY_DIR ?? "/policy", workspace: WORKSPACE, settings, request: serverApi.request, usage: tokenUsage, git, trust, log })
// Requests are created after packs below (they need its catalog).
let requests
const packs = createPacks({
  dirs: [env.CLANK_PACKS_DIR ?? "/app/packs", ...(env.CLANK_PACKS_EXTRA ?? "").split(":").filter(Boolean)],
  settings,
  shell: serverApi.shell,
  shellStream: serverApi.shellStream,
  log,
})
// Settings → Internet & sandbox → Storage: only what clank downloaded and can download again.
const storage = createStorage({
  cacheDir: CACHE_DIR,
  packagesDir: PACKAGES_DIR,
  packsDir: path.join(PACKAGES_DIR, "packs"),
  protectedDirs: [WORKSPACE, CONFIG_DIR],
  models: () =>
    speechModels
      .list()
      .filter((m) => m.state === "ready")
      .map((m) => ({ id: m.id, title: m.title, path: path.join(SPEECH_DIR, m.id) })),
  removeModel: (id) => speechModels.remove(id),
  // clank-pack owns a pack's folder, shims and lock entry; this also keeps its hosts and job in sync.
  removePack: (id) => packs.uninstall(id),
  // Repos and the workspace's file folders, and the caches tools keep in the home folder.
  workspaceDir: WORKSPACE,
  homeDir: env.CLANK_HOME_DIR ?? "/home/oc",
  // The desktop apps and Docker hosts don't give the gateway the home and package volumes: the server measures them.
  store: fs.existsSync(PACKAGES_DIR) ? undefined : createStore({ shell: serverApi.shell, workspace: WORKSPACE }),
  erase: createEraser({ shell: serverApi.shell, workspace: WORKSPACE }),
  // Which repos hold work that isn't committed or pushed, from git in the server (one shell call).
  repoState: async (dirs) => {
    const script = `for d in ${dirs.map(sq).join(" ")}; do s=$(git -C "$d" status --porcelain 2>/dev/null | head -c1); u=$(git -C "$d" log --branches --not --remotes --oneline 2>/dev/null | head -c1); printf '%s\\t%s\\t%s\\n' "$d" "$s" "$u"; done`
    const r = await serverApi.shell(WORKSPACE, script, { wait: 30_000 })
    const out = {}
    for (const line of r.output.split("\n")) {
      const [dir, dirty, unpushed] = line.split("\t")
      if (dir) out[dir] = { dirty: Boolean(dirty), unpushed: Boolean(unpushed) }
    }
    return out
  },
  log,
})
// How many of the container's processes are in use, and what chats left running (server/clank-procs.mjs).
const procs = createProcs({ dir: path.join(CONFIG_DIR, "state", "procs"), request: serverApi.request, log })
const sweepProcs = () => void procs.sweep().catch((e) => log.warn(`procs: ${e?.message ?? e}`))
setInterval(sweepProcs, 60_000).unref()
// Settings → Internet & sandbox → Chats: every chat, every Code session, or both.
const sessions = createSessions({ request: serverApi.request, worktreeRemove: (dir) => git.worktreeRemove(dir), workspace: WORKSPACE, log })
// Incognito sessions: in the server's RAM, deleted when left, only their cost kept for Usage.
const incognito = createIncognito({ stateDir: env.CLANK_STATE_DIR ?? "/state", request: serverApi.request, shell: serverApi.shell, log })
const sweepIncognito = (all = false) => void incognito.sweep({ all }).catch((e) => log.warn(`incognito sweep: ${e?.message ?? e}`))
// At start, every one left from before (the browser that had it open lost it with the gateway).
setTimeout(() => sweepIncognito(true), 20_000).unref()
setInterval(() => sweepIncognito(), 10 * 60_000).unref()
const memories = createMemories({
  stateDir: env.CLANK_STATE_DIR ?? "/state",
  memoryDir: env.CLANK_MEMORY_DIR ?? "/memory",
  requestsDir: path.join(env.CLANK_CONFIG_DIR ?? "/config", "state", "memory"),
  settings,
  log,
  // Nothing from an incognito session is remembered.
  refuse: (sessionID) => incognito.has(sessionID),
})
requests = createRequests({ dir: path.join(env.CLANK_CONFIG_DIR ?? "/config", "state", "requests"), packs, settings, log })

// ---------------------------------------------------------------------------------------------
// helpers

function send(res, status, body, headers = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body)
  res.writeHead(status, {
    "content-type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/json",
    "cache-control": "no-store",
    ...headers,
  })
  res.end(text)
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on("data", (c) => {
      size += c.length
      if (size > limit) {
        reject(new UserError("Request too large", 413))
        req.destroy()
      } else chunks.push(c)
    })
    req.on("end", () => resolve(Buffer.concat(chunks)))
    req.on("error", reject)
  })
}

async function readJson(req, limit) {
  const buf = await readBody(req, limit)
  if (!buf.length) return {}
  try {
    return JSON.parse(buf.toString("utf8"))
  } catch {
    throw new UserError("Body is not JSON")
  }
}

function publicSettings() {
  const s = settings.get()
  return {
    internet: s.internet,
    egress: s.egress,
    offline: s.offline,
    endpointLocal: isLocalHost(s.endpoint?.baseURL),
    searchLocal: s.search?.provider === "searxng" && isLocalHost(s.search?.searxngURL),
    localServices: s.localServices,
    socks: { ...s.socks, hasPassword: Boolean(settings.socksPassword()) },
    kiwix: s.kiwix,
    registries: [...REGISTRIES, ...settings.packRegistries()],
    endpoint: s.endpoint,
    endpoints: settings.endpoints(),
    providerID: PROVIDER_ID,
    defaultModel: s.defaultModel,
    chatModel: s.chatModel ?? "",
    smallModel: s.smallModel,
    remotes: s.remotes.map((r) => ({ ...r, hasToken: Boolean(settings.token(r)) })),
    stt: { provider: s.stt.provider, baseURL: s.stt.baseURL, model: s.stt.model, hasKey: s.stt.hasKey },
    tts: s.tts,
    images: { ...s.images, hosting: s.images.baseURL ? endpointHosting(s.images) : "" },
    speechInstalled: SPEECH_INSTALLED,
    newBranchPerSession: s.newBranchPerSession,
    worktreePerSession: s.worktreePerSession !== false,
    allowlist: allowlist(s),
    allowedHosts: s.allowedHosts ?? [],
    personalization: s.personalization,
    subagents: s.subagents,
    search: s.search,
    compaction: s.compaction,
    usage: s.usage,
    ui: s.ui,
    ciWatch: s.ciWatch,
    sandbox: guard.cidrs(),
    resources: { ...RESOURCES, editable: folders.available },
    // The Windows and Mac apps: Settings → Folders instead of Umbrel's login and app data.
    desktop: LOCAL,
    hostOS: LOCAL ? HOST_OS : undefined,
    folders: folders.available,
    workspace: WORKSPACE,
  }
}

/** Settings → Search → Test: asks the SearXNG instance for JSON results (format=json must be enabled). */
async function testSearxng(text) {
  const base = parseUrl(text)
  if (!base) throw new UserError("Enter an http(s) URL")
  const url = `${base.href.replace(/\/+$/, "")}/search?q=${encodeURIComponent("clank test")}&format=json`
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000), headers: { accept: "application/json" } }).catch((e) => {
    throw new UserError(`Could not reach ${base.host}: ${e.cause?.code ?? e.message}`, 502)
  })
  if (res.status === 403) throw new UserError("SearXNG refused JSON (403). Add json to search.formats in its settings.yml, then restart it.", 502)
  if (!res.ok) throw new UserError(`SearXNG answered ${res.status}`, 502)
  const json = await res.json().catch(() => undefined)
  if (!json || !Array.isArray(json.results)) throw new UserError("That answered, but not with SearXNG's JSON. Check the URL and that json is in search.formats.", 502)
  return { ok: true, results: json.results.length }
}

// A SearXNG app next to clank: used as soon as it answers, until you pick a search provider yourself.
async function detectSearxng() {
  const search = settings.get().search
  if (search.chosen || search.provider === "searxng" || settings.get().offline) return
  for (const url of SEARXNG_CANDIDATES) {
    try {
      await testSearxng(url)
      settings.setSearch({ provider: "searxng", searxngURL: url }, { auto: true })
      log.info(`search: using SearXNG at ${url}`)
      return
    } catch {}
  }
}
setTimeout(() => void detectSearxng(), 20_000).unref()
setInterval(() => void detectSearxng(), 10 * 60_000).unref()

const storedEndpoint = (id) => savedEndpoint(settings.endpoints(), id)

async function endpointFetch(pathname, input, init = {}) {
  const { base, headers } = endpointRequest(settings.endpoints(), settings.apiKey, input)
  if (!base) throw new UserError("Set the endpoint's base URL first")
  const url = base.href.replace(/\/+$/, "") + (pathname === "/models" ? modelsPath(base.hostname) : pathname)
  const res = await fetch(url, { ...init, headers, signal: AbortSignal.timeout(60_000) }).catch(
    (e) => {
      throw new UserError(`Could not reach ${base.host}: ${e.cause?.code ?? e.message}`, 502)
    },
  )
  const text = await res.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  if (!res.ok) throw new UserError(`${base.host} answered ${res.status}: ${json?.error?.message ?? text.slice(0, 200)}`, 502)
  return json
}

/** One chat completion to an endpoint, for the efficiency probe: `{ status, json }`, whatever the status. */
async function endpointPost(input, body) {
  const { base, headers } = endpointRequest(settings.endpoints(), settings.apiKey, input)
  if (!base) throw new UserError("Set the endpoint's base URL first")
  const res = await fetch(base.href.replace(/\/+$/, "") + "/chat/completions", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(180_000),
  }).catch((e) => {
    throw new UserError(`Could not reach ${base.host}: ${e.cause?.code ?? e.message}`, 502)
  })
  const text = await res.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = { error: { message: text.slice(0, 200) } }
  }
  return { status: res.status, json }
}

/** The model a check of a saved endpoint uses: the one asked for, the default if it is this endpoint's, or its first. */
function checkModel(stored, asked) {
  if (asked) return asked
  const ref = settings.get().defaultModel ?? ""
  if (!stored) return ref
  return ref.startsWith(`${stored.providerID}/`) ? ref.slice(stored.providerID.length + 1) : stored.models.find((m) => m.id)?.id
}

/** The most models of one endpoint the reasoning probe asks on its own. */
const PROBE_MODELS = 6
/**
 * Remote endpoints: ask a model of a saved one what it takes in place of earlier
 * steps' reasoning (efficiency.mjs), and keep the answer on the endpoint. One at a time per model.
 */
const probing = new Map()
function probeReplay(endpointId, model) {
  const id = endpointId ?? PROVIDER_ID
  const key = `${id}\n${model}`
  if (probing.has(key)) return probing.get(key)
  const stored = storedEndpoint(id)
  const run = (async () => {
    if (!stored?.baseURL) throw new UserError("Save the endpoint first", 404)
    if (!model || !stored.models.some((m) => m.id === model)) throw new UserError("Pick a model of this endpoint")
    const result = await probeReasoning({ model, baseURL: stored.baseURL, post: (body) => endpointPost({ endpointId: id }, body) })
    settings.setReplay(id, model, result)
    log.info(`efficiency: ${stored.name || id} ${model} takes earlier reasoning as ${result.mode}: ${result.reason}`)
    return { ...result, model }
  })().finally(() => probing.delete(key))
  probing.set(key, run)
  return run
}

/** The models of an endpoint the probe asks: the default first if it is one of them, at most PROBE_MODELS. */
function probeModels(e) {
  const first = checkModel(e)
  const ids = e.models.map((m) => m.id).filter(Boolean)
  return [...new Set([first, ...ids].filter((m) => ids.includes(m)))].slice(0, PROBE_MODELS)
}

/** Ask every model of an endpoint in turn (`all`), or those not asked yet. */
async function probeEndpoint(e, all = false) {
  const out = []
  for (const model of probeModels(e)) {
    if (!all && e.replay?.[model]) continue
    out.push(await probeReplay(e.id, model).catch((err) => ({ model, error: err?.message ?? String(err) })))
  }
  return out
}

/** Cloned repos: /workspace/<owner>/<repo> (and /workspace/<name>) that hold a .git folder. */
function scanWorkspace() {
  const found = []
  const consider = (dir, name) => {
    try {
      const head = fs.readFileSync(path.join(dir, ".git", "HEAD"), "utf8").trim()
      const branch = head.startsWith("ref: refs/heads/") ? head.slice(16) : head.slice(0, 7)
      const stat = fs.statSync(path.join(dir, ".git"))
      found.push({ dir, name, branch, modified: stat.mtimeMs })
      return true
    } catch {
      return false
    }
  }
  let owners = []
  try {
    owners = fs.readdirSync(WORKSPACE, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith("."))
  } catch {
    return found
  }
  for (const owner of owners) {
    const ownerDir = path.join(WORKSPACE, owner.name)
    if (consider(ownerDir, owner.name)) continue
    let repos = []
    try {
      repos = fs.readdirSync(ownerDir, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith("."))
    } catch {}
    for (const repo of repos) consider(path.join(ownerDir, repo.name), `${owner.name}/${repo.name}`)
  }
  return found.sort((a, b) => b.modified - a.modified)
}

const searchSessions = createSearch(serverApi)

// Usage: cost per session and per day, from the assistant messages opencode stores.
const usageCache = new Map()
async function usage() {
  const sessions = []
  let cursor
  for (let i = 0; i < 50; i++) {
    const page = await serverApi.request("GET", "/api/session", { query: { limit: 200, cursor, archived: undefined } })
    sessions.push(...page.data)
    cursor = page.cursor?.next
    if (!cursor || page.data.length < 200) break
  }
  const byDay = new Map()
  const rows = []
  const hidden = new Set(sessions.filter(isIncognito).map((s) => s.id))
  for (const s of sessions) {
    let entry = usageCache.get(s.id)
    if (!entry || entry.updated !== s.time.updated) {
      const days = new Map()
      let next
      for (let i = 0; i < 100; i++) {
        const page = await serverApi.request("GET", `/api/session/${s.id}/message`, {
          query: next ? { type: "assistant", limit: 200, cursor: next } : { type: "assistant", limit: 200, order: "asc" },
        })
        for (const m of page.data) {
          if (!m.cost) continue
          const day = new Date(m.time.completed ?? m.time.created).toISOString().slice(0, 10)
          days.set(day, (days.get(day) ?? 0) + m.cost)
        }
        next = page.cursor?.next
        if (!next || page.data.length < 200) break
      }
      entry = { updated: s.time.updated, days }
      usageCache.set(s.id, entry)
    }
    for (const [day, cost] of entry.days) byDay.set(day, (byDay.get(day) ?? 0) + cost)
    // An incognito session still open shows its cost, never its title or folder.
    const secret = hidden.has(s.id) || hidden.has(s.parentID)
    rows.push({
      id: s.id,
      parentID: s.parentID,
      title: secret ? "Untitled" : s.title ?? "Untitled",
      directory: secret ? undefined : s.location?.directory,
      cost: s.cost ?? 0,
      tokens: s.tokens,
      updated: s.time.updated,
    })
  }
  // Incognito sessions that have ended: their cost per day, as "Untitled", and nothing else.
  for (const r of incognito.usage()) {
    byDay.set(r.day, (byDay.get(r.day) ?? 0) + r.cost)
    rows.push({ id: `incognito-${r.day}`, title: "Untitled", cost: r.cost, updated: Date.parse(`${r.day}T23:59:59Z`), incognito: r.sessions })
  }
  for (const r of images.usage()) {
    byDay.set(r.day, (byDay.get(r.day) ?? 0) + r.cost)
    rows.push({ id: `images-${r.day}`, title: `Images: ${r.pictures} picture${r.pictures === 1 ? "" : "s"}`, cost: r.cost, updated: Date.parse(`${r.day}T23:59:59Z`), images: true })
  }
  return {
    sessions: rows.sort((a, b) => b.updated - a.updated),
    days: [...byDay].map(([day, cost]) => ({ day, cost })).sort((a, b) => (a.day < b.day ? 1 : -1)),
    total: rows.reduce((t, r) => t + r.cost, 0),
  }
}

// ---------------------------------------------------------------------------------------------
// /clank/api routes

const routes = []
const route = (method, pattern, handler) => routes.push({ method, pattern, handler })

route("GET", /^\/clank\/api\/settings$/, () => publicSettings())

route("PUT", /^\/clank\/api\/internet$/, async (req) => {
  const body = await readJson(req)
  settings.setInternet(Boolean(body.on))
  return publicSettings()
})

route("PUT", /^\/clank\/api\/egress$/, async (req) => {
  settings.setEgress(String((await readJson(req)).mode))
  return publicSettings()
})

// Settings → Internet & sandbox: fully offline mode, its local services, and the offline library.
route("PUT", /^\/clank\/api\/offline$/, async (req) => {
  settings.setOffline(Boolean((await readJson(req)).on))
  return publicSettings()
})

route("PUT", /^\/clank\/api\/socks$/, async (req) => {
  settings.setSocks(await readJson(req))
  return publicSettings()
})
// Tests what is typed. The saved password goes only to the saved proxy and username.
route("POST", /^\/clank\/api\/socks\/test$/, async (req) => {
  if (settings.get().offline) throw new KillSwitchError("the SOCKS5 proxy")
  const input = await readJson(req)
  const saved = settings.get().socks
  const next = normalizeSocks({ ...input, enabled: true }, saved)
  const same = next.host === saved.host && next.port === saved.port && next.username === saved.username
  return testSocks({ ...next, password: typeof input.password === "string" ? input.password : same ? settings.socksPassword() : "" })
})

route("PUT", /^\/clank\/api\/local-services$/, async (req) => {
  settings.setLocalServices((await readJson(req)).services)
  return publicSettings()
})

route("PUT", /^\/clank\/api\/kiwix$/, async (req) => {
  settings.setKiwix(await readJson(req))
  return publicSettings()
})

// Plugins: skills downloaded from their pinned GitHub commits
route("GET", /^\/clank\/api\/plugins$/, () => ({ plugins: skills.list(), skills: skills.skills() }))
route("POST", /^\/clank\/api\/plugins\/([\w-]+)$/, (req, m) => ({ plugins: skills.install(m[1]), skills: skills.skills() }))
route("DELETE", /^\/clank\/api\/plugins\/([\w-]+)$/, async (req, m) => ({ plugins: await skills.remove(m[1]), skills: skills.skills() }))

// Settings → Agents, Search, Interface
route("PUT", /^\/clank\/api\/subagents$/, async (req) => {
  settings.setSubagents(await readJson(req))
  await reloadLocations().catch(() => {})
  return publicSettings()
})
route("PUT", /^\/clank\/api\/search$/, async (req) => {
  settings.setSearch(await readJson(req))
  await reloadLocations().catch(() => {})
  return publicSettings()
})
route("POST", /^\/clank\/api\/search\/test$/, async (req) => testSearxng(String((await readJson(req)).url ?? settings.get().search.searxngURL ?? "")))
route("PUT", /^\/clank\/api\/compaction$/, async (req) => {
  settings.setCompaction(await readJson(req))
  await reloadLocations().catch(() => {})
  return publicSettings()
})
route("GET", /^\/clank\/api\/instructions\/(ses_[\w-]{1,128})$/, (_req, m) => ({ paths: instructions.list(m[1]) }))
// Input tokens spent on remote model endpoints (usage.mjs), and the weekly allowance to show them against.
route("GET", /^\/clank\/api\/tokens$/, async () => tokenUsage.summary(settings.get().usage))
route("PUT", /^\/clank\/api\/tokens$/, async (req) => {
  settings.setUsage(await readJson(req))
  return { settings: publicSettings(), tokens: tokenUsage.summary(settings.get().usage) }
})
route("PUT", /^\/clank\/api\/ui$/, async (req) => {
  settings.setUi(await readJson(req))
  return publicSettings()
})

// Packs: toolchains installed into /opt/packages by clank-pack, in the server.
route("GET", /^\/clank\/api\/packs$/, async (req, m, url) => {
  if (url.searchParams.get("refresh") !== "0") await packs.refresh().catch((e) => log.warn(`packs: ${e.message}`))
  return packs.view()
})
route("POST", /^\/clank\/api\/packs\/([\w-]+)\/install$/, async (req, m) => packs.install(m[1], await readJson(req)))
route("PUT", /^\/clank\/api\/packs\/([\w-]+)\/hosts$/, async (req, m) => packs.keepHosts(m[1], Boolean((await readJson(req)).keep)))
route("DELETE", /^\/clank\/api\/packs\/([\w-]+)$/, (req, m) => packs.uninstall(m[1]))

// Settings → Tools: MCP servers in opencode.json
route("GET", /^\/clank\/api\/mcp$/, () => mcp.list())
// Settings → Tools → Import (import.mjs): servers and rules from Claude Code or Codex.
route("POST", /^\/clank\/api\/import\/preview$/, async (req) => importer.preview(await readJson(req)))
route("POST", /^\/clank\/api\/import$/, async (req) => importer.save(await readJson(req)))
route("POST", /^\/clank\/api\/mcp$/, async (req) => mcp.save(await readJson(req)))
route("PUT", /^\/clank\/api\/mcp\/([a-z][a-z0-9_]*)$/, async (req, m) => mcp.save({ ...(await readJson(req)), id: m[1], update: true }))
route("DELETE", /^\/clank\/api\/mcp\/([a-z][a-z0-9_]*)$/, (req, m) => mcp.remove(m[1]))
// Sign in to a remote MCP server (mcpoauth.mjs). The redirect URI is the address this window opened
// clank by, so the provider sends the popup back here.
route("POST", /^\/clank\/api\/mcp\/([a-z][a-z0-9_]*)\/oauth$/, async (req, m) => {
  const body = await readJson(req)
  const origin = req.headers.origin && req.headers.origin !== "null" ? req.headers.origin : `${req.headers["x-forwarded-proto"] === "https" ? "https" : "http"}://${req.headers.host}`
  return mcpOAuth.start(m[1], { redirectUri: `${origin}/clank/oauth/callback`, clientId: body.clientId, clientSecret: body.clientSecret })
})
route("POST", /^\/clank\/api\/mcp\/oauth\/complete$/, async (req) => mcpOAuth.complete(await readJson(req)))
route("DELETE", /^\/clank\/api\/mcp\/([a-z][a-z0-9_]*)\/oauth$/, async (req, m) => {
  mcpOAuth.forget(m[1])
  return mcp.list()
})

// A repo's own opencode config runs only once trusted (patches/0002).
route("GET", /^\/clank\/api\/trust$/, (req, m, url) => (url.searchParams.get("dir") ? trust.check(url.searchParams.get("dir")) : { trusted: trust.list() }))
route("POST", /^\/clank\/api\/trust$/, async (req) => {
  const body = await readJson(req)
  return trust.trust(String(body.dir ?? ""), String(body.hash ?? ""))
})
route("DELETE", /^\/clank\/api\/trust$/, (req, m, url) => trust.revoke(url.searchParams.get("dir") ?? ""))

// What a repo needs: packs it seems to use, pinned language versions (mise), dependency fetches.
const repoDir = (dir) => {
  const d = path.posix.resolve(String(dir ?? "/"))
  if (!d.startsWith(WORKSPACE + "/") || d.split("/").some((p) => p.startsWith(".") && p.length > 1)) throw new UserError("Not a repository folder")
  return d
}
route("GET", /^\/clank\/api\/detect$/, async (req, m, url) => {
  const dir = repoDir(url.searchParams.get("dir"))
  await packs.refresh().catch(() => {})
  const installed = Object.fromEntries(packs.view().packs.filter((p) => p.installed).map((p) => [p.id, p.installed]))
  return { dir, ...detectProject(dir, packs.catalog, installed) }
})
// Downloads mise makes for language versions: the tools' own release hosts.
const MISE_HOSTS = ["github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com", "mise-versions.jdx.dev", "nodejs.org", "go.dev", "dl.google.com", "static.rust-lang.org", "www.python.org", "cache.ruby-lang.org"]
route("POST", /^\/clank\/api\/prepare$/, async (req) => {
  const dir = repoDir((await readJson(req)).dir)
  const cmds = detectProject(dir, packs.catalog, {}).prepare
  if (!cmds.length) throw new UserError("No lock file or manifest clank knows how to prepare")
  return packs.job("prepare", dir.slice(WORKSPACE.length + 1), `cd ${sq(dir)} && ${cmds.join(" && ")}`, [...REGISTRIES, ...settings.packRegistries()])
})
route("POST", /^\/clank\/api\/mise$/, async (req) => {
  const dir = repoDir((await readJson(req)).dir)
  return packs.job("mise", dir.slice(WORKSPACE.length + 1), `cd ${sq(dir)} && mise trust --yes . >/dev/null 2>&1; mise install --yes`, MISE_HOSTS)
})

// Auto mode, per session: recorded here, where the agent can't change it (see autoapprove.mjs).
const autoModes = createAutoModes({ stateDir: env.CLANK_STATE_DIR ?? "/state" })
route("PUT", /^\/clank\/api\/sessions\/(ses_\w{6,60})\/mode$/, async (req, m) => autoModes.set(m[1], (await readJson(req)).mode === "auto"))
route("GET", /^\/clank\/api\/sessions\/(ses_\w{6,60})\/mode$/, (req, m) => ({ sessionID: m[1], auto: autoModes.has(m[1]) }))

// Requests from the agent (clank MCP: pack_request, egress_request), answered by a card.
route("GET", /^\/clank\/api\/requests$/, () => ({ requests: requests.list() }))
route("POST", /^\/clank\/api\/requests\/([a-z0-9-]+)$/, async (req, m) => {
  const r = await requests.decide(m[1], (await readJson(req)).decision === "allow" ? "allow" : "deny")
  if (!r) throw new UserError("No such request (already answered?)", 404)
  return { request: r, requests: requests.list() }
})
route("DELETE", /^\/clank\/api\/hosts\/([a-z0-9.-]+)$/, (req, m) => {
  settings.removeAllowedHost(m[1])
  return publicSettings()
})

// Settings → Personalization: name, memories
route("GET", /^\/clank\/api\/memories$/, (req, m, url) => (url.searchParams.get("format") === "markdown" ? { markdown: memories.markdown() } : memories.list()))
route("POST", /^\/clank\/api\/memories$/, async (req) => ({ memory: memories.add(await readJson(req)), ...memories.list() }))
route("PUT", /^\/clank\/api\/memories\/(mem_[0-9a-f]+)$/, async (req, m) => ({ memory: memories.update(m[1], await readJson(req)), ...memories.list() }))
route("DELETE", /^\/clank\/api\/memories\/(mem_[0-9a-f]+)$/, (req, m) => (memories.remove(m[1]), memories.list()))
route("DELETE", /^\/clank\/api\/memories$/, () => (memories.clear(), memories.list()))
route("PUT", /^\/clank\/api\/personalization$/, async (req) => {
  settings.setPersonalization(await readJson(req))
  memories.render()
  await reloadLocations().catch(() => {})
  return { settings: publicSettings(), ...memories.list() }
})

route("GET", /^\/clank\/api\/doctor$/, async () => ({
  rows: await runDoctor({
    settings,
    endpointModels: async () => {
      const json = await endpointFetch("/models", {}, { method: "GET" })
      return json?.data ?? json?.models ?? []
    },
    shell: serverApi.shell,
    packs,
    speech,
    mcp,
    denialsFile: env.CLANK_DENIED_LOG ?? "/egress-log/denied.log",
    local: LOCAL,
    dataDirs: [env.CLANK_SPEECH_DIR ?? "/speech", env.CLANK_MEMORY_DIR ?? "/memory", env.CLANK_STATE_DIR ?? "/state", env.CLANK_POLICY_DIR ?? "/policy"],
  }),
}))

route("GET", /^\/clank\/api\/search$/, async (req, m, url) => searchSessions(url.searchParams.get("q") ?? "", () => req.socket.destroyed))

route("PUT", /^\/clank\/api\/preferences$/, async (req) => {
  const body = await readJson(req)
  if ("newBranchPerSession" in body) settings.setNewBranchPerSession(body.newBranchPerSession)
  if ("worktreePerSession" in body) settings.setWorktreePerSession(body.worktreePerSession)
  return publicSettings()
})

route("PUT", /^\/clank\/api\/endpoint$/, async (req) => {
  settings.setEndpoint(await readJson(req))
  return publicSettings()
})

// Incognito: a RAM folder for a new session, its id once created, and the end (also by sendBeacon on pagehide).
route("POST", /^\/clank\/api\/incognito$/, () => incognito.start())
route("POST", /^\/clank\/api\/incognito\/(ses_\w{6,60})$/, (req, m) => (incognito.register(m[1]), { ok: true }))
route("POST", /^\/clank\/api\/incognito\/(ses_\w{6,60})\/end$/, (req, m) => incognito.end(m[1]))

// The endpoint refused an image: this model is text-only from now on, in every location.
route("POST", /^\/clank\/api\/endpoints\/no-vision$/, async (req) => {
  const body = await readJson(req)
  const changed = settings.learnNoVision(String(body.providerID ?? ""), String(body.modelID ?? ""))
  if (changed) await reloadLocations().catch(() => {})
  return { changed, settings: publicSettings() }
})

route("PUT", /^\/clank\/api\/endpoints$/, async (req) => {
  settings.setEndpoints(await readJson(req))
  // Every location's model list follows at once, not when opencode next notices the file.
  await reloadLocations().catch(() => {})
  return publicSettings()
})
// What a remote endpoint takes in place of earlier steps' reasoning.
// With `model`, that one; without, every model of the endpoint (at most PROBE_MODELS).
route("POST", /^\/clank\/api\/endpoint\/replay$/, async (req) => {
  const body = await readJson(req)
  const e = storedEndpoint(body.endpointId ?? PROVIDER_ID)
  if (!e?.baseURL) throw new UserError("Save the endpoint first", 404)
  const results = body.model ? [await probeReplay(e.id, String(body.model))] : await probeEndpoint(e, true)
  return { results, settings: publicSettings() }
})

/** Vision, context and prices of an endpoint's models from its metadata routes (no model calls). */
async function endpointModelInfo(input, list) {
  const { base, headers } = endpointRequest(settings.endpoints(), settings.apiKey, input)
  if (!base) return {}
  const origin = base.origin
  const get = async (url, init = {}) => {
    try {
      if (new URL(url).origin !== origin) return undefined
      const res = await fetch(url, { method: "GET", ...init, headers: { ...headers, ...(init.body ? { "content-type": "application/json" } : {}) }, signal: AbortSignal.timeout(8_000) })
      return res.ok ? await res.json() : undefined
    } catch {
      return undefined
    }
  }
  return modelInfo(list, { get, base: base.href })
}

route("POST", /^\/clank\/api\/endpoint\/models$/, async (req) => {
  const body = await readJson(req)
  const json = await endpointFetch("/models", body, { method: "GET" })
  const list = json?.data ?? json?.models ?? []
  const ids = list.map((m) => m.id ?? m.name).filter(Boolean)
  return { models: [...new Set(ids)].sort(), info: await endpointModelInfo(body, list) }
})

// Re-read vision and prices for every saved endpoint (Cowork asks when the model's are unknown).
// Also on a timer: Ollama reports the context window it runs only while the model is loaded, and
// a stored window bigger than that lets the server cut the conversation (gateway/modelinfo.mjs).
async function refreshModelInfo({ needed = false } = {}) {
  for (const e of settings.endpoints()) {
    if (!e.baseURL) continue
    // The timer: what a remote service said about its models stays so, and its list can be megabytes.
    if (needed && endpointHosting(e) === "remote" && (e.models ?? []).every((m) => m.context && m.visionSource && m.visionSource !== "guess")) continue
    try {
      const json = await endpointFetch("/models", { endpointId: e.id }, { method: "GET" })
      settings.applyModelInfo(e.id, await endpointModelInfo({ endpointId: e.id }, json?.data ?? json?.models ?? []))
    } catch {
      // An endpoint without /models: what its ids say is still worth keeping.
      settings.applyModelInfo(e.id, await endpointModelInfo({ endpointId: e.id }, (e.models ?? []).map((m) => ({ id: m.id }))))
    }
  }
}
route("POST", /^\/clank\/api\/endpoints\/refresh-info$/, async () => {
  await refreshModelInfo()
  return publicSettings()
})
const refreshQuietly = () => void refreshModelInfo({ needed: true }).catch((e) => log.warn(`model info refresh: ${e?.message ?? e}`))
setTimeout(refreshQuietly, 30_000).unref()
setInterval(refreshQuietly, 10 * 60_000).unref()

route("POST", /^\/clank\/api\/endpoint\/test$/, async (req) => {
  const body = await readJson(req)
  const stored = storedEndpoint(body.endpointId)
  const ref = settings.get().defaultModel ?? ""
  const fallback = stored ? (ref.startsWith(`${stored.providerID}/`) ? ref.slice(stored.providerID.length + 1) : stored.models.find((m) => m.id)?.id) : ref
  const model = body.model || fallback
  if (!model) throw new UserError("Pick a model to test")
  const started = Date.now()
  const json = await endpointFetch("/chat/completions", body, {
    method: "POST",
    body: JSON.stringify({
      model,
      stream: false,
      max_tokens: 200,
      messages: [
        { role: "system", content: "You can call tools. Always answer by calling the ping tool." },
        { role: "user", content: "Call the ping tool with text set to hello." },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "ping",
            description: "Replies pong.",
            parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
          },
        },
      ],
    }),
  })
  const call = json?.choices?.[0]?.message?.tool_calls?.[0]
  // For a remote endpoint, the check also asks again how it takes earlier reasoning.
  const replay =
    call && stored?.baseURL && stored.hosting === "remote" && (!body.baseURL || String(body.baseURL).replace(/\/+$/, "") === stored.baseURL)
      ? await probeReplay(stored.id, model).catch((e) => ({ model, error: e?.message ?? String(e) }))
      : undefined
  return {
    ok: Boolean(call),
    ...(replay ? { replay } : {}),
    toolCall: call ? { name: call.function?.name, arguments: call.function?.arguments } : undefined,
    reply: call ? undefined : json?.choices?.[0]?.message?.content ?? "",
    usage: json?.usage,
    reportsCost: typeof json?.usage?.cost === "number",
    ms: Date.now() - started,
  }
})

route("PUT", /^\/clank\/api\/stt$/, async (req) => {
  settings.setStt(await readJson(req))
  return publicSettings()
})

route("POST", /^\/clank\/api\/stt\/transcribe$/, async (req) => {
  const stt = settings.get().stt
  if (stt.provider === "off") throw new UserError("Speech-to-text is off (Settings → Voice)", 404)
  const audio = await readBody(req, 25 * 1024 * 1024)
  const type = req.headers["content-type"] || "audio/webm"
  // ?model= asks for one built-in model by name (the speech tests do this); without it the
  // service picks for this hardware.
  const wanted = new URL(req.url, "http://gateway").searchParams.get("model") ?? undefined
  if (stt.provider === "builtin") return speech.transcribe(audio, type, wanted)
  const form = new FormData()
  form.append("file", new Blob([audio], { type }), type.includes("ogg") ? "speech.ogg" : type.includes("mp4") ? "speech.mp4" : "speech.webm")
  form.append("model", stt.model || "whisper-1")
  const key = settings.sttKey()
  const res = await fetch(stt.baseURL + "/audio/transcriptions", {
    method: "POST",
    body: form,
    headers: key ? { authorization: `Bearer ${key}` } : {},
    signal: AbortSignal.timeout(120_000),
  }).catch((e) => {
    throw new UserError(`Could not reach the speech-to-text endpoint: ${e.cause?.code ?? e.message}`, 502)
  })
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw new UserError(json?.error?.message ?? `speech-to-text answered ${res.status}`, 502)
  return { text: json.text ?? "", model: stt.model }
})

// Text to speech: settings (PUT), voices, and one chunk of speech (POST, up to 1000 characters).
route("PUT", /^\/clank\/api\/tts$/, async (req) => {
  settings.setTts(await readJson(req))
  return publicSettings()
})
route("GET", /^\/clank\/api\/tts\/voices$/, () => speech.voices())

async function speakExternal(tts, { text, speed }) {
  const key = settings.ttsKey()
  const res = await fetch(tts.baseURL + "/audio/speech", {
    method: "POST",
    headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify({ model: tts.model, input: text, voice: tts.externalVoice, speed, response_format: "mp3" }),
    signal: AbortSignal.timeout(120_000),
  }).catch((e) => {
    throw new UserError(`Could not reach the text-to-speech endpoint: ${e.cause?.code ?? e.message}`, 502)
  })
  if (!res.ok) {
    const json = await res.json().catch(() => ({}))
    throw new UserError(json?.error?.message ?? `text-to-speech answered ${res.status}`, 502)
  }
  return { audio: Buffer.from(await res.arrayBuffer()), type: res.headers.get("content-type") ?? "audio/mpeg" }
}

async function handleSpeak(req, res) {
  try {
    const tts = settings.get().tts
    if (tts.provider === "off") throw new UserError("Text-to-speech is off (Settings → Voice)", 404)
    const body = await readJson(req)
    const text = String(body.text ?? "").trim()
    if (!text) throw new UserError("text is required")
    if (text.length > 1000) throw new UserError("text is longer than 1000 characters; send it in pieces")
    const speed = Number(body.speed ?? tts.speed) || 1
    const out =
      tts.provider === "builtin"
        ? await speech.speak({ text, voice: String(body.voice ?? tts.voice), speed })
        : await speakExternal(tts, { text, speed })
    res.writeHead(200, { "content-type": out.type, "content-length": out.audio.length, "cache-control": "no-store" })
    res.end(out.audio)
  } catch (error) {
    send(res, error instanceof UserError ? error.status : 500, { error: error.message })
  }
}

// A fixed request marker in gateway-only state. Launchers read it on the
// next start. No host filesystem paths or container engine access in the UI.
const docsRequest = path.join(env.CLANK_STATE_DIR ?? "/state", "install-documents")
route("GET", /^\/clank\/api\/components\/documents$/, () => ({
  installed: env.CLANK_SERVER_IMAGE !== "server-core", pending: fs.existsSync(docsRequest),
}))
route("POST", /^\/clank\/api\/components\/documents$/, () => {
  if (env.CLANK_SERVER_IMAGE !== "server-core" || settings.get().offline) throw new UserError("Enable internet access to install TeX.", 400)
  fs.writeFileSync(docsRequest, "documents", { mode: 0o600 })
  return { pending: true }
})
if (env.CLANK_SERVER_IMAGE === "server") {
  try { fs.unlinkSync(docsRequest) } catch {}
}
const voiceRequest = path.join(env.CLANK_STATE_DIR ?? "/state", "install-voice")
route("POST", /^\/clank\/api\/components\/voice$/, () => {
  if (!env.CLANK_PROFILES || settings.get().offline) throw new UserError("Enable internet access before requesting local speech.", 400)
  fs.writeFileSync(voiceRequest, "voice", { mode: 0o600 })
  return { pending: true }
})
if (SPEECH_INSTALLED) {
  try { fs.unlinkSync(voiceRequest) } catch {}
}

// Local speech models: list (with download progress), download, remove.
route("GET", /^\/clank\/api\/speech\/models$/, async () => {
  if (!SPEECH_INSTALLED) {
    return { models: speechModels.list(), service: { ok: false, optional: true, pending: fs.existsSync(voiceRequest), error: "The local speech service needs an additional image download." } }
  }
  const service = await speech.models().then(
    (r) => ({
      ok: true,
      loaded: r.data.filter((m) => m.state === "loaded").map((m) => m.id),
      active: r.data.filter((m) => m.active).map((m) => m.id),
      // Models that loaded but failed their self-check, and why: they are left out, so the
      // user isn't stuck with a transcript that only looks like words.
      broken: r.data.filter((m) => m.error).map((m) => ({ id: m.id, error: m.error })),
      // What each model that has been loaded heard in the fixed clip: the plain answer to
      // "is the model that ran actually working".
      selftest: Object.fromEntries(r.data.filter((m) => m.selftest).map((m) => [m.id, m.selftest])),
      provider: r.provider ?? "cpu",
      gpu: r.gpu ?? undefined,
    }),
    (e) => ({ ok: false, error: e.message }),
  )
  return { models: speechModels.list(), service }
})
route("POST", /^\/clank\/api\/speech\/models\/([\w.-]+)\/download$/, (req, m) => ({ models: speechModels.download(m[1]) }))
route("DELETE", /^\/clank\/api\/speech\/models\/([\w.-]+)$/, (req, m) => ({ models: speechModels.remove(m[1]) }))

// Storage: caches, installed libraries, packs and speech models, ranked by what they take. All of
// it downloads again; the user's repos, chats, settings and credentials are never objects here.
route("GET", /^\/clank\/api\/storage$/, () => storage.list())
route("POST", /^\/clank\/api\/storage\/delete$/, async (req) => {
  const body = await readJson(req)
  return storage.remove({ ids: Array.isArray(body.ids) ? body.ids.map(String) : [], all: body.all === true })
})

// Every chat, every Code session, or both; what kind has to be said.
route("GET", /^\/clank\/api\/chats$/, () => sessions.count())
route("POST", /^\/clank\/api\/chats\/delete$/, async (req) => {
  const result = await sessions.removeAll((await readJson(req)).kind)
  trust.render()
  sweepProcs()
  return result
})

route("GET", /^\/clank\/api\/remotes$/, () => publicSettings().remotes)

route("POST", /^\/clank\/api\/remotes$/, async (req) => {
  const remote = settings.saveRemote(await readJson(req))
  return { remote, settings: publicSettings() }
})

route("PUT", /^\/clank\/api\/remotes\/([\w-]+)$/, async (req, m) => {
  const remote = settings.saveRemote({ ...(await readJson(req)), id: m[1] })
  return { remote, settings: publicSettings() }
})

route("DELETE", /^\/clank\/api\/remotes\/([\w-]+)$/, (req, m) => {
  settings.removeRemote(m[1])
  return publicSettings()
})

route("POST", /^\/clank\/api\/remotes\/([\w-]+)\/test$/, async (req, m) => {
  const remote = settings.remote(m[1])
  if (!remote) throw new UserError("No such remote", 404)
  return testRemote(remote, settings.token(remote))
})

route("GET", /^\/clank\/api\/remotes\/([\w-]+)\/repos$/, async (req, m, url) => {
  const remote = settings.remote(m[1])
  if (!remote) throw new UserError("No such remote", 404)
  return listRepos(remote, settings.token(remote), url.searchParams.get("q") ?? "")
})

route("GET", /^\/clank\/api\/workspace$/, () => ({ root: WORKSPACE, repos: scanWorkspace() }))

route("POST", /^\/clank\/api\/workspace\/clone$/, async (req) => {
  const body = await readJson(req)
  const { owner, repo, url } = ownerRepo(body.url)
  const target = path.posix.join(WORKSPACE, owner, repo)
  const output = await git.clone(url, target)
  return { dir: target, output }
})

route("POST", /^\/clank\/api\/workspace\/init$/, async (req) => {
  const body = await readJson(req)
  const name = String(body.name ?? "").trim()
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(name) || name.startsWith(".")) throw new UserError("Use letters, digits, . _ -")
  const target = path.posix.join(WORKSPACE, "local", name)
  const output = await git.init(target)
  return { dir: target, output }
})

route("GET", /^\/clank\/api\/git\/branches$/, async (req, m, url) => git.branches(url.searchParams.get("dir")))

route("POST", /^\/clank\/api\/git\/checkout$/, async (req) => {
  const body = await readJson(req)
  const output = await git.checkout(body.dir, body)
  return { output, branches: await git.branches(body.dir) }
})

route("POST", /^\/clank\/api\/git\/discard-reviewed$/, async req => {
  const { sessionID, file, patch } = await readJson(req)
  if (!/^ses_[\w-]+$/.test(sessionID)) throw new UserError("Invalid session")
  const info = (await serverApi.request("GET", `/api/session/${sessionID}`)).data
  if (info.metadata?.clankSurface !== "code" || info.revert || isIncognito(info)) throw new UserError("Unavailable in this session")
  const diff = (await serverApi.request("GET", `/api/session/${sessionID}/diff`)).data
  if (!diff.some(d => d.file === file && d.patch === patch)) throw new UserError("Review the latest diff first", 409)
  await git.discardReviewed(info.location.directory, file, patch)
  return { ok: true }
})

// A Code session's own worktree (Settings → Agents → Isolate each session in a worktree): made
// before the session, so its folder is the session's directory; trusted when its repo is.
route("POST", /^\/clank\/api\/git\/worktree$/, async (req) => {
  const body = await readJson(req)
  const wt = await git.worktreeAdd(body.dir, body.name)
  trust.render()
  return wt
})

// Deleting a session removes its worktree when nothing in it would be lost; otherwise says why not.
route("DELETE", /^\/clank\/api\/git\/worktree$/, async (req, m, url) => {
  const result = await git.worktreeRemove(url.searchParams.get("dir"))
  if (result.removed) trust.render()
  return result
})

route("POST", /^\/clank\/api\/git\/fetch$/, async (req) => {
  const body = await readJson(req)
  const output = await git.fetch(body.dir)
  return { output, branches: await git.branches(body.dir) }
})

route("POST", /^\/clank\/api\/git\/push$/, async (req) => {
  const body = await readJson(req)
  const output = await git.push(body.dir)
  // Watch the pushed branch's CI and pull request when its remote is watched (Settings → Git).
  const watch = body.sessionID ? await ciWatch.watchDir(body.dir, body.sessionID).catch((e) => ({ watching: false, reason: e.message })) : undefined
  return { output, branches: await git.branches(body.dir), watch }
})

// Settings → Git → Watch CI and pull requests (Gitea 1.21+)
route("GET", /^\/clank\/api\/remotes\/([\w-]+)\/ci$/, async (req, m) => {
  const remote = settings.remote(m[1])
  if (!remote) throw new UserError("No such remote", 404)
  if (remote.type !== "gitea") return { supported: false, reason: "Only Gitea remotes can be watched." }
  const s = await ciWatch.support(remote)
  return { supported: s.ok, version: s.version, reason: s.reason, on: Boolean(settings.get().ciWatch?.[remote.id]) }
})
route("PUT", /^\/clank\/api\/remotes\/([\w-]+)\/ci$/, async (req, m) => {
  const remote = settings.remote(m[1])
  if (!remote) throw new UserError("No such remote", 404)
  const on = Boolean((await readJson(req)).on)
  if (on) {
    if (remote.type !== "gitea" && remote.type !== "github") throw new UserError("Only Gitea and GitHub remotes can be watched")
    const s = await ciWatch.support(remote)
    if (!s.ok) throw new UserError(`${s.reason}. Watching needs Gitea 1.21 or later.`)
  }
  settings.setCiWatch(remote.id, on)
  return publicSettings()
})
route("GET", /^\/clank\/api\/ciwatch$/, (req, m, url) => {
  const id = url.searchParams.get("sessionID")
  return { watches: ciWatch.list().filter((w) => !id || w.sessionID === id) }
})

route("GET", /^\/clank\/api\/config\/opencode$/, () => ({ text: settings.readOpencodeConfig() }))

route("PUT", /^\/clank\/api\/config\/opencode$/, async (req) => {
  const body = await readJson(req)
  settings.writeOpencodeConfig(String(body.text ?? ""))
  return { text: settings.readOpencodeConfig() }
})

route("GET", /^\/clank\/api\/usage$/, () => usage())

route("GET", /^\/clank\/api\/automations$/, () => automations.list())
route("POST", /^\/clank\/api\/automations$/, async (req) => automations.create(await readJson(req)))
route("PUT", /^\/clank\/api\/automations\/(aut_\w+)$/, async (req, m) => automations.update(m[1], await readJson(req)))
route("DELETE", /^\/clank\/api\/automations\/(aut_\w+)$/, (req, m) => automations.remove(m[1]))
route("GET", /^\/clank\/api\/automations\/(aut_\w+)\/runs$/, (req, m) => automations.runs(m[1]))
route("POST", /^\/clank\/api\/automations\/(aut_\w+)\/(pause|resume|run|reset)$/, (req, m) => automations[m[2]](m[1]))

const pageViewer = createPageViewer({ workspace: WORKSPACE })
const listChanged = createChangedFiles({ request: serverApi.request, workspace: WORKSPACE })
route("GET", /^\/clank\/api\/files$/, async (req, m, url) =>
  url.searchParams.get("kind") === "changed" ? { files: await listChanged() } : { files: listShared(WORKSPACE) },
)

// The side panel's editor: reading here, writing in the server's container (editor.mjs).
const editor = createEditor({ workspace: WORKSPACE, shell: serverApi.shell, upload: serverApi.upload, trust })
// The Images page and its endpoint (images.mjs).
const images = createImages({ stateDir: env.CLANK_STATE_DIR ?? "/state", workspace: WORKSPACE, settings, upload: serverApi.upload, shell: serverApi.shell, log })
route("GET", /^\/clank\/api\/images$/, () => images.list())
route("POST", /^\/clank\/api\/images$/, async (req) => images.start(await readJson(req, IMAGE_BODY)))
route("DELETE", /^\/clank\/api\/images\/([\w.-]{1,160})$/, (req, m) => images.remove(m[1]))
route("DELETE", /^\/clank\/api\/images\/jobs\/([0-9a-f]{16})$/, (req, m) => images.cancel(m[1]))
route("PUT", /^\/clank\/api\/image-endpoint$/, async (req) => {
  settings.setImages(await readJson(req))
  return publicSettings()
})
route("POST", /^\/clank\/api\/image-endpoint\/models$/, async (req) => images.models(await readJson(req)))
const EDIT_BODY = 14 * 1024 * 1024 // 2 MB of text, which JSON can make six times longer
route("GET", /^\/clank\/api\/edit\/tree$/, (req, m, url) => editor.tree(url.searchParams.get("dir"), url.searchParams.get("path") ?? ""))
route("GET", /^\/clank\/api\/edit\/file$/, (req, m, url) =>
  editor.open(url.searchParams.get("dir"), url.searchParams.get("path") ?? "", { show: url.searchParams.get("show") === "1", known: url.searchParams.get("known") ?? undefined }),
)
route("POST", /^\/clank\/api\/edit\/related$/, async (req) => {
  const body = await readJson(req, EDIT_BODY)
  return editor.related(body.dir, body.path, typeof body.text === "string" ? body.text : undefined)
})
route("POST", /^\/clank\/api\/edit\/(save|create|mkdir|move|remove)$/, async (req, m) => editor[m[1]](await readJson(req, EDIT_BODY)))

route("GET", /^\/clank\/api\/browser$/, () => browserView.status())
route("POST", /^\/clank\/api\/browser\/input$/, async (req) => browserView.input(await readJson(req)))
route("POST", /^\/clank\/api\/browser\/close$/, async (req) => browserView.close((await readJson(req)).target))
route("POST", /^\/clank\/api\/browser\/open$/, async (req) => preview.open({ url: addressUrl((await readJson(req)).url) }))
// The side panel's Preview tab: the project's dev server, shown in that browser.
const preview = createPreview({
  shell: serverApi.shell,
  workspace: WORKSPACE,
  packs,
  registries: () => [...REGISTRIES, ...settings.packRegistries()],
  agentTool: () => Boolean(settings.get().mcp?.preview?.catalog === "preview" && settings.get().mcp.preview.enabled),
})
route("GET", /^\/clank\/api\/preview$/, (req, m, url) => preview.status(url.searchParams.get("dir")))
route("GET", /^\/clank\/api\/preview\/logs$/, (req, m, url) => preview.logs(url.searchParams.get("id")))
route("POST", /^\/clank\/api\/preview\/setup$/, async (req) => preview.setup((await readJson(req)).needs))
route("POST", /^\/clank\/api\/preview\/install$/, async (req) => preview.install(await readJson(req)))
route("POST", /^\/clank\/api\/preview\/start$/, async (req) => preview.start(await readJson(req)))
route("POST", /^\/clank\/api\/preview\/stop$/, async (req) => preview.stop(await readJson(req)))
route("GET", /^\/clank\/api\/display$/, async () => ({ running: await displayUp() }))

// Settings → Folders (the Windows and Mac apps): the folders on the computer the agent may use.
route("GET", /^\/clank\/api\/folders$/, () => folders.list())
route("POST", /^\/clank\/api\/folders$/, async (req) => folders.add((await readJson(req)).mode))
route("PUT", /^\/clank\/api\/folders\/([\w.-]{1,64})$/, async (req, m) => folders.setMode(m[1], (await readJson(req)).mode))
route("DELETE", /^\/clank\/api\/folders\/([\w.-]{1,64})$/, (req, m) => folders.remove(m[1]))
// Settings → Internet & sandbox → Resources (the Windows, Mac and Linux apps; Umbrel shows them read-only).
route("GET", /^\/clank\/api\/resources$/, () => folders.resources())
route("GET", /^\/clank\/api\/processes$/, () => procs.status())
route("POST", /^\/clank\/api\/processes\/clear$/, () => procs.sweep({ all: true }))
route("PUT", /^\/clank\/api\/resources$/, async (req) => folders.setResources(await readJson(req)))

route("GET", /^\/clank\/api\/health$/, () => ({ ok: true, sandbox: guard.cidrs() }))


async function handleClank(req, res, url) {
  if (url.pathname === "/clank/api/tts" && req.method === "POST") return handleSpeak(req, res)
  if (url.pathname === "/clank/api/files/raw" && (req.method === "GET" || req.method === "HEAD")) {
    try {
      return serveFile(req, res, WORKSPACE, url)
    } catch (error) {
      return send(res, error instanceof UserError ? error.status : 500, { error: error.message })
    }
  }
  // A web page the agent made, running: a frame page, then once the page inside it.
  if ((url.pathname === "/clank/api/files/view" || url.pathname === "/clank/api/files/run") && req.method === "GET") {
    try {
      return await pageViewer[url.pathname.endsWith("view") ? "view" : "run"](req, res, url)
    } catch (error) {
      return send(res, error instanceof UserError ? error.status : 500, { error: error.message })
    }
  }
  // The side panel's live view of the shared browser (server-sent events).
  if (url.pathname === "/clank/api/browser/stream" && req.method === "GET") return browserView.stream(req, res, { target: url.searchParams.get("target") ?? undefined })
  // Several files as one zip: a form POST (paths as JSON), so the browser downloads it natively.
  if (url.pathname === "/clank/api/files/zip" && req.method === "POST") {
    let entries
    try {
      const body = (await readBody(req)).toString("utf8")
      const raw = (req.headers["content-type"] ?? "").includes("application/json") ? JSON.parse(body).paths : JSON.parse(new URLSearchParams(body).get("paths") ?? "[]")
      entries = zipEntries(WORKSPACE, raw)
    } catch (error) {
      return send(res, error instanceof UserError ? error.status : 400, { error: error instanceof SyntaxError ? "paths must be a JSON list" : error.message })
    }
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "")
    res.writeHead(200, {
      "content-type": "application/zip",
      "content-disposition": `attachment; filename="clank-files-${stamp}.zip"`,
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    })
    return writeZip(res, entries).catch((e) => {
      log.warn(`zip: ${e.message}`)
      res.destroy(e)
    })
  }
  for (const r of routes) {
    if (r.method !== req.method) continue
    const m = r.pattern.exec(url.pathname)
    if (!m) continue
    try {
      const result = await r.handler(req, m, url)
      return send(res, 200, result ?? {})
    } catch (error) {
      const status = error instanceof UserError ? error.status : 500
      if (status >= 500) log.warn(`${req.method} ${url.pathname}:`, redact(error.stack ?? error.message))
      return send(res, status, { error: error.message, ...(error instanceof UserError && error.code ? { code: error.code } : {}) })
    }
  }
  return send(res, 404, { error: "not found" })
}

// ---------------------------------------------------------------------------------------------
// proxy to opencode

const upstream = new URL(SERVER_URL)
const AUTH = "Basic " + Buffer.from(`opencode:${PASSWORD}`).toString("base64")
const HOP = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer"])

function proxyHeaders(req) {
  const headers = {}
  for (const [k, v] of Object.entries(req.headers)) {
    // The gateway checks Origin itself (originAllowed); opencode would only accept localhost.
    if (HOP.has(k) || k === "authorization" || k === "cookie" || k === "host" || k === "origin" || k === "referer") continue
    headers[k] = v
  }
  headers.host = upstream.host
  headers.authorization = AUTH
  headers["x-forwarded-proto"] = "http"
  return headers
}

function proxy(req, res) {
  const out = http.request(
    { host: upstream.hostname, port: upstream.port || 80, method: req.method, path: req.url, headers: proxyHeaders(req) },
    (up) => {
      const headers = { ...up.headers }
      delete headers["www-authenticate"] // never let the browser pop up a password prompt
      delete headers["set-cookie"]
      for (const h of HOP) delete headers[h]
      if (String(headers["content-type"] ?? "").startsWith("text/event-stream")) {
        headers["cache-control"] = "no-cache"
        headers["x-accel-buffering"] = "no"
        res.socket?.setNoDelay(true)
      }
      res.writeHead(up.statusCode ?? 502, headers)
      up.pipe(res)
    },
  )
  out.on("error", (e) => {
    if (!res.headersSent) send(res, 502, { _tag: "GatewayError", message: `opencode server unreachable: ${e.code ?? e.message}` })
    else res.destroy()
  })
  req.on("aborted", () => out.destroy())
  res.on("close", () => out.destroy())
  req.pipe(out)
}

// The Display panel: noVNC (websockify) in the server on port 6080, for GUI tests. It exists only
// while the agent runs clank-display start (image built with GUI_TEST=true).
//
// Whatever answers on that port is the agent's, so its pages must not act as clank: they're
// served with a sandbox policy (scripts run, but in an opaque origin, with no access to clank's
// cookies, storage or API; the gateway refuses Origin "null" everywhere except this socket).
const DISPLAY_PORT = Number(env.CLANK_DISPLAY_PORT ?? 6080)
const displayPath = (url) => url.slice("/display".length) || "/"

function proxyDisplay(req, res) {
  const headers = { ...req.headers, host: `${upstream.hostname}:${DISPLAY_PORT}` }
  for (const h of ["cookie", "authorization", "origin", "referer", ...HOP]) delete headers[h]
  const out = http.request({ host: upstream.hostname, port: DISPLAY_PORT, method: req.method, path: displayPath(req.url), headers }, (up) => {
    const h = { ...up.headers }
    for (const x of HOP) delete h[x]
    delete h["set-cookie"]
    delete h["content-security-policy"]
    delete h["access-control-allow-origin"]
    res.writeHead(up.statusCode ?? 502, {
      ...h,
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox allow-scripts; frame-ancestors 'self'",
      // Module scripts from an opaque origin are CORS requests; nothing here takes credentials.
      "access-control-allow-origin": "*",
      "cache-control": "no-store",
    })
    up.pipe(res)
  })
  out.on("error", () => (res.headersSent ? res.destroy() : send(res, 502, "No display is running. Ask the agent to run clank-display start.")))
  req.pipe(out)
}

function displayUpgrade(req, socket, head) {
  const conn = net.connect(DISPLAY_PORT, upstream.hostname, () => {
    const headers = { ...req.headers, host: `${upstream.hostname}:${DISPLAY_PORT}` }
    for (const h of ["cookie", "authorization", "origin", "referer"]) delete headers[h]
    conn.write(`${req.method} ${displayPath(req.url)} HTTP/1.1\r\n` + Object.entries(headers).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : v}\r\n`).join("") + "\r\n")
    if (head?.length) conn.write(head)
    socket.pipe(conn).pipe(socket)
  })
  conn.on("error", () => socket.destroy())
  socket.on("error", () => conn.destroy())
}

function displayUp() {
  return new Promise((resolve) => {
    const s = net.connect(DISPLAY_PORT, upstream.hostname)
    s.setTimeout(1500)
    s.on("connect", () => (s.destroy(), resolve(true)))
    s.on("error", () => resolve(false))
    s.on("timeout", () => (s.destroy(), resolve(false)))
  })
}

function proxyUpgrade(req, socket, head) {
  const conn = net.connect(Number(upstream.port || 80), upstream.hostname, () => {
    const headers = proxyHeaders(req)
    headers.connection = "Upgrade"
    headers.upgrade = req.headers.upgrade
    conn.write(
      `${req.method} ${req.url} HTTP/1.1\r\n` +
        Object.entries(headers)
          .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : v}\r\n`)
          .join("") +
        "\r\n",
    )
    if (head?.length) conn.write(head)
    socket.pipe(conn).pipe(socket)
  })
  conn.on("error", () => socket.destroy())
  socket.on("error", () => conn.destroy())
}

// ---------------------------------------------------------------------------------------------
// static UI

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
}
const CSP =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; " +
  "media-src 'self' blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'"

function serveStatic(req, res, url) {
  if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "method not allowed")
  let rel
  try {
    rel = decodeURIComponent(url.pathname)
  } catch {
    return send(res, 400, "bad path")
  }
  const root = path.resolve(WEB_ROOT)
  let file = path.resolve(root, "." + rel)
  if (!file.startsWith(root + path.sep) && file !== root) return send(res, 404, "not found")
  let stat
  try {
    stat = fs.statSync(file)
    if (stat.isDirectory()) {
      file = path.join(file, "index.html")
      stat = fs.statSync(file)
    }
  } catch {
    if (rel.startsWith("/assets/") || path.extname(rel)) return send(res, 404, "not found")
    file = path.join(root, "index.html")
    try {
      stat = fs.statSync(file)
    } catch {
      return send(res, 503, "The web UI is not built")
    }
  }
  const ext = path.extname(file)
  const immutable = file.includes(`${path.sep}assets${path.sep}`)
  res.writeHead(200, {
    "content-type": MIME[ext] ?? "application/octet-stream",
    "content-length": stat.size,
    "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    ...(ext === ".html" ? { "content-security-policy": CSP } : {}),
  })
  if (req.method === "HEAD") return res.end()
  fs.createReadStream(file).pipe(res)
}

// ---------------------------------------------------------------------------------------------

/**
 * Who may talk to the gateway at all: Umbrel's app proxy (which puts Umbrel's login in front),
 * never the sandbox or the egress proxy, and never another app on Umbrel's network. Resolves to
 * undefined when allowed, else [status, message].
 */
async function refusal(req) {
  if (trustAll) return undefined
  const from = normalizeAddress(req.socket.remoteAddress)
  if (guard.blocked(from)) {
    if (!guard.known()) return [503, "clank is starting (waiting for the opencode server)"]
    log.warn(`refused ${req.method} ${redact(req.url)} from the sandbox (${from})`)
    return [403, "forbidden"]
  }
  // Local mode has no app proxy: Docker publishes the port on 127.0.0.1 only, and a session
  // cookie (localAuth) stands in for Umbrel's login.
  if (!LOCAL && !(await guard.fromProxy(from))) {
    log.warn(`refused ${req.method} ${redact(req.url)} from ${from}: not the app proxy (${guard.proxyAddresses().join(", ") || "not found yet"})`)
    if (!guard.proxyKnown()) return [503, "clank is starting (waiting for the app proxy)"]
    return [403, "forbidden"]
  }
  return undefined
}

/**
 * Local mode's sign-in. Returns true when it has answered the request itself. Public: the web UI's
 * files and the pairing page. Everything else needs a session; a page load without one gets
 * LOCKED_HTML, anything else 401.
 */
async function localGate(req, res, url) {
  if (!hostAllowed(req.headers, ALLOWED_HOSTS)) {
    log.warn(`refused ${req.method} ${url.pathname}: Host ${redact(String(req.headers.host ?? ""))} is not clank's`)
    send(res, 403, "forbidden")
    return true
  }
  const page = { "content-security-policy": CSP, "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "x-frame-options": "DENY" }
  if (url.pathname === "/clank/pair" && req.method === "GET") return send(res, 200, PAIR_HTML, { ...page, "content-type": "text/html; charset=utf-8" }), true
  if (url.pathname === "/clank/pair.js" && req.method === "GET") return send(res, 200, PAIR_JS, { "content-type": "text/javascript; charset=utf-8", "x-content-type-options": "nosniff" }), true
  if (url.pathname === "/clank/auth/pair" && req.method === "POST") {
    if (!originAllowed(req.headers) || !writeAllowed(req.headers, req.method)) return send(res, 403, "cross-origin request refused"), true
    let body = {}
    try {
      body = await readJson(req)
    } catch {}
    const value = localAuth.pair(body.token)
    if (!value) return send(res, 401, { error: "This link has expired. Open the clank app again to sign in." }), true
    log.info("paired a window")
    return send(res, 200, { ok: true }, { "set-cookie": localAuth.cookie(value) }), true
  }
  if (url.pathname === "/clank/auth/logout" && req.method === "POST") {
    if (!originAllowed(req.headers) || !writeAllowed(req.headers, req.method)) return send(res, 403, "cross-origin request refused"), true
    localAuth.revoke(req.headers)
    return send(res, 200, { ok: true }, { "set-cookie": localAuth.clearCookie() }), true
  }
  if (localAuth.authenticated(req.headers)) return false
  const protectedPath =
    url.pathname.startsWith("/clank/") || url.pathname === "/api" || url.pathname.startsWith("/api/") || url.pathname === "/openapi.json" || url.pathname === "/display" || url.pathname.startsWith("/display/")
  if (protectedPath) return send(res, 401, { error: "Not signed in. Open the clank app again to sign in." }), true
  // A page load (not a file): the SPA would only fail without a session.
  const isPage = req.headers["sec-fetch-mode"] === "navigate" || (!path.extname(url.pathname) && String(req.headers.accept ?? "").includes("text/html"))
  if (isPage && (req.method === "GET" || req.method === "HEAD")) return send(res, 200, LOCKED_HTML, { ...page, "content-type": "text/html; charset=utf-8" }), true
  return false
}

const server = http.createServer(async (req, res) => {
  const refused = await refusal(req)
  if (refused) return send(res, ...refused)
  const url = new URL(req.url ?? "/", "http://gateway")
  // The page an MCP server's sign-in sends the popup back to: it holds nothing, and completes only
  // a sign-in this window's session started (mcpoauth.mjs).
  if (url.pathname === "/clank/oauth/callback" && req.method === "GET")
    return send(res, 200, CALLBACK_HTML, { "content-security-policy": CSP, "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "x-frame-options": "DENY", "cache-control": "no-store", "content-type": "text/html; charset=utf-8" })
  if (url.pathname === "/clank/oauth/callback.js" && req.method === "GET") return send(res, 200, CALLBACK_JS, { "content-type": "text/javascript; charset=utf-8", "x-content-type-options": "nosniff" })
  if (LOCAL && (await localGate(req, res, url))) return
  // The sandboxed display page loads its own scripts with Origin "null"; they reach only noVNC.
  if ((url.pathname === "/display" || url.pathname.startsWith("/display/")) && req.headers.origin === "null" && (req.method === "GET" || req.method === "HEAD"))
    return proxyDisplay(req, res)
  if (!originAllowed(req.headers)) {
    log.warn(`refused ${req.method} ${url.pathname} from origin ${redact(req.headers.origin)}`)
    return send(res, 403, "cross-origin request refused")
  }
  // The zip download is a plain form POST that only reads files, so it can't carry the header.
  if (!writeAllowed(req.headers, req.method) && !(url.pathname === "/clank/api/files/zip" && req.method === "POST")) {
    log.warn(`refused ${req.method} ${url.pathname}: a write without the x-clank header`)
    return send(res, 403, "cross-origin request refused")
  }
  if (url.pathname.startsWith("/clank/api/")) return void handleClank(req, res, url)
  if (url.pathname === "/display" || url.pathname.startsWith("/display/")) return proxyDisplay(req, res)
  if (url.pathname === "/api" || url.pathname.startsWith("/api/") || url.pathname === "/openapi.json")
    return proxy(req, res)
  return serveStatic(req, res, url)
})
server.on("upgrade", async (req, socket, head) => {
  const url = new URL(req.url ?? "/", "http://gateway")
  if (await refusal(req)) return socket.destroy()
  // Local mode: sockets (the event stream's WebSocket, the display) need a session too.
  if (LOCAL && (!hostAllowed(req.headers, ALLOWED_HOSTS) || !localAuth.authenticated(req.headers))) return socket.destroy()
  // The display page runs sandboxed, so its socket comes with Origin "null"; it reaches only VNC.
  if (url.pathname.startsWith("/display/") && (req.headers.origin === "null" || originAllowed(req.headers))) return displayUpgrade(req, socket, head)
  if (!originAllowed(req.headers)) return socket.destroy()
  if (!url.pathname.startsWith("/api/")) return socket.destroy()
  proxyUpgrade(req, socket, head)
})
server.requestTimeout = 0
server.headersTimeout = 60_000
server.keepAliveTimeout = 65_000

await guard.start()
if (env.CLANK_SANDBOX_URL !== "")
  await createSandboxProxy({ port: Number(env.CLANK_SANDBOX_PORT ?? 8090), settings, mcp, oauth: mcpOAuth, usage: tokenUsage, automations, instructions, checkpoints: checkpointWriter({ request: serverApi.request, branches: dir => git.branches(dir), log }), fromServer: (address) => guard.fromServer(address), log }).start()
// Installed packs decide which extra registries "Registries only" opens; the server may still be starting.
;(async () => {
  for (let i = 0; i < 30; i++) {
    if (await packs.refresh().then(() => true, () => false)) break
    await new Promise((r) => setTimeout(r, 2000))
  }
  // Worktrees whose folders were deleted (by hand, or by Settings → Storage) are forgotten.
  for (const repo of scanWorkspace()) await git.worktreePrune(repo.dir).catch(() => {})
})()
createAutoApprover({
  serverUrl: SERVER_URL,
  password: PASSWORD,
  isAuto: autoModes.has,
  // Settings → Model endpoints: a model kept out of Auto is never auto-approved.
  autoAllowed: (model) => autoAllowedFor(settings.endpoints(), settings.get().defaultModel, model),
  log,
}).start()
server.listen(PORT, "0.0.0.0", () => log.info(`clank gateway on :${PORT} -> ${SERVER_URL}`))

for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => (tokenUsage.flush(), server.close(() => process.exit(0)) && setTimeout(() => process.exit(0), 2000).unref()))
