// App state: the live opencode data (upstream's Solid data layer fed by the SSE stream), clank's
// settings, the route, and the choices for the next session (repo, branch, model, effort, mode).
import { createClientConnection, createData } from "@opencode/client/solid"
import { isRun } from "./automations"
import type { ModelInfo, OpenCodeEvent, SessionInfo } from "@opencode/client"
import { batch, createEffect, createMemo, createRoot, createSignal, on, untrack } from "solid-js"
import { createStore } from "solid-js/store"
import { gateway, opencode, type Settings, type WorkspaceRepo } from "./api"

/** One model of one saved endpoint, as every model picker in the app shows it. */
export type EndpointModelRef = { ref: string; id: string; providerID: string; name: string; endpointName: string; hosting: "self" | "remote"; blocked: boolean }
import { redact } from "./redact"
import { defaultRefFor, splitRef } from "./surface-model"

export type Mode = "build" | "plan" | "auto"
export type Surface = "chat" | "code"
export const WORKSPACE = "/workspace"
/** Chat sessions run here, away from the repos (the entrypoint creates it). */
export const CHATS = "/workspace/.chats"

/** An incognito session: deleted when you leave it, never listed, searched or remembered. */
export const isIncognitoSession = (s: { metadata?: Record<string, unknown> | null } | undefined) => s?.metadata?.clankIncognito === true

/** Chat or Code: the session's metadata says, and older sessions go by their folder. */
export function surfaceOf(s: { metadata?: Record<string, unknown> | null; location?: { directory?: string } } | undefined): Surface {
  const tagged = s?.metadata?.clankSurface
  if (tagged === "chat" || tagged === "code") return tagged
  const dir = s?.location?.directory ?? ""
  return dir === CHATS || dir.startsWith(CHATS + "/") ? "chat" : "code"
}

// ---------------------------------------------------------------------------------------------
// Events -> listeners

type Handler = (event: OpenCodeEvent) => void
const listeners = new Set<Handler>()
const typed = new Map<string, Set<Handler>>()

function publish(event: OpenCodeEvent) {
  listeners.forEach((h) => h(event))
  typed.get(event.type)?.forEach((h) => h(event))
}

const events = {
  on(type: string, handler: Handler) {
    const set = typed.get(type) ?? new Set()
    set.add(handler)
    typed.set(type, set)
    return () => void set.delete(handler)
  },
  listen(handler: (event: { name: OpenCodeEvent["type"]; details: OpenCodeEvent }) => void) {
    const h: Handler = (event) => handler({ name: event.type, details: event })
    listeners.add(h)
    return () => void listeners.delete(h)
  },
}

// ---------------------------------------------------------------------------------------------
// Local preferences

const PREFS_KEY = "clank.prefs.v1"
type Prefs = { dir?: string; variant?: string; mode: Mode; surface: Surface; collapsed: boolean; chatSearch: boolean; panelTab?: string; panelOpen?: boolean; panelWidth?: number; allFiles?: boolean }
function loadPrefs(): Prefs {
  const base: Prefs = { mode: "build", surface: "code", collapsed: false, chatSearch: true }
  try {
    // `model` was the last model picked, for every new session; each surface now starts on its default.
    const { model: _, ...saved } = JSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}")
    return { ...base, ...saved }
  } catch {
    return base
  }
}

// ---------------------------------------------------------------------------------------------

export type Toast = { id: number; text: string; error?: boolean }

function createApp() {
  const connection = createClientConnection(opencode, {
    onEvent: publish,
    flushInterval: 16,
    pageLifecycle: true,
  })

  const data = createData({
    api: () => opencode,
    directory: WORKSPACE,
    event: events as never,
    connection,
    omitToolFileData: true,
    onError: (error) => toast(errorText(error), true),
  })

  // ---- route: "/" (new session), "/s/<id>"
  type Route = { name: "session"; id: string } | { name: "files" } | { name: "cowork" } | { name: "automations" } | { name: "images" } | { name: "new" }
  const parse = (): Route => {
    const m = /^\/s\/([^/]+)/.exec(location.pathname)
    if (m) return { name: "session", id: decodeURIComponent(m[1]) }
    if (location.pathname === "/files") return { name: "files" }
    if (location.pathname === "/cowork") return { name: "cowork" }
    if (location.pathname === "/automations") return { name: "automations" }
    if (location.pathname === "/images") return { name: "images" }
    return { name: "new" }
  }
  const [route, setRoute] = createSignal<Route>(parse())
  window.addEventListener("popstate", () => setRoute(parse()))
  const navigate = (path: string) => {
    if (location.pathname !== path) history.pushState(null, "", path)
    setRoute(parse())
  }

  // ---- toasts
  const [toasts, setToasts] = createSignal<Toast[]>([])
  let toastId = 0
  function toast(text: string, error = false) {
    const id = ++toastId
    setToasts((t) => [...t.slice(-3), { id, text, error }])
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), error ? 7000 : 3500)
  }

  // ---- settings and workspace
  const [settings, setSettings] = createSignal<Settings>()
  const [repos, setRepos] = createSignal<WorkspaceRepo[]>([])
  const refreshSettings = () =>
    gateway
      .settings()
      .then(setSettings)
      .catch((e) => toast(`Settings: ${errorText(e)}`, true))
  const refreshRepos = () =>
    gateway
      .workspace()
      .then((w) => setRepos(w.repos))
      .catch(() => {})

  // ---- preferences
  // Incognito, the ghost at the top right. Not a saved preference: a reload starts normal.
  const [incognito, setIncognitoSignal] = createSignal(false)
  const [prefs, setPrefsStore] = createStore<Prefs>(loadPrefs())
  const setPrefs = (patch: Partial<Prefs>) => {
    setPrefsStore(patch)
    // Nothing is written while incognito: the choices last until the page closes.
    if (untrack(incognito)) return
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify({ ...prefs }))
    } catch {}
  }

  // ---- sessions (root sessions, newest first), loaded in pages and kept live by events
  const [sessionsLoaded, setSessionsLoaded] = createSignal(false)
  async function loadSessions() {
    let cursor: string | undefined
    for (let i = 0; i < 5; i++) {
      const page = await opencode.session.list({ limit: "100", order: "desc", parentID: "null", cursor } as never)
      batch(() => page.data.forEach((s: SessionInfo) => data.session.remember(s)))
      cursor = page.cursor.next ?? undefined
      if (!cursor || page.data.length < 100) break
    }
    setSessionsLoaded(true)
  }
  // Incognito sessions are never listed (the one open is reached by its route only).
  const roots = createMemo(() => data.session.list().filter((s) => !s.parentID && s.time.archived === undefined && !isIncognitoSession(s as never)))

  // ---- incognito (the ghost at the top right; its signal is declared with the preferences)
  /** The incognito session open now, ended (deleted) as soon as you leave it. */
  let openIncognito: string | undefined
  function endIncognito(id: string | undefined) {
    if (!id) return
    if (openIncognito === id) openIncognito = undefined
    data.session.forget(id)
    void gateway.incognitoEnd(id).catch(() => {})
  }
  createEffect(() => {
    const r = route()
    const id = r.name === "session" ? r.id : undefined
    const info = id ? data.session.get(id) : undefined
    if (openIncognito && openIncognito !== id) endIncognito(openIncognito)
    if (id && info && isIncognitoSession(info as never)) {
      openIncognito = id
      // Opening one turns the ghost on, so the next new session is incognito too.
      if (!untrack(incognito)) setIncognitoSignal(true)
    }
  })
  window.addEventListener("pagehide", () => {
    if (openIncognito) gateway.incognitoEndOnExit(openIncognito)
  })
  /** Turning it off while in an incognito session ends that session and starts a normal one. */
  function setIncognito(on: boolean) {
    setIncognitoSignal(on)
    if (!on && openIncognito) {
      endIncognito(openIncognito)
      navigate("/")
    }
  }
  /** Root sessions of the surface the sidebar shows. An automation's runs are on its page, except one that waits for you. */
  const surfaceRoots = createMemo(() => roots().filter((s) => surfaceOf(s as never) === prefs.surface && (!isRun(s.id) || busy().get(s.id) === "waiting")))

  // Opening a session shows its surface.
  createEffect(() => {
    const r = route()
    if (r.name !== "session") return
    const info = data.session.get(r.id)
    if (!info) return
    const surface = surfaceOf(info as never)
    if (surface !== untrack(() => prefs.surface)) setPrefs({ surface })
  })

  // Waiting permissions for every repo we know, so the sidebar dot and "Waiting" cards are right on load.
  async function loadPermissions() {
    const dirs = new Set([WORKSPACE, ...repos().map((r) => r.dir), ...roots().map((s) => s.location.directory)])
    await Promise.all(
      [...dirs].map((directory) =>
        opencode.permission.request
          .list({ location: { directory } } as never)
          .then((res: { data: { sessionID: string }[] }) => {
            new Set(res.data.map((p) => p.sessionID)).forEach((id) => void data.session.permission.sync(id))
          })
          .catch(() => {}),
      ),
    )
  }

  // ---- models: one list for the whole app, from Settings → Model endpoints
  /** Every model of every saved endpoint, with its endpoint: what every model picker offers. */
  const endpointModels = createMemo<EndpointModelRef[]>(() =>
    (settings()?.endpoints ?? []).flatMap((e) =>
      e.models
        .filter((m) => m.id)
        .map((m) => ({
          ref: `${e.providerID}/${m.id}`,
          id: m.id,
          providerID: e.providerID,
          name: m.name || m.id,
          endpointName: e.name || "Endpoint",
          hosting: e.hosting ?? "self",
          // With the kill switch on, only self-hosted endpoints can be reached.
          blocked: Boolean(settings()?.offline) && (e.hosting ?? "self") === "remote",
        })),
    ),
  )
  // Provider and model IDs may contain slashes. Keep them separate and
  // preserve the first match when settings contain duplicates.
  const modelsByProvider = createMemo(() => {
    const index = new Map<string, Map<string, EndpointModelRef>>()
    for (const model of endpointModels()) {
      let models = index.get(model.providerID)
      if (!models) index.set(model.providerID, models = new Map())
      if (!models.has(model.id)) models.set(model.id, model)
    }
    return index
  })
  const endpointModel = (providerID?: string, id?: string) =>
    providerID === undefined || id === undefined ? undefined : modelsByProvider().get(providerID)?.get(id)

  // ---- models for the chip: opencode's list at the selected repo, only those of a saved endpoint
  const here = () => ({ directory: prefs.dir ?? WORKSPACE })
  const models = createMemo<ModelInfo[]>(() => {
    const all = data.location.model.list(here()) ?? []
    const saved = new Set(endpointModels().map((m) => m.ref))
    return all.filter((m) => saved.has(`${m.providerID}/${m.id}`))
  })

  /** After Settings change the endpoints: every location's model list is read again, not just this one's. */
  function refreshModels() {
    const dirs = new Set([WORKSPACE, CHATS, here().directory, ...repos().map((r) => r.dir), ...roots().map((s) => s.location.directory)])
    const once = () =>
      dirs.forEach((directory) => {
        data.location.model.invalidate({ directory })
        if (directory === here().directory) void data.location.model.sync({ directory }).catch(() => {})
      })
    once()
    // opencode reloads its config a moment after the gateway writes it.
    setTimeout(once, 1500)
    setTimeout(once, 5000)
  }
  // Whoever saves endpoints (Settings, the setup card), every list in the app follows.
  createEffect(
    on(
      () => JSON.stringify((settings()?.endpoints ?? []).map((e) => [e.providerID, e.baseURL, e.models.map((m) => m.id)])),
      () => refreshModels(),
      { defer: true },
    ),
  )
  /**
   * A model picked in the chip before the next session exists. It lasts for that one session and
   * isn't saved: every new session otherwise starts on Settings' default for its surface.
   */
  const [nextModel, setNextModel] = createSignal<string>()
  createEffect(on(() => prefs.surface, () => setNextModel(undefined), { defer: true }))
  /** Settings' default for the surface the next session is on, split at a provider clank knows. */
  const defaultModel = () => splitRef(defaultRefFor(settings(), prefs.surface), settings())
  const selectedModel = createMemo(() => {
    const list = models()
    const wanted = nextModel() ?? defaultRefFor(settings(), prefs.surface)
    return list.find((m) => `${m.providerID}/${m.id}` === wanted) ?? list[0]
  })

  // The model and command lists are per location (repo); load them for whichever repo is picked.
  createEffect(
    on(
      () => prefs.dir,
      () => {
        void data.location.model.sync(here()).catch(() => {})
        void data.location.command.sync(here()).catch(() => {})
      },
      { defer: true },
    ),
  )

  /** The model for a new session: the picked one, else the endpoint's default even before the list loads. */
  const newSessionModel = () => {
    const m = selectedModel()
    // The chip's pick is for this session only.
    setNextModel(undefined)
    if (m) return { id: m.id, providerID: m.providerID }
    return defaultModel()
  }

  /** Sessions that are running or waiting on a permission answer. */
  const busy = createMemo(() => {
    const waiting = new Set(data.session.permission.sessions())
    const running = new Set(data.session.active())
    const rootOf = (id: string) => data.session.root(id)
    const out = new Map<string, "waiting" | "running">()
    running.forEach((id) => out.set(rootOf(id), "running"))
    waiting.forEach((id) => out.set(rootOf(id), "waiting"))
    return out
  })

  async function start() {
    // Session pages do not depend on repository discovery or settings.
    await Promise.all([
      refreshSettings(),
      refreshRepos(),
      loadSessions().catch((e) => toast(`Could not load sessions: ${errorText(e)}`, true)),
    ])
    void loadPermissions()
    void data.location.model.sync(here()).catch(() => {})
    void data.location.command.sync(here()).catch(() => {})
  }

  return {
    connection,
    data,
    events,
    route,
    navigate,
    toasts,
    toast,
    settings,
    setSettings,
    refreshSettings,
    repos,
    refreshRepos,
    prefs,
    setPrefs,
    roots,
    surfaceRoots,
    sessionsLoaded,
    loadSessions,
    models,
    endpointModels,
    endpointModel,
    refreshModels,
    incognito,
    setIncognito,
    selectedModel,
    setNextModel,
    newSessionModel,
    location: here,
    busy,
    start,
  }
}

/** A session's title, or its first prompt until opencode has titled it. */
export function sessionTitle(id: string) {
  const info = app.data.session.get(id)
  if (info?.title) return info.title
  const first = (app.data.session.message.list(id) ?? []).find((m) => m.type === "user") as { text?: string } | undefined
  const text = redact(first?.text).split("\n")[0].trim()
  return text ? (text.length > 60 ? text.slice(0, 57) + "…" : text) : "Untitled"
}

export function errorText(error: unknown): string {
  if (!error) return "Unknown error"
  if (typeof error === "string") return error
  const e = error as { message?: string; data?: { message?: string }; body?: { message?: string }; cause?: unknown }
  return e.data?.message ?? e.body?.message ?? e.message ?? String(error)
}

export const app = createRoot(createApp)
export type App = typeof app
