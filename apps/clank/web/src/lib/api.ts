// Two backends, both same-origin through the gateway:
//   opencode's API (/api/*) through the generated @opencode/client, with no password (the gateway adds it)
//   the gateway's own Settings routes (/clank/api/*)
import { OpenCode } from "@opencode/client"
import type { PreviewAction } from "./preview"
import type { Trigger } from "./automations"

/** What happens when a conversation with an endpoint gets long: see gateway/context.mjs. */
export type ContextSettings = {
  mode: "summarize" | "trim"
  /** The most input tokens one request should carry. */
  limit: number
  /** "<providerID>/<model>" that writes the summaries; "" for the chat's own model. */
  summarizer: string
  /** The address of the summarizer's service the user said yes to, when it isn't theirs. */
  summarizerURL: string
  /** Why the chat's own model does it instead, for now. */
  problem?: "gone" | "approval" | "offline"
}

/**
 * The gateway refuses a write (anything but GET and HEAD) without `x-clank: 1`: a custom header
 * that a cross-site page can't send without a CORS preflight, which the gateway never grants.
 * Every request the UI makes carries it.
 */
export const WRITE_HEADERS = { "x-clank": "1" } as const

export const opencode = OpenCode.make({ baseUrl: window.location.origin, headers: WRITE_HEADERS })
export type Api = typeof opencode

export type Rates = { input: number; output: number; cacheRead: number; cacheWrite: number }
export type ModelMode = "build" | "plan" | "auto"
type ModelCapabilities = { tools?: boolean; parallel?: boolean; structured?: boolean }
export type EndpointModel = ModelCapabilities & { id: string; name: string; context: number; output: number; modes?: ModelMode[]; rates?: Rates; vision?: boolean; visionSource?: "endpoint" | "guess" | "learned"; ratesSource?: "endpoint" }
/** What an endpoint's metadata says about a model (no model call): see gateway/modelinfo.mjs. */
export type ModelFacts = ModelCapabilities & { vision?: boolean; visionSource?: "endpoint" | "guess" | "learned"; context?: number; output?: number; rates?: Rates; ratesSource?: "endpoint" }
export type Endpoint = {
  id: string
  providerID: string
  name: string
  baseURL: string
  /** "self": on your own hardware (green); "remote": someone else's service (yellow). */
  hosting?: "self" | "remote"
  context?: ContextSettings
  /** What each model took in place of earlier steps' reasoning, asked by the gateway. */
  replay?: Record<string, Replay>
  headers: Record<string, string>
  models: EndpointModel[]
  hasKey: boolean
}
export type Replay = { mode: "empty" | "placeholder" | "full"; reason: string; at?: string }
export type ReplayResult = (Replay & { model: string }) | { model: string; error: string }
export type Remote = {
  id: string
  type: "github" | "gitea" | "generic"
  name: string
  baseURL: string
  username: string
  commitName: string
  commitEmail: string
  hasToken: boolean
}
/** `password`: left out keeps the saved one, "" removes it. */
export type SocksInput = { enabled?: boolean; host: string; port: number; username: string; password?: string }
export type EgressMode = "off" | "registries" | "on"
export type Settings = {
  /** Settings → Images: the Images page's own endpoint. */
  images: { baseURL: string; model: string; hosting: "" | "self" | "remote"; hasKey: boolean }
  internet: boolean
  egress: EgressMode
  /** Settings → Internet & sandbox: the network kill switch (only self-hosted model endpoints). */
  offline: boolean
  endpointLocal?: boolean
  searchLocal?: boolean
  localServices: { host: string; port: number }[]
  /** The SOCKS5 proxy the agent's public web traffic goes through. */
  socks?: { enabled: boolean; host: string; port: number; username: string; hasPassword: boolean }
  /** The offline library (Kiwix) behind the /kiwix and /wiki skills. */
  kiwix: { url: string; publicUrl: string }
  registries: string[]
  providerID: string
  endpoint: {
    name: string
    baseURL: string
    headers: Record<string, string>
    models: EndpointModel[]
    defaultModel: string
    smallModel: string
    hasKey: boolean
  }
  /** Every endpoint: the first is "clank", the rest "clank-<id>". */
  endpoints: Endpoint[]
  /** "<providerID>/<modelID>", or "" for none. The Code default, and opencode's own model. */
  defaultModel: string
  /** New Chat sessions' model; "" = the same as defaultModel. */
  chatModel?: string
  smallModel: string
  remotes: Remote[]
  stt: { provider: "off" | "builtin" | "external"; baseURL: string; model: string; hasKey: boolean }
  newBranchPerSession: boolean
  worktreePerSession: boolean
  allowlist: { host: string; ports: number[] }[]
  allowedHosts: string[]
  sandbox: string[]
  resources: { memory: string; cpus: string; pids: string; editable?: boolean }
  workspace: string
  /** False while the optional speech container is missing: built-in voice can't run yet. */
  speechInstalled?: boolean
  tts?: { provider: "off" | "builtin" | "external"; voice: string; speed: number; baseURL: string; model: string; externalVoice: string; hasKey: boolean }
  personalization?: { name: string; avatar?: string; useMemories: boolean; agentMemories: boolean }
  subagents?: { enabled: boolean; max: number; model: string; explore?: string; reviewer?: string }
  search?: { provider: "builtin" | "searxng"; searxngURL: string; chosen?: boolean }
  /** The Windows or Mac app (clank signs you in itself). */
  desktop?: boolean
  /** Which one (names the computer in Settings → Folders). */
  hostOS?: "windows" | "mac" | "linux"
  /** Settings → Folders is available (the desktop app's host helper is configured). */
  folders?: boolean
  /** `pauseAfter`: the steps one message may take before the agent stops to ask; 0 = never. */
  compaction?: { pauseAfter: number }
  /** A weekly input-token allowance to show spending against (0 = none), and the UTC weekday it resets on. */
  usage?: { weeklyCap: number; resetDay: number }
  ui?: { sidePanel: boolean }
  ciWatch?: Record<string, boolean>
}
/** Input tokens spent on remote endpoints, from the gateway's tally of the model calls it relays. */
export type TokenTotals = { input: number; output: number; cached: number; requests: number }
/**
 * Where input went: fixed text (system prompt and tool schemas), the conversation, earlier reasoning
 * sent back, tool results. system, tools, skills and mcp add up to `fixed`; older records lack them.
 */
export type InputBreakdown = { fixed: number; system?: number; tools?: number; skills?: number; mcp?: number; conversation: number; reasoning: number; toolResults: number }
export type TokenRequest = { at: number; providerID: string; model?: string; local: boolean; input: number; output: number; cached: number; breakdown?: InputBreakdown }
export type TokenSummary = {
  calls?: { providerID: string; session?: string; firstByte?: number; firstToken?: number; timed?: number; model?: string; input: number; output: number; cached?: number; requests: number; elapsed: number; cost?: number }[]
  today: TokenTotals
  week: TokenTotals & { since: string; breakdown?: InputBreakdown }
  weeklyCap: number
  /** This week's input over the allowance, when there is one. */
  share?: number
  last?: TokenRequest
  /** The last request to a remote endpoint (self-hosted ones can come between). */
  lastRemote?: TokenRequest
  /** The agent's last own step, on any endpoint: not a title or a summary. */
  lastAgent?: TokenRequest
  days: { day: string; input: number; output: number; requests: number }[]
}
export type InstalledSkill = { plugin: string; pluginTitle: string; name: string; description: string }
export type Plugin = {
  id: string
  title: string
  description: string
  repo: string
  license: string
  /** Its agents read and search only (gateway/skills.mjs READ_ONLY_PERMISSIONS). */
  readOnly?: boolean
  size: number
  /** `needs`: connectors (Tools entries) it requires that aren't set up yet. */
  skills: { name: string; description: string; requires?: string[]; needs?: { id: string; title: string }[] }[]
  agents: { name: string; description: string }[]
  commands: { name: string; description: string }[]
  pluginName: string
  leftOut: { name: string; why: string }[]
  state: "builtin" | "absent" | "downloading" | "installed" | "outdated"
  progress?: { done: number; total: number }
  error?: string
}
export type Plugins = { plugins: Plugin[]; skills: InstalledSkill[] }
export type CiSupport = { supported: boolean; version?: string; reason?: string; on: boolean }
export type CiWatch = { remoteId: string; repo: string; branch: string; sessionID: string; state?: string; sha?: string; pr?: number; prURL?: string; expires: number }
export type WorkspaceRepo = { dir: string; name: string; branch: string; modified: number }
export type Branches = {
  current: string
  local: { name: string; upstream?: string; ahead: number; behind: number; date: number }[]
  remote: { name: string; date: number }[]
  dirty: number
}
export type RemoteRepo = { fullName: string; cloneUrl: string; private: boolean; description: string; updated: number }
export type FileEntry = {
  path: string
  name: string
  folder: string
  size: number
  modified: number
  mime: string
  kind: "pdf" | "image" | "video" | "audio" | "html" | "text" | "binary"
  title?: string
  note?: string
  source?: string
  shared?: number
  changed?: number
  sessionID?: string
}

/** URL of a workspace file, served by the gateway with safe headers. */
/** The Images page (gateway/images.mjs). */
export type ImageShape = "auto" | "square" | "landscape" | "portrait"
export type Picture = { name: string; path: string; size: number; at: number; prompt?: string; shape?: ImageShape; model?: string; cost?: number; from?: string[] }
export type ImageJob = { id: string; status: "running" | "failed"; prompt: string; shape: ImageShape; n: number; started: number; error?: string }
export type ImagesState = { ready: boolean; model: string; host: string; hosting?: "self" | "remote"; pictures: Picture[]; more: number; jobs: ImageJob[]; month: { cost: number; pictures: number } }

/** Scheduled prompts (gateway/automations.mjs). */
export type Spent = { usd: number; input: number; output: number; calls: number }
export type AutomationForm = { name: string; prompt: string; trigger: Trigger; agent: string; model: string; limit?: { usd?: number; tokens?: number } }
export type Automation = {
  id: string
  name: string
  prompt: string
  /** A script or an event watch from before clank approved tasks: it can only be deleted. */
  odd: boolean
  trigger: Trigger
  tz: string
  dir: string
  agent: string
  model?: string
  unit?: "free" | "usd" | "tokens"
  fromSession?: string
  hash: string
  state: "waiting" | "stopped" | "active" | "paused" | "done"
  stopped?: "limit" | "no-limit" | "no-price"
  nextDueAt?: number
  runCount: number
  lastRunAt?: number
  lastOutcome?: string
  lastOutput?: string
  running: boolean
  limit?: { usd?: number; tokens?: number }
  spent: Spent
}
export type AutomationRun = { session: string; at?: number; updated?: number; running: boolean; waiting: boolean; spent?: Spent }

/** The side panel's editor (gateway/editor.mjs). */
export type TreeEntry = { name: string; type: "file" | "directory"; link?: boolean }
export type OpenedFile = {
  kind: "text" | "binary" | "large" | "image" | "pdf" | "video" | "audio"
  size?: number
  text?: string
  /** Names what is on disk. Without it the file can't be saved: it is masked, or too big. */
  version?: string
  /** Stands in for `version` when asking whether the file changed. */
  mark?: string
  secret?: boolean
  readonly?: boolean
  same?: boolean
}
export type RelatedFiles = { files: { path: string; text: string }[]; paths: Record<string, string[]> }
/** `trust`: a repo's opencode settings changed, and wait for your OK. */
export type Edited = { version?: string; trust: boolean }
export const fileUrl = (path: string, download = false) =>
  `/clank/api/files/raw?path=${encodeURIComponent(path)}${download ? "&download=1" : ""}`
/** Where a file is looked at: a web page with its scripts running, shut off from clank and the network (gateway/files.mjs). */
export const openUrl = (path: string) => (/\.html?$/i.test(path) ? `/clank/api/files/view?path=${encodeURIComponent(path)}` : fileUrl(path))

export type SpeechModel = {
  id: string
  kind: "stt" | "tts"
  title: string
  by: string
  license: string
  languages: string
  size: number
  state: "absent" | "downloading" | "ready" | "outdated"
  progress?: { done: number; total: number; file: string }
  error?: string
  gpu?: boolean
  note?: string
}
export type SpeechModels = {
  // Local voice is an optional desktop component.
  models: SpeechModel[]
  service: {
    optional?: boolean
    pending?: boolean
    ok: boolean
    loaded?: string[]
    active?: string[]
    broken?: { id: string; error: string }[]
    /** Model id â†’ what it heard in the fixed self-check clip. */
    selftest?: Record<string, string>
    provider?: "cpu" | "cuda"
    gpu?: string
    error?: string
  }
}

/** One thing in Storage: a cache, an installed library, a pack, a downloaded speech model. */
export type StorageObject = {
  id: string
  kind: "cache" | "library" | "pack" | "model" | "repo" | "files" | "home"
  name: string
  detail: string
  path: string
  size: number
  /** A repo with work that isn't committed or pushed. */
  warn?: boolean
}
export type StorageList = { objects: StorageObject[]; total: number }
/** The agent's container: processes and threads in use, and what chats left running (gateway/procs.mjs). */
export type Processes = {
  /** Whether the server says: an older one doesn't. */
  known: boolean
  used?: number
  max?: number
  nearly?: boolean
  leftovers: { session: string; processes: number; threads: number; names: string[] }[]
}
/** Settings → Chats: how many there are, and what deleting them did (gateway/sessions.mjs). */
export type ChatKind = "chat" | "code" | "all"
export type ChatCount = { chat: number; code: number }
export type ChatRemoval = {
  deleted: string[]
  failed: { id: string; error: string }[]
  /** Worktrees left where they are, because of what is in them. */
  kept: { name: string; reason: string }[]
  left: ChatCount
}
export type StorageRemoval = StorageList & {
  removed: { id: string; size: number }[]
  queued: { id: string; size: number }[]
  failed: { id: string; error: string }[]
}

export type Pack = {
  id: string
  version: string
  title: string
  description: string
  size: string
  requires: string[]
  egress: string[]
  registries: string[]
  hostActions: { id: string; optional?: boolean; why: string }[]
  bin: string[]
  installed: { version: string; installedAt: string } | null
  keptHosts: string[]
}
export type PackJob = { id: string; action: "install" | "uninstall"; status: "running" | "done" | "failed"; log: string[]; started: number; finished?: number; error?: string }
export type Packs = { packs: Pack[]; job?: PackJob; window: string[] }
export type DoctorRow = {
  id: string
  title: string
  status: "ok" | "warn" | "error"
  detail: string
  fix?: { label: string; page?: string; egress?: EgressMode; pack?: string; command?: string }
  denials?: { time: number; method: string; host: string; url: string }[]
}

/** The Preview tab (gateway/preview.mjs): what can be started in a project, and what is running. */
export type PreviewConfig = { name: string; command: string; source: string; port?: number; install?: string; needs: string[] }
export type PreviewServer = { id: string; dir: string; name: string; command: string; status: "starting" | "ready" | "exited"; exit: number | null; started: number; port?: number; ports: number[]; url?: string; here?: boolean }
export type Preview = {
  dir: string
  configs: PreviewConfig[]
  warning?: string
  servers: PreviewServer[]
  browser: { installed: boolean; size: string }
  agentTool: boolean
  job?: { id: string; action: string; status: "running" | "done" | "failed"; error?: string; log: string[] }
}
export type McpEntry = {
  id: string
  title: string
  source: "catalog" | "custom"
  catalog?: string
  type: "local" | "remote"
  command?: string[]
  url?: string
  environment: Record<string, string>
  secrets: string[]
  agents: string[]
  protocol?: string
  enabled: boolean
  hasSecret?: Record<string, boolean>
  status?: string
  error?: string
  /** Where it runs: the agent's container, the mcp container (it has secrets), or reached through the gateway. */
  runsIn?: "agent" | "mcp" | "gateway"
  auth?: "oauth"
  oauth?: McpOAuthStatus
}
export type McpOAuthStatus = { connected: boolean; since?: string; expiresAt?: string; issuer?: string; pastedClient?: boolean; error?: string }
export type McpCatalogItem = { id: string; title: string; description: string; type: "local" | "remote"; url?: string; auth?: "oauth"; command?: string[]; packs: string[]; egress: string[]; needsInternet?: boolean; agents: string[]; secrets: (string | { name: string })[]; added: boolean }
export type Mcp = { catalog: McpCatalogItem[]; servers: McpEntry[] }
/** What an import would add (gateway/import.mjs). Secret values are never sent back. */
export type ImportPreview = {
  format: "claude" | "codex"
  servers: { id: string; title: string; type: "local" | "remote"; command?: string[]; url?: string; environment: Record<string, string>; secrets: { name: string; hasValue: boolean }[]; enabled: boolean; notes: string[] }[]
  rules: { from: string; rules: { action: string; resource: string; effect: "allow" | "ask" | "deny" }[]; note?: string }[]
  skipped: { kind: "server" | "rule" | "setting"; name: string; reason: string }[]
}
export type TrustCheck = {
  dir: string
  files: string[]
  findings: { kind: string; file: string; name?: string; detail: string }[]
  risky: boolean
  hash?: string
  trusted: boolean
  changed: boolean
  needed: boolean
}

export type AgentRequest = { id: string; type: "pack" | "egress"; pack?: string; host?: string; reason: string; sessionID?: string; time: number }
export type Detected = {
  dir: string
  packs: { id: string; title: string; because: string; installed: boolean }[]
  versions: { tool: string; version: string; file: string }[]
  prepare: string[]
}

export type Memory = { id: string; text: string; source: "you" | "clank"; repo?: string; sessionID?: string; created: number; updated: number }
export type Memories = { memories: Memory[]; left: string[]; limits: { text: number; count: number; injected: number }; personalization: NonNullable<Settings["personalization"]> }

export type SearchHit = { id: string; parentID?: string; title: string; directory?: string; updated: number; role: "user" | "assistant"; snippet: string }

export type Usage = {
  sessions: { id: string; parentID?: string; title: string; directory?: string; cost: number; updated: number }[]
  days: { day: string; cost: number }[]
  total: number
}

async function call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`/clank/api${path}`, {
    method,
    signal,
    headers: body === undefined ? WRITE_HEADERS : { ...WRITE_HEADERS, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  let json: any
  try {
    json = text ? JSON.parse(text) : {}
  } catch {
    json = { error: text }
  }
  if (!res.ok) throw Object.assign(new Error(json?.error ?? `${res.status} ${res.statusText}`), { status: res.status, code: json?.code })
  return json as T
}

export type Resources = { mem: string; cpus: string; pids: string; max: { memGB?: number; cpus?: number } }
export type Folder = { name: string; path: string; mode: "ro" | "rw"; mount: string }

export const gateway = {
  settings: () => call<Settings>("GET", "/settings"),
  folders: () => call<{ available: boolean; folders: Folder[] }>("GET", "/folders"),
  addFolder: (mode: "ro" | "rw") => call<{ added?: Folder; restarting: boolean }>("POST", "/folders", { mode }),
  setFolderMode: (name: string, mode: "ro" | "rw") => call<{ restarting: boolean }>("PUT", `/folders/${encodeURIComponent(name)}`, { mode }),
  removeFolder: (name: string) => call<{ restarting: boolean }>("DELETE", `/folders/${encodeURIComponent(name)}`),
  resources: () => call<Resources>("GET", "/resources"),
  setResources: (r: { mem: string; cpus: string; pids: string }) => call<Resources & { restarting: boolean }>("PUT", "/resources", r),
  /** The Windows and Mac apps: ends this window's session (it needs opening from the app again). */
  signOut: () => fetch("/clank/auth/logout", { method: "POST", headers: WRITE_HEADERS, credentials: "same-origin" }),
  setInternet: (on: boolean) => call<Settings>("PUT", "/internet", { on }),
  setEgress: (mode: EgressMode) => call<Settings>("PUT", "/egress", { mode }),
  setOffline: (on: boolean) => call<Settings>("PUT", "/offline", { on }),
  setSocks: (s: SocksInput) => call<Settings>("PUT", "/socks", s),
  testSocks: (s: SocksInput) => call<{ ok: true; site: string; ms: number }>("POST", "/socks/test", s),
  setLocalServices: (services: { host: string; port: number }[]) => call<Settings>("PUT", "/local-services", { services }),
  setKiwix: (k: { url?: string; publicUrl?: string }) => call<Settings>("PUT", "/kiwix", k),
  /** Auto mode is recorded by the gateway (the agent can edit a session's metadata, not this). */
  setSessionMode: (sessionID: string, mode: string) => call<{ sessionID: string; auto: boolean }>("PUT", `/sessions/${sessionID}/mode`, { mode }),
  packs: (refresh = true) => call<Packs>("GET", `/packs${refresh ? "" : "?refresh=0"}`),
  installPack: (id: string, keepHosts = false) => call<Packs>("POST", `/packs/${id}/install`, { keepHosts }),
  installPacks: (ids: string[]) => call<Packs>("POST", `/packs/${ids[0]}/install`, { also: ids.slice(1) }),
  detect: (dir: string) => call<Detected>("GET", `/detect?dir=${encodeURIComponent(dir)}`),
  prepare: (dir: string) => call<Packs>("POST", "/prepare", { dir }),
  mise: (dir: string) => call<Packs>("POST", "/mise", { dir }),
  requests: () => call<{ requests: AgentRequest[] }>("GET", "/requests"),
  decideRequest: (id: string, decision: "allow" | "deny") => call<{ requests: AgentRequest[] }>("POST", `/requests/${id}`, { decision }),
  removeAllowedHost: (host: string) => call<Settings>("DELETE", `/hosts/${host}`),
  removePack: (id: string) => call<Packs>("DELETE", `/packs/${id}`),
  keepPackHosts: (id: string, keep: boolean) => call<Packs>("PUT", `/packs/${id}/hosts`, { keep }),
  mcp: () => call<Mcp>("GET", "/mcp"),
  addMcp: (e: Record<string, unknown>) => call<Mcp>("POST", "/mcp", e),
  updateMcp: (id: string, e: Record<string, unknown>) => call<Mcp>("PUT", `/mcp/${id}`, e),
  previewImport: (text: string) => call<ImportPreview>("POST", "/import/preview", { text }),
  saveImport: (e: { text: string; servers: string[]; rules: boolean }) => call<{ added: string[]; rules: number; mcp: Mcp }>("POST", "/import", e),
  removeMcp: (id: string) => call<Mcp>("DELETE", `/mcp/${id}`),
  /** Starts signing in to a remote MCP server: the provider's page to open in a popup. */
  mcpSignIn: (id: string, client: { clientId?: string; clientSecret?: string } = {}) => call<{ url: string }>("POST", `/mcp/${id}/oauth`, client),
  mcpSignOut: (id: string) => call<Mcp>("DELETE", `/mcp/${id}/oauth`),
  trustCheck: (dir: string) => call<TrustCheck>("GET", `/trust?dir=${encodeURIComponent(dir)}`),
  trust: (dir: string, hash: string) => call<TrustCheck>("POST", "/trust", { dir, hash }),
  memories: () => call<Memories>("GET", "/memories"),
  memoriesMarkdown: () => call<{ markdown: string }>("GET", "/memories?format=markdown"),
  addMemory: (text: string, repo?: string) => call<Memories>("POST", "/memories", { text, repo }),
  updateMemory: (id: string, m: { text?: string; repo?: string }) => call<Memories>("PUT", `/memories/${id}`, m),
  removeMemory: (id: string) => call<Memories>("DELETE", `/memories/${id}`),
  clearMemories: () => call<Memories>("DELETE", "/memories"),
  setPersonalization: (p: Partial<NonNullable<Settings["personalization"]>>) => call<Memories & { settings: Settings }>("PUT", "/personalization", p),
  display: () => call<{ running: boolean }>("GET", "/display"),
  /** With a limit: it is asked every second or so, and one that hangs would hold up the rest. */
  preview: (dir: string) => call<Preview>("GET", `/preview?dir=${encodeURIComponent(dir)}`, undefined, AbortSignal.timeout(20_000)),
  previewLogs: (id: string) => call<{ server: PreviewServer; log: string }>("GET", `/preview/logs?id=${encodeURIComponent(id)}`),
  previewSetup: (needs: string[]) => call<{ installing: string[] }>("POST", "/preview/setup", { needs }),
  previewInstall: (dir: string, name: string) => call<{ installing: boolean }>("POST", "/preview/install", { dir, name }),
  previewStart: (b: { dir: string; name?: string; command?: string; port?: number }) => call<{ server: PreviewServer }>("POST", "/preview/start", b),
  previewStop: (id: string) => call<{ stopped: string }>("POST", "/preview/stop", { id }),
  browserOpen: (url: string) => call<{ target?: string }>("POST", "/browser/open", { url }),
  browserClose: (target: string) => call<{ closed: string }>("POST", "/browser/close", { target }),
  /** Clicks, keys and the rest on the page a stream shows (gateway/browser.mjs). */
  browserInput: (view: string, events: PreviewAction[]) => call<{ text?: string; image?: string }>("POST", "/browser/input", { view, events }),
  setSubagents: (s: Partial<NonNullable<Settings["subagents"]>>) => call<Settings>("PUT", "/subagents", s),
  setSearch: (s: Partial<NonNullable<Settings["search"]>>) => call<Settings>("PUT", "/search", s),
  setCompaction: (s: Partial<NonNullable<Settings["compaction"]>>) => call<Settings>("PUT", "/compaction", s),
  testSearch: (url: string) => call<{ ok: boolean; results: number }>("POST", "/search/test", { url }),
  setUi: (u: Partial<NonNullable<Settings["ui"]>>) => call<Settings>("PUT", "/ui", u),
  instructions: (id: string) => call<{ paths: string[] }>("GET", "/instructions/" + encodeURIComponent(id)),
  doctor: () => call<{ rows: DoctorRow[] }>("GET", "/doctor"),
  setPreferences: (p: { newBranchPerSession?: boolean; worktreePerSession?: boolean }) => call<Settings>("PUT", "/preferences", p),
  /** A new Code session's own git worktree, on a new branch oc/<name> (gateway/server-api.mjs). */
  worktree: (dir: string, name: string) => call<{ dir: string; branch: string; repo: string }>("POST", "/git/worktree", { dir, name }),
  /** Removes a session's worktree unless that would lose work; then says why it stayed. */
  removeWorktree: (dir: string) => call<{ removed: boolean; reason?: string }>("DELETE", `/git/worktree?dir=${encodeURIComponent(dir)}`),
  saveEndpoint: (e: Partial<Settings["endpoint"]> & { apiKey?: string }) => call<Settings>("PUT", "/endpoint", e),
  /** Incognito: a folder in the server's RAM for a new session, its id once created, and its end. */
  incognitoStart: () => call<{ directory: string }>("POST", "/incognito"),
  incognitoRegister: (sessionID: string) => call<{ ok: true }>("POST", `/incognito/${encodeURIComponent(sessionID)}`),
  incognitoEnd: (sessionID: string) => call<{ ended: boolean }>("POST", `/incognito/${encodeURIComponent(sessionID)}/end`),
  /** On pagehide: a request that outlives the page (keepalive), so a closed tab still ends it. */
  incognitoEndOnExit: (sessionID: string) =>
    void fetch(`/clank/api/incognito/${encodeURIComponent(sessionID)}/end`, { method: "POST", keepalive: true, headers: WRITE_HEADERS }).catch(() => {}),
  /** The endpoint refused an image: this model is text-only from now on. */
  markNoVision: (providerID: string, modelID: string) => call<{ changed: boolean; settings: Settings }>("POST", "/endpoints/no-vision", { providerID, modelID }),
  saveEndpoints: (e: { endpoints: Partial<Endpoint>[]; defaultModel?: string; chatModel?: string; smallModel?: string }) => call<Settings>("PUT", "/endpoints", e),
  endpointModels: (e: { endpointId?: string; baseURL?: string; apiKey?: string; headers?: Record<string, string> }) =>
    call<{ models: string[]; info?: Record<string, ModelFacts> }>("POST", "/endpoint/models", e),
  refreshModelInfo: () => call<Settings>("POST", "/endpoints/refresh-info"),
  /** Ask a saved remote endpoint what it takes in place of earlier steps' reasoning. */
  replay: (endpointId: string) => call<{ results: ReplayResult[]; settings: Settings }>("POST", "/endpoint/replay", { endpointId }),
  testEndpoint: (e: { endpointId?: string; model: string; baseURL?: string; apiKey?: string; headers?: Record<string, string> }) =>
    call<{ ok: boolean; toolCall?: { name: string }; reply?: string; reportsCost: boolean; ms: number; replay?: ReplayResult }>(
      "POST",
      "/endpoint/test",
      e,
    ),
  saveStt: (s: { provider: Settings["stt"]["provider"]; baseURL?: string; model?: string; apiKey?: string }) => call<Settings>("PUT", "/stt", s),
  saveTts: (t: Partial<NonNullable<Settings["tts"]>> & { apiKey?: string }) => call<Settings>("PUT", "/tts", t),
  ttsVoices: () => call<{ default: string; voices: { id: string; name: string }[] }>("GET", "/tts/voices"),
  documents: () => call<{installed:boolean; pending:boolean}>("GET", "/components/documents"),
  installDocuments: () => call<{pending:boolean}>("POST", "/components/documents", {}),
  installVoice: () => call<{pending:boolean}>("POST", "/components/voice", {}),
  speechModels: () => call<SpeechModels>("GET", "/speech/models"),
  downloadSpeechModel: (id: string) => call<{ models: SpeechModel[] }>("POST", `/speech/models/${id}/download`),
  removeSpeechModel: (id: string) => call<{ models: SpeechModel[] }>("DELETE", `/speech/models/${id}`),
  processes: () => call<Processes>("GET", "/processes"),
  clearLeftovers: () => call<{ cleared: number }>("POST", "/processes/clear", {}),
  chatCount: () => call<ChatCount>("GET", "/chats"),
  deleteChats: (kind: ChatKind) => call<ChatRemoval>("POST", "/chats/delete", { kind }),
  storage: () => call<StorageList>("GET", "/storage"),
  deleteStorage: (o: { ids?: string[]; all?: boolean }) => call<StorageRemoval>("POST", "/storage/delete", o),
  /** The text, and the model that heard it (undefined when the audio was too short). */
  async transcribe(audio: Blob): Promise<{ text: string; model?: string }> {
    const res = await fetch("/clank/api/stt/transcribe", { method: "POST", body: audio, headers: { ...WRITE_HEADERS, "content-type": audio.type } })
    const json = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(json.error ?? `${res.status}`)
    return { text: (json.text as string) ?? "", model: json.model ?? undefined }
  },
  saveRemote: (r: Partial<Remote> & { token?: string }) =>
    r.id
      ? call<{ remote: Remote; settings: Settings }>("PUT", `/remotes/${r.id}`, r)
      : call<{ remote: Remote; settings: Settings }>("POST", "/remotes", r),
  removeRemote: (id: string) => call<Settings>("DELETE", `/remotes/${id}`),
  plugins: () => call<Plugins>("GET", "/plugins"),
  installPlugin: (id: string) => call<Plugins>("POST", `/plugins/${id}`),
  removePlugin: (id: string) => call<Plugins>("DELETE", `/plugins/${id}`),
  ciSupport: (id: string) => call<CiSupport>("GET", `/remotes/${id}/ci`),
  setCiWatch: (id: string, on: boolean) => call<Settings>("PUT", `/remotes/${id}/ci`, { on }),
  ciWatches: (sessionID: string) => call<{ watches: CiWatch[] }>("GET", `/ciwatch?sessionID=${encodeURIComponent(sessionID)}`),
  testRemote: (id: string) => call<{ login: string; name?: string }>("POST", `/remotes/${id}/test`),
  remoteRepos: (id: string, q = "") => call<RemoteRepo[]>("GET", `/remotes/${id}/repos?q=${encodeURIComponent(q)}`),
  workspace: () => call<{ root: string; repos: WorkspaceRepo[] }>("GET", "/workspace"),
  clone: (url: string) => call<{ dir: string; output: string }>("POST", "/workspace/clone", { url }),
  init: (name: string) => call<{ dir: string; output: string }>("POST", "/workspace/init", { name }),
  discardReviewed: (sessionID: string, file: string, patch: string) =>
    call<{ ok: boolean }>("POST", "/git/discard-reviewed", { sessionID, file, patch }),
  branches: (dir: string) => call<Branches>("GET", `/git/branches?dir=${encodeURIComponent(dir)}`),
  checkout: (b: { dir: string; branch: string; create?: boolean; from?: string; stash?: boolean }) =>
    call<{ output: string; branches: Branches }>("POST", "/git/checkout", b),
  fetchRemote: (dir: string) => call<{ output: string; branches: Branches }>("POST", "/git/fetch", { dir }),
  push: (dir: string, sessionID?: string) => call<{ output: string; branches: Branches; watch?: { watching: boolean; reason?: string; repo?: string; branch?: string } }>("POST", "/git/push", { dir, sessionID }),
  opencodeConfig: () => call<{ text: string }>("GET", "/config/opencode"),
  saveOpencodeConfig: (text: string) => call<{ text: string }>("PUT", "/config/opencode", { text }),
  searchSessions: (q: string, signal?: AbortSignal) => call<{ results: SearchHit[] }>("GET", `/search?q=${encodeURIComponent(q)}`, undefined, signal),
  usage: () => call<Usage>("GET", "/usage"),
  tokens: () => call<TokenSummary>("GET", "/tokens"),
  setTokens: (u: Partial<NonNullable<Settings["usage"]>>) => call<{ settings: Settings; tokens: TokenSummary }>("PUT", "/tokens", u),
  images: {
    list: () => call<ImagesState>("GET", "/images"),
    make: (body: { prompt: string; shape: ImageShape; n: number; references: { name?: string; data?: string }[] }) => call<{ id: string }>("POST", "/images", body),
    cancel: (id: string) => call<unknown>("DELETE", `/images/jobs/${id}`),
    remove: (name: string) => call<unknown>("DELETE", `/images/${encodeURIComponent(name)}`),
    setEndpoint: (body: { baseURL: string; model: string; hosting?: string; apiKey?: string }) => call<Settings>("PUT", "/image-endpoint", body),
    models: (body: { baseURL: string; apiKey?: string }) => call<{ models: string[] }>("POST", "/image-endpoint/models", body),
  },
  automations: {
    list: () => call<{ automations: Automation[]; units: Record<string, string> }>("GET", "/automations"),
    create: (body: AutomationForm & { dir?: string; copy?: boolean }) => call<Automation>("POST", "/automations", body),
    /** Saving is approving what it says. `hash`: the one you were looking at. */
    update: (id: string, body: AutomationForm & { hash: string }) => call<Automation>("PUT", `/automations/${id}`, body),
    act: (id: string, what: "pause" | "resume" | "run" | "reset") => call<Automation>("POST", `/automations/${id}/${what}`),
    runs: (id: string) => call<{ runs: AutomationRun[] }>("GET", `/automations/${id}/runs`),
    remove: (id: string) => call<{ removed: boolean; kept?: string }>("DELETE", `/automations/${id}`),
  },
  edit: {
    tree: (dir: string, path = "") => call<{ entries: TreeEntry[]; more: number }>("GET", `/edit/tree?dir=${encodeURIComponent(dir)}&path=${encodeURIComponent(path)}`),
    open: (dir: string, path: string, opts: { show?: boolean; known?: string } = {}) =>
      call<OpenedFile>("GET", `/edit/file?dir=${encodeURIComponent(dir)}&path=${encodeURIComponent(path)}${opts.show ? "&show=1" : ""}${opts.known ? `&known=${opts.known}` : ""}`),
    related: (dir: string, path: string, text: string) => call<RelatedFiles>("POST", "/edit/related", { dir, path, text }),
    save: (dir: string, path: string, version: string, text: string) => call<Edited>("POST", "/edit/save", { dir, path, version, text }),
    create: (dir: string, path: string, text = "") => call<Edited>("POST", "/edit/create", { dir, path, text }),
    mkdir: (dir: string, path: string) => call<Edited>("POST", "/edit/mkdir", { dir, path }),
    move: (dir: string, from: string, to: string) => call<Edited>("POST", "/edit/move", { dir, from, to }),
    remove: (dir: string, path: string) => call<Edited>("POST", "/edit/remove", { dir, path }),
  },
  files: (kind: "shared" | "changed") => call<{ files: FileEntry[] }>("GET", `/files?kind=${kind}`).then((r) => r.files),
}
