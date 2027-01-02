import { createEffect, createMemo, createResource, createSignal, For, Match, onCleanup, onMount, Show, Switch as SwitchCase, untrack } from "solid-js"
import { createStore, produce } from "solid-js/store"
import { app, errorText } from "../lib/state"
import { gateway, opencode, type CiSupport, type ContextSettings, type Endpoint, type InputBreakdown, type Processes, type Remote, type Replay } from "../lib/api"
import { breakdownParts } from "../lib/breakdown"
import { formatCost, formatTokens, relativeTime, repoName } from "../lib/format"
import { leftoverText, usedText } from "../lib/process-limit"
import { pollVisible } from "../lib/poll"
import { LIMIT, limitHint, limitProblem, pauseProblem, tooSmall } from "../lib/context"
import { Icon } from "./icons"
import { confirm, Modal, Switch } from "./ui"
import { VoicePage } from "./voice"
import { ImagesPage } from "./images"
import { DoctorPage, PacksPage } from "./packs"
import { ChatsSection } from "./chats"
import { StorageSection } from "./storage"
import { ToolsPage } from "./mcp"
import { PersonalizationPage } from "./personalization"
import { AgentsPage, SearchPage } from "./agents"
import { PluginsPage } from "./plugins"
import { FoldersPage } from "./folders"
import type { EgressMode } from "../lib/api"
import { guessHosting, hostingMark, presets } from "../lib/hosting"
import { onDockerHost } from "../lib/voice"

type Page = "folders" | "endpoint" | "git" | "personalization" | "agents" | "plugins" | "search" | "internet" | "permissions" | "usage" | "voice" | "images" | "tools" | "packs" | "doctor"
const [page, setPage] = createSignal<Page>()
export const openSettings = (p: Page) => {
  setPage(p)
  if (!app.settings()) void app.refreshSettings()
}

const PAGES: { id: Page; label: string; icon: string }[] = [
  // The Windows and Mac apps only (hidden elsewhere): which folders on the computer the agent may use.
  { id: "folders", label: "Folders", icon: "folder" },
  { id: "endpoint", label: "Model endpoints", icon: "bolt" },
  { id: "git", label: "Git", icon: "branch" },
  { id: "personalization", label: "Personalization", icon: "user" },
  { id: "agents", label: "Agents", icon: "bot" },
  { id: "plugins", label: "Plugins", icon: "puzzle" },
  { id: "search", label: "Search", icon: "search" },
  { id: "internet", label: "Internet & sandbox", icon: "globe" },
  { id: "permissions", label: "Permissions", icon: "shield" },
  { id: "usage", label: "Usage", icon: "chart" },
  { id: "voice", label: "Voice", icon: "mic" },
  { id: "images", label: "Images", icon: "image" },
  { id: "tools", label: "Tools", icon: "plug" },
  { id: "packs", label: "Packs", icon: "package" },
  { id: "doctor", label: "Doctor", icon: "pulse" },
]

/** Set by a page with a Save button while it holds changes; leaving it then asks first. */
const [unsaved, setUnsaved] = createSignal(false)
async function leave(to: Page | undefined) {
  if (to === page()) return
  if (unsaved() && !await confirm({ title: "Leave without saving?", body: "Your changes to this page will be lost.", ok: "Leave", cancel: "Keep editing", danger: true })) return
  setUnsaved(false)
  setPage(to)
}

export function SettingsHost() {
  let body: HTMLDivElement | undefined
  let nav: HTMLElement | undefined
  const pages = () => PAGES.filter(x => x.id !== "folders" || app.settings()?.folders)
  createEffect(() => {
    if (!page()) {
      nav = body = undefined
      return
    }
    queueMicrotask(() => {
      if (body) body.scrollTop = 0
      nav?.querySelector("[aria-current]")?.scrollIntoView({ block: "nearest" })
    })
  })
  return (
    <Show when={app.settings() && page()}>
      {(p) => (
        <Modal label="Settings" onClose={() => void leave(undefined)}>
          <select class="settings-picker input" aria-label="Settings section" onChange={e => {
            const next = e.currentTarget.value as Page
            // Keep the displayed section in sync while a discard prompt is open.
            e.currentTarget.value = p()
            void leave(next)
          }}>
            <For each={pages()}>{x => <option value={x.id} selected={p() === x.id}>{x.label}</option>}</For>
          </select>
          <nav ref={nav} class="modal-nav" aria-label="Settings sections">
            <h2>Settings</h2>
            <For each={pages()}>
              {(x) => (
                <button aria-current={p() === x.id ? "page" : undefined} class={`sb-item ${p() === x.id ? "primary" : ""}`} style={{ "font-size": "14px" }} onClick={() => void leave(x.id)}>
                  <Icon name={x.icon} size={16} /> {x.label}
                </button>
              )}
            </For>
          </nav>
          <div ref={body} class="modal-body">
            <div style={{ display: "flex", "justify-content": "flex-end", "margin-top": "-8px", "margin-right": "-12px" }}>
              <button class="icon-btn" title="Close" onClick={() => void leave(undefined)}><Icon name="x" /></button>
            </div>
            <SwitchCase>
              <Match when={p() === "folders"}><FoldersPage /></Match>
              <Match when={p() === "endpoint"}><EndpointPage /></Match>
              <Match when={p() === "git"}><GitPage /></Match>
              <Match when={p() === "agents"}><AgentsPage /></Match>
              <Match when={p() === "plugins"}><PluginsPage /></Match>
              <Match when={p() === "search"}><SearchPage /></Match>
              <Match when={p() === "internet"}><InternetPage /></Match>
              <Match when={p() === "permissions"}><PermissionsPage /></Match>
              <Match when={p() === "usage"}><UsagePage /></Match>
              <Match when={p() === "voice"}><VoicePage /></Match>
              <Match when={p() === "images"}><ImagesPage /></Match>
              <Match when={p() === "personalization"}><PersonalizationPage /></Match>
              <Match when={p() === "tools"}><ToolsPage /></Match>
              <Match when={p() === "packs"}><PacksPage /></Match>
              <Match when={p() === "doctor"}><DoctorPage open={(x) => setPage(x as Page)} /></Match>
            </SwitchCase>
          </div>
        </Modal>
      )}
    </Show>
  )
}

function Notice(props: { msg?: { ok: boolean; text: string } }) {
  return <Show when={props.msg}>{(m) => <div class={`notice ${m().ok ? "ok" : "err"}`}>{m().text}</div>}</Show>
}

// ---------------------------------------------------------------------------------------------

/** What an endpoint takes in place of earlier steps' reasoning, in words. */
const replayLabel = (r: Replay) =>
  r.mode === "empty"
    ? "left out (the endpoint takes it)"
    : r.mode === "placeholder"
      ? "sent back as one short line"
      : `sent back in full (${r.reason})`

/** A new endpoint's context settings (gateway/context.mjs defaultContext). */
const contextFor = (hosting: "self" | "remote"): ContextSettings => ({ mode: hosting === "self" ? "trim" : "summarize", limit: 64000, summarizer: "", summarizerURL: "" })

function EndpointPage() {
  const initial = app.settings()!
  const modes = ["build", "plan", "auto"] as const
  const emptyRates = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
  const toForm = (endpoints: Endpoint[]) =>
    endpoints.map((e) => ({
      id: e.id,
      providerID: e.providerID,
      name: e.name,
      baseURL: e.baseURL,
      hosting: (e.hosting ?? guessHosting(e.baseURL)) as "self" | "remote",
      // Chosen by hand: a new URL no longer changes it.
      hostingSet: true,
      context: { ...(e.context ?? contextFor((e.hosting ?? guessHosting(e.baseURL)) as "self" | "remote")) },
      replay: e.replay,
      headers: Object.entries(e.headers).map(([k, v]) => ({ k, v })),
      models: e.models.map((m) => ({ ...m, modes: m.modes ?? [...modes], rates: m.rates ?? emptyRates() })),
      apiKey: "",
      clearKey: false,
      hasKey: e.hasKey,
    }))
  const [form, setForm] = createStore({
    endpoints: toForm(initial.endpoints),
    defaultModel: initial.defaultModel ?? "",
    chatModel: initial.chatModel ?? "",
    smallModel: initial.smallModel ?? "",
    pauseAfter: initial.compaction?.pauseAfter ?? 100,
  })
  const [msg, setMsg] = createSignal<{ ok: boolean; text: string; saved?: boolean; field?: string }>()
  const [busy, setBusy] = createSignal<string>()
  const headers = (i: number) => Object.fromEntries(form.endpoints[i].headers.filter((h) => h.k.trim()).map((h) => [h.k.trim(), h.v]))
  const probe = (i: number) => ({
    endpointId: form.endpoints[i].id,
    baseURL: form.endpoints[i].baseURL,
    ...(form.endpoints[i].apiKey ? { apiKey: form.endpoints[i].apiKey } : {}),
    headers: headers(i),
  })
  const allModels = () =>
    form.endpoints.flatMap((e) =>
      e.models
        .filter((m) => m.id)
        .map((m) => ({ ref: `${e.providerID}/${m.id}`, label: `${e.name || "Endpoint"} · ${m.name || m.id}`, hosting: e.hosting, context: m.context })),
    )

  const target = (ref: string) => form.endpoints.find((d) => ref.startsWith(d.providerID + "/"))
  const address = (url?: string) => (url ?? "").trim().replace(/\/+$/, "")
  /** Whether this summarizer is someone else's service that the user hasn't said yes to at its present address. */
  const needsYes = (i: number, ref = form.endpoints[i].context.summarizer) => {
    const d = target(ref)
    return Boolean(d) && d!.providerID !== form.endpoints[i].providerID && d!.hosting === "remote" && form.endpoints[i].context.summarizerURL !== address(d!.baseURL)
  }
  /** Picks the model that writes this endpoint's summaries. It reads whole conversations, so another service needs a yes. */
  async function pickSummarizer(i: number, ref: string, select?: HTMLSelectElement) {
    const e = form.endpoints[i]
    const d = target(ref)
    const outside = Boolean(ref) && d?.providerID !== e.providerID && d?.hosting === "remote"
    if (outside && !await confirm({
      title: `Send conversations to ${d?.name || "this service"} to summarize?`,
      body: `Whole conversations with ${e.name || "this endpoint"}${e.hosting === "self" ? ", which now stay on your own hardware" : ""}, including code and command output, will go to ${d?.baseURL ?? "it"} when they get long. Its operator can see them. Passwords and keys clank recognises are masked and pictures left out, but masking can miss a secret.`,
      ok: "Use it",
    })) {
      if (select) select.value = e.context.summarizer
      return
    }
    setForm("endpoints", i, "context", { summarizer: ref, summarizerURL: outside ? address(d?.baseURL) : "" })
  }
  function addEndpoint() {
    const used = new Set(form.endpoints.map((e) => e.id))
    let n = form.endpoints.length + 2
    let id = `endpoint-${n}`
    while (used.has(id)) id = `endpoint-${++n}`
    setForm("endpoints", (es) => [
      ...es,
      { id, providerID: `clank-${id}`, name: "", baseURL: "", hosting: "self" as const, hostingSet: false, context: contextFor("self"), replay: undefined as Record<string, Replay> | undefined, headers: [], models: [], apiKey: "", clearKey: false, hasKey: false },
    ])
  }

  async function fetchModels(i: number) {
    setBusy(`${i}:models`)
    setMsg(undefined)
    try {
      const { models, info = {} } = await gateway.endpointModels(probe(i))
      setForm(
        produce((f) => {
          const e = f.endpoints[i]
          for (const id of models)
            if (!e.models.some((m) => m.id === id))
              e.models.push({ id, name: "", context: 0, output: 0, modes: [...modes], rates: emptyRates() })
          // Vision and prices come from the endpoint's metadata, never from a model call.
          for (const m of e.models) {
            const x = info[m.id]
            if (!x) continue
            // A refused image (learned) beats what the endpoint or the model's name suggests.
            if (x.vision !== undefined && m.visionSource !== "learned") (m.vision = x.vision), (m.visionSource = x.visionSource)
            if (x.tools !== undefined) m.tools = x.tools
            if (x.parallel !== undefined) m.parallel = x.parallel
            if (x.structured !== undefined) m.structured = x.structured
            if (x.rates && x.ratesSource === "endpoint") (m.rates = { ...x.rates }), (m.ratesSource = "endpoint")
            if (!m.context && x.context) m.context = x.context
            if (!m.output && x.output) m.output = x.output
          }
          if (!f.defaultModel && models[0]) f.defaultModel = `${e.providerID}/${models[0]}`
        }),
      )
      const priced = Object.values(info).some((x) => x.ratesSource === "endpoint")
      if (!models.length) return setMsg({ok:false, text:"Connected, but no models were advertised. Load a model or enter its ID manually."})
      setMsg({ ok: true, text: `${models.length} model(s) from ${form.endpoints[i].baseURL}/models.${priced ? " Prices from the endpoint." : ""}` })
    } catch (e) {
      const message = errorText(e)
      const hint = /401|403|auth|key/i.test(message) ? "Check the API key and model permissions."
        : /404|not found/i.test(message) ? "Check the OpenAI-compatible base URL. Usually it ends in /v1."
        : form.endpoints[i].hosting === "self" ? "For a server on the machine that runs clank, use host.docker.internal or its LAN address. Check the listening address and port." : "Check the provider URL and network connection."
      setMsg({ ok: false, text: message + " " + hint })
    } finally {
      setBusy(undefined)
    }
  }
  async function test(i: number) {
    const e = form.endpoints[i]
    const prefix = `${e.providerID}/`
    const model = form.defaultModel.startsWith(prefix) ? form.defaultModel.slice(prefix.length) : e.models.find((m) => m.id)?.id
    if (!model) return setMsg({ ok: false, text: "Add or pick a model to test" })
    setBusy(`${i}:test`)
    setMsg(undefined)
    try {
      const r = await gateway.testEndpoint({ ...probe(i), model })
      const index = e.models.findIndex(m => m.id === model)
      if (index >= 0) setForm("endpoints", i, "models", index, "tools", r.ok)
      const replay = r.replay && "mode" in r.replay ? r.replay : undefined
      if (replay) setForm("endpoints", i, "replay", (old) => ({ ...(old ?? {}), [model]: replay }))
      const replayText = !r.replay ? "" : replay ? `\nEarlier reasoning: ${replayLabel(replay)}.` : `\nCouldn't check how it takes earlier reasoning (${(r.replay as { error: string }).error}).`
      setMsg(
        r.ok
          ? { ok: true, text: `Tool calling works (${r.toolCall?.name}, ${r.ms} ms).${r.reportsCost ? " The endpoint reports the cost of each request; clank shows that." : " The endpoint doesn't report cost per request: clank uses the prices its /models list publishes, if any (none for local servers)."}${replayText}` }
          : { ok: false, text: `The model answered without calling the test tool. opencode needs tool calling.${r.reply ? `\nIt said: ${r.reply.slice(0, 200)}` : ""}` },
      )
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) })
    } finally {
      setBusy(undefined)
    }
  }
  async function checkReplay(i: number) {
    const e = form.endpoints[i]
    if (!e) return
    setBusy(`${i}:replay`)
    try {
      const r = await gateway.replay(e.id)
      app.setSettings(r.settings)
      const clean = !dirty()
      setForm("endpoints", i, "replay", r.settings.endpoints.find((x) => x.id === e.id)?.replay)
      if (clean) setSavedState(state())
      const lines = r.results.map((x) => ("error" in x ? `${x.model}: couldn't check (${x.error})` : `${x.model}: earlier reasoning ${replayLabel(x)}`))
      setMsg({ ok: r.results.every((x) => !("error" in x)), text: `${e.name || "Endpoint"}\n${lines.join("\n")}` })
    } catch (err) {
      setMsg({ ok: false, text: `${e.name || "Endpoint"}: couldn't check how it takes earlier reasoning: ${errorText(err)}` })
    } finally {
      setBusy(undefined)
    }
  }
  // What a save would send, to tell whether anything changed since the last one.
  const state = () => JSON.stringify(form)
  const [savedState, setSavedState] = createSignal(state())
  const dirty = createMemo(() => state() !== savedState())
  createEffect(() => setUnsaved(dirty()))
  onCleanup(() => setUnsaved(false))
  createEffect(() => dirty() && untrack(msg)?.saved && setMsg(undefined))
  /** The fields that can't be saved as they are, by id. */
  const problems = createMemo(() => [
    ...form.endpoints.flatMap((e, i) => (limitProblem(e.context.limit) ? [{ field: `ctx-limit-${e.id}`, text: `${e.name || `Endpoint ${i + 1}`}, context limit: ${limitProblem(e.context.limit)}` }] : [])),
    ...(pauseProblem(form.pauseAfter) ? [{ field: "pause-after", text: `Pause: ${pauseProblem(form.pauseAfter)}` }] : []),
  ])
  // The message about a field goes once that field is right.
  createEffect(() => {
    const fields = problems().map((p) => p.field)
    const field = untrack(msg)?.field
    if (field && !fields.includes(field)) setMsg(undefined)
  })
  async function save() {
    const [first] = problems()
    if (first) {
      setMsg({ ok: false, text: first.text, field: first.field })
      const field = document.getElementById(first.field)
      field?.scrollIntoView({ block: "center" })
      return field?.focus({ preventScroll: true })
    }
    setBusy("save")
    setMsg(undefined)
    try {
      const next = await gateway.saveEndpoints({
        endpoints: form.endpoints.map((e, i) => ({
          id: e.id,
          name: e.name,
          baseURL: e.baseURL,
          hosting: e.hosting,
          context: { mode: e.context.mode, limit: e.context.limit, summarizer: e.context.summarizer, summarizerURL: e.context.summarizerURL },
          headers: headers(i),
          // Only prices the endpoint published are kept; clank never asks for rates.
          models: e.models.map((m) => ({ ...m, rates: m.ratesSource === "endpoint" ? m.rates : undefined })),
          ...(e.apiKey ? { apiKey: e.apiKey } : e.clearKey ? { clearKey: true } : {}),
        })),
        defaultModel: form.defaultModel,
        chatModel: form.chatModel,
        smallModel: form.smallModel,
      })
      const settings = form.pauseAfter === (next.compaction?.pauseAfter ?? 100) ? next : await gateway.setCompaction({ pauseAfter: form.pauseAfter })
      app.setSettings(settings)
      setForm({ endpoints: toForm(next.endpoints), defaultModel: next.defaultModel ?? "", chatModel: next.chatModel ?? "", smallModel: next.smallModel ?? "" })
      setSavedState(state())
      setMsg({ ok: true, saved: true, text: next.endpoints.length ? "Saved. It applies from the next step, in open chats too." : "Saved. No endpoints are left: add one to chat or code." })
      app.refreshModels()
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) })
    } finally {
      setBusy(undefined)
    }
  }
  const num = (v: string) => (v === "" ? 0 : Number(v))
  const modelOf = (ref: string) => target(ref)?.models.find((m) => `${target(ref)!.providerID}/${m.id}` === ref)
  return (
    <>
      <h3>Model endpoints</h3>
      <p class="lede">One or more OpenAI-compatible endpoints, self-hosted (Ollama, llama.cpp) or remote. Each has its own models, key and headers, so you can keep a local model and a hosted one side by side. <span class="hosting-key self">Self-hosted</span> endpoints are green and stay reachable with the network kill switch on; <span class="hosting-key remote">remote</span> ones are yellow.</p>
      <Show when={!form.endpoints.length}>
        <div class="card muted" style={{ "margin-bottom": "14px" }}>No endpoints. Add one to chat or code; until then there are no models anywhere in clank.</div>
      </Show>
      <For each={form.endpoints}>
        {(e, i) => (
          <div class={`card endpoint-card ${e.hosting}`} style={{ "margin-bottom": "14px" }}>
            <div class="row" style={{ "justify-content": "space-between", "flex-wrap": "wrap", gap: "10px" }}>
              <b style={{ "font-size": "14px" }}>
                <span class={`hosting-dot ${e.hosting}`} aria-hidden="true" /> {e.name || `Endpoint ${i() + 1}`}
              </b>
              <div class="row" style={{ gap: "8px", "flex-wrap": "nowrap" }}>
                <div class="seg" role="radiogroup" aria-label="Where this endpoint runs" style={{ margin: 0 }}>
                  <For each={[{ id: "self", label: "Self-hosted" }, { id: "remote", label: "Remote" }] as const}>
                    {(h) => (
                      <button role="radio" aria-checked={e.hosting === h.id} class={e.hosting === h.id ? `on ${h.id}` : ""} title={h.id === "self" ? "Runs on your own hardware (Ollama, llama.cpp): green, and reachable with the kill switch on" : "Someone else's service: yellow, and closed by the kill switch"} onClick={() => h.id !== e.hosting && setForm("endpoints", i(), { hosting: h.id, hostingSet: true, context: { ...e.context, mode: contextFor(h.id).mode } })}>
                        {h.label}
                      </button>
                    )}
                  </For>
                </div>
                <button class="icon-btn" title="Remove this endpoint" onClick={() => setForm("endpoints", (es) => es.filter((_, j) => j !== i()))}>
                  <Icon name="trash" size={15} />
                </button>
              </div>
            </div>
            <div class="grid2">
              <div class="field">
                <Show when={!e.baseURL && !e.hasKey && e.models.length === 0}>
                  <label>Connection preset</label>
                  <select onChange={(ev) => {
                    const preset = presets.find(([name]) => name === ev.currentTarget.value)
                    if (preset) setForm("endpoints", i(), { name: preset[0], baseURL: preset[1], hosting: guessHosting(preset[1]), context: contextFor(guessHosting(preset[1])), models: [] })
                  }}>
                    <option value="">Custom OpenAI-compatible</option>
                    <For each={presets}>{([name]) => <option>{name}</option>}</For>
                  </select>
                  <span class="hint">For a model server on another machine, use an address clank can reach.</span>
                </Show>
                <label>Name</label>
                <input value={e.name} placeholder="Ollama" onInput={(ev) => setForm("endpoints", i(), "name", ev.currentTarget.value)} />
              </div>
              <div class="field">
                <label>Base URL</label>
                <input
                  value={e.baseURL}
                  placeholder="http://192.168.1.10:11434/v1"
                  onInput={(ev) => {
                    const baseURL = ev.currentTarget.value
                    setForm("endpoints", i(), e.hostingSet ? { baseURL } : { baseURL, hosting: guessHosting(baseURL), context: contextFor(guessHosting(baseURL)) })
                  }}
                />
              </div>
            </div>
            <div class="field">
              <label>API key {e.hasKey ? "(saved; leave empty to keep)" : "(optional for local servers)"}</label>
              <div class="row">
                <input type="password" autocomplete="off" style={{ flex: 1, width: "auto" }} value={e.apiKey} onInput={(ev) => setForm("endpoints", i(), "apiKey", ev.currentTarget.value)} />
                <Show when={e.hasKey}>
                  <label class="row" style={{ gap: "6px", "font-size": "13px" }}>
                    <input type="checkbox" checked={e.clearKey} onChange={(ev) => setForm("endpoints", i(), "clearKey", ev.currentTarget.checked)} /> Remove key
                  </label>
                </Show>
              </div>
              <span class="hint">Stored by the gateway. Leave blank to keep a saved key.</span>
            </div>
            <div class="field">
              <label>Extra headers</label>
              <For each={e.headers}>
                {(h, j) => (
                  <div class="row" style={{ "margin-bottom": "4px" }}>
                    <input class="input" style={{ flex: 1, width: "auto" }} placeholder="Header" value={h.k} onInput={(ev) => setForm("endpoints", i(), "headers", j(), "k", ev.currentTarget.value)} />
                    <input class="input" style={{ flex: 2, width: "auto" }} placeholder="Value" value={h.v} onInput={(ev) => setForm("endpoints", i(), "headers", j(), "v", ev.currentTarget.value)} />
                    <button class="icon-btn" onClick={() => setForm("endpoints", i(), "headers", (hs) => hs.filter((_, k) => k !== j()))}><Icon name="x" /></button>
                  </div>
                )}
              </For>
              <button class="btn small" style={{ "align-self": "flex-start" }} onClick={() => setForm("endpoints", i(), "headers", (hs) => [...hs, { k: "", v: "" }])}>Add header</button>
            </div>
            <div class="field">
              <b>Long conversations</b>
              <span class="hint">Every step sends the whole conversation again. This is how long it may get, and what happens then.</span>
              <div class="grid2">
                <div class="field">
                  <label for={`ctx-limit-${e.id}`}>Context limit (tokens)</label>
                  <input id={`ctx-limit-${e.id}`} class="input" type="number" min={LIMIT.min} max={LIMIT.max} step="1000" aria-invalid={Boolean(limitProblem(e.context.limit))} aria-describedby={`ctx-limit-hint-${e.id}`} value={e.context.limit} onInput={(ev) => setForm("endpoints", i(), "context", "limit", num(ev.currentTarget.value))} />
                  <span id={`ctx-limit-hint-${e.id}`} class={limitProblem(e.context.limit) ? "hint err" : "hint"}>{limitProblem(e.context.limit) ?? limitHint(e.context.limit, e.models)}</span>
                </div>
                <div class="field">
                  <label for={`ctx-mode-${e.id}`}>At the limit</label>
                  <select id={`ctx-mode-${e.id}`} value={e.context.mode} onChange={(ev) => setForm("endpoints", i(), "context", "mode", ev.currentTarget.value as ContextSettings["mode"])}>
                    <option value="summarize">Summarize the conversation</option>
                    <option value="trim">Trim old tool output</option>
                  </select>
                  <span class="hint">{e.context.mode === "summarize" ? "The chat goes on from a summary, your own messages and the latest work." : "Old tool output is cut in place, with no model call. The agent forgets more than with a summary."}</span>
                </div>
              </div>
              <Show when={e.context.mode === "summarize"}>
                <div class="field">
                  <label for={`ctx-model-${e.id}`}>Summarize with</label>
                  <select id={`ctx-model-${e.id}`} value={e.context.summarizer} onChange={(ev) => void pickSummarizer(i(), ev.currentTarget.value, ev.currentTarget)}>
                    <option value="" selected={!e.context.summarizer}>The chat's own model</option>
                    <Show when={e.context.summarizer && !allModels().some((m) => m.ref === e.context.summarizer)}><option selected disabled value={e.context.summarizer}>Not available any more</option></Show>
                    <For each={allModels()}>{(m) => <option value={m.ref} selected={m.ref === e.context.summarizer}>{hostingMark(m.hosting)} {m.label}{m.context ? ` (holds ${formatTokens(m.context)})` : ""}</option>}</For>
                  </select>
                </div>
                <Show when={!limitProblem(e.context.limit) && tooSmall(e.context.limit, e.models, modelOf(e.context.summarizer))}>
                  {(small) => (
                    <div class="notice warn">
                      {modelOf(e.context.summarizer)!.name || modelOf(e.context.summarizer)!.id} holds {formatTokens(small().holds)} tokens, less than a conversation at this limit, so the oldest parts would be cut before it reads them.{" "}
                      <Show when={small().fits} fallback="Pick a model that holds more.">
                        {(fits) => <>Pick a model that holds more, or <button class="linkish" onClick={() => setForm("endpoints", i(), "context", "limit", fits())}>lower the limit to {fits().toLocaleString("en-US")}</button></>}
                      </Show>
                    </div>
                  )}
                </Show>
                <Show when={needsYes(i())}>
                  <div class="notice warn">{target(e.context.summarizer)?.name || "The summarizer"} is at a new address, so the chat's own model summarizes for now. <button class="linkish" onClick={() => void pickSummarizer(i(), e.context.summarizer)}>Use it at {target(e.context.summarizer)?.baseURL}</button></div>
                </Show>
              </Show>
            </div>
            <div class="row" style={{ "justify-content": "space-between", margin: "6px 0" }}>
              <b style={{ "font-size": "14px" }}>Models</b>
              <div class="row">
                <button class="btn small" disabled={Boolean(busy()) || !e.baseURL} onClick={() => void fetchModels(i())}>{busy() === `${i()}:models` ? "Fetching…" : "Fetch from /models"}</button>
                <button class="btn small" onClick={() => setForm("endpoints", i(), "models", (ms) => [...ms, { id: "", name: "", context: 0, output: 0, modes: [...modes], rates: emptyRates() }])}>Add manually</button>
              </div>
            </div>
            <div style={{ "overflow-x": "auto" }}>
              <table class="tbl models">
                <thead>
                  <tr>
                    <th>Model ID</th><th>Display name</th><th class="num">Context</th><th class="num">Output</th><th>Modes</th>
                    <th>Tools</th>
                    <th title="Whether the model takes images, from the endpoint's metadata">Vision</th>
                    <th title="Published by the endpoint's /models list, USD per million tokens">Price (in / out)</th><th />
                  </tr>
                </thead>
                <tbody>
                  <For each={e.models}>
                    {(m, j) => (
                      <tr>
                        <td><input class="input" style={{ "min-width": "140px" }} value={m.id} onInput={(ev) => setForm("endpoints", i(), "models", j(), "id", ev.currentTarget.value)} /></td>
                        <td><input class="input" style={{ "min-width": "110px" }} value={m.name} onInput={(ev) => setForm("endpoints", i(), "models", j(), "name", ev.currentTarget.value)} /></td>
                        <td><input class="input" type="number" style={{ width: "88px" }} value={m.context || ""} onInput={(ev) => setForm("endpoints", i(), "models", j(), "context", num(ev.currentTarget.value))} /></td>
                        <td><input class="input" type="number" style={{ width: "76px" }} value={m.output || ""} onInput={(ev) => setForm("endpoints", i(), "models", j(), "output", num(ev.currentTarget.value))} /></td>
                        <td>
                          <div class="row" style={{ gap: "6px", "flex-wrap": "nowrap" }}>
                            <For each={modes}>
                              {(mode) => (
                                <label class="row" style={{ gap: "3px", "font-size": "12px", "white-space": "nowrap" }} title={`Allow ${mode} mode for this model`}>
                                  <input
                                    type="checkbox"
                                    checked={(m.modes ?? modes).includes(mode)}
                                    onChange={(ev) => {
                                      const on = ev.currentTarget.checked
                                      setForm(produce((f) => {
                                        const model = f.endpoints[i()].models[j()]
                                        model.modes = on
                                          ? [...new Set([...(model.modes ?? []), mode])]
                                          : (model.modes ?? []).filter((x) => x !== mode)
                                      }))
                                    }}
                                  />
                                  {mode[0].toUpperCase()}
                                </label>
                              )}
                            </For>
                          </div>
                        </td>
                        <td class="muted" title={"Parallel calls: " + (m.parallel ?? "unknown") + " · Structured output: " + (m.structured ?? "unknown")}>
                          {m.tools === undefined ? "Unknown" : m.tools ? "Yes" : "No · use for chat or summaries"}
                        </td>
                        <td class="muted" style={{ "font-size": "12.5px", "white-space": "nowrap" }} title={m.visionSource === "learned" ? "The endpoint refused an image for this model, so clank sends it none" : m.visionSource === "guess" ? "Guessed from the model's name: the endpoint doesn't say" : m.vision === undefined ? "Fetch from /models to find out" : "From the endpoint"}>
                          {m.vision === undefined ? "—" : m.vision ? "Yes" : "No"}
                          {m.visionSource === "guess" ? "?" : m.visionSource === "learned" ? " (learned)" : ""}
                        </td>
                        <td class="muted" style={{ "font-size": "12.5px", "white-space": "nowrap" }}>
                          {m.ratesSource === "endpoint" ? `$${m.rates.input} / $${m.rates.output} per M` : "Not published"}
                        </td>
                        <td><button class="icon-btn" onClick={() => setForm("endpoints", i(), "models", (ms) => ms.filter((_, k) => k !== j()))}><Icon name="trash" size={15} /></button></td>
                      </tr>
                    )}
                  </For>
                </tbody>
              </table>
            </div>
            <p class="hint muted" style={{ "font-size": "12px" }}>Modes: B build, P plan, A auto. Untick a mode to hide it for this model in chat (small models often can't follow build or auto). Cost is what the endpoint reports for each request (<span class="mono">usage.cost</span>, e.g. OpenRouter, LiteLLM); otherwise the prices its /models list publishes. Fetch again to pick up new prices. Local servers cost nothing.</p>
            <Show when={e.hosting === "remote"}>
              <details class="more">
                <summary>Earlier reasoning</summary>
                <p class="hint" style={{ "white-space": "pre-line" }}>
                  {"A thinking model's earlier reasoning goes back with every step. Some take a short line in its place, which costs less.\n" + (e.replay && Object.keys(e.replay).length
                    ? Object.entries(e.replay)
                        .map(([model, r]) => `${e.models.find((m) => m.id === model)?.name || model}: ${replayLabel(r)}`)
                        .join("\n") + "\nAny other model gets it back in full."
                    : "It goes back in full until checked.")}
                </p>
                <button class="btn small" title="Save a new endpoint first" disabled={Boolean(busy()) || !app.settings()?.endpoints.some((x) => x.id === e.id)} onClick={() => void checkReplay(i())}>
                  {busy() === `${i()}:replay` ? "Checking…" : "Check (may cost tokens)"}
                </button>
              </details>
            </Show>
            <div class="row" style={{ "justify-content": "flex-end" }}>
              <button class="btn" disabled={Boolean(busy()) || !e.baseURL} onClick={() => void test(i())}>{busy() === `${i()}:test` ? "Testing…" : "Test tool calling (may cost tokens)"}</button>
            </div>
          </div>
        )}
      </For>
      <button class="btn" style={{ "margin-bottom": "16px" }} onClick={addEndpoint}><Icon name="plus" size={15} /> Add endpoint</button>
      <div class="grid2">
        <div class="field">
          <label>Default code model</label>
          <select value={form.defaultModel} onChange={(ev) => setForm("defaultModel", ev.currentTarget.value)}>
            <option value="" selected={!form.defaultModel}>—</option>
            <For each={allModels()}>{(m) => <option value={m.ref} selected={m.ref === form.defaultModel}>{hostingMark(m.hosting)} {m.label}</option>}</For>
          </select>
        </div>
        <div class="field">
          <label>Default chat model</label>
          <select value={form.chatModel} onChange={(ev) => setForm("chatModel", ev.currentTarget.value)}>
            <option value="" selected={!form.chatModel}>Same as the code model</option>
            <For each={allModels()}>{(m) => <option value={m.ref} selected={m.ref === form.chatModel}>{hostingMark(m.hosting)} {m.label}</option>}</For>
          </select>
        </div>
      </div>
      <div class="grid2">
        <div class="field">
          <label>Small model (titles)</label>
          <select value={form.smallModel} onChange={(ev) => setForm("smallModel", ev.currentTarget.value)}>
            <option value="" selected={!form.smallModel}>Same as the session's model</option>
            <For each={allModels()}>{(m) => <option value={m.ref} selected={m.ref === form.smallModel}>{hostingMark(m.hosting)} {m.label}</option>}</For>
          </select>
        </div>
        <div class="field">
          <label for="pause-after">Pause after this many steps</label>
          <input id="pause-after" class="input" type="number" min="0" max="1000" step="10" aria-invalid={Boolean(pauseProblem(form.pauseAfter))} aria-describedby="pause-after-hint" value={form.pauseAfter} onInput={(ev) => setForm("pauseAfter", num(ev.currentTarget.value))} />
          <span id="pause-after-hint" class={pauseProblem(form.pauseAfter) ? "hint err" : "hint"}>{pauseProblem(form.pauseAfter) ?? "When one message sets off this many steps, the agent stops, reports where it is and asks whether to go on. It also stops when it repeats itself. 0 never stops."}</span>
        </div>
      </div>
      <div class="save-bar">
        <div class="save-bar-text"><Show when={msg()} fallback={<Show when={dirty()}><span class="muted">Unsaved changes</span></Show>}><Notice msg={msg()} /></Show></div>
        <button class="btn primary" disabled={Boolean(busy()) || !dirty()} onClick={save}>{busy() === "save" ? "Saving…" : "Save"}</button>
      </div>
    </>
  )
}

/** Settings → Git: watch CI and pull requests on a Gitea remote (1.21 or later). */
function CiWatchRow(props: { remote: Remote }) {
  const [info] = createResource(() => props.remote.id, (id) => gateway.ciSupport(id).catch((e) => ({ supported: false, reason: errorText(e), on: false }) as CiSupport))
  const on = () => Boolean(app.settings()?.ciWatch?.[props.remote.id])
  async function toggle(next: boolean) {
    try {
      app.setSettings(await gateway.setCiWatch(props.remote.id, next))
    } catch (e) {
      app.toast(errorText(e), true)
    }
  }
  return (
    <div class="row" style={{ width: "100%", "justify-content": "space-between", "flex-wrap": "nowrap", "border-top": "1px solid var(--border-subtle)", "padding-top": "8px" }}>
      <div style={{ flex: 1, "min-width": 0 }}>
        <b style={{ "font-size": "13.5px" }}>Watch CI and pull requests</b>
        <div class="muted" style={{ "font-size": "12.5px" }}>
          {info.loading
            ? "Checking this remote…"
            : info()?.supported
              ? props.remote.type === "github"
                ? "After a push, clank tells the session when its Actions runs finish and when its pull request gets comments or reviews."
                : `After a push, clank tells the session when CI finishes and when its pull request gets comments or reviews (Gitea ${info()!.version}).`
              : `Not available: ${info()?.reason ?? "unknown"}. Needs Gitea 1.21 or later.`}
        </div>
      </div>
      <Switch label="Watch CI and pull requests" on={on()} disabled={!info()?.supported && !on()} onChange={(v) => void toggle(v)} />
    </div>
  )
}

function GitPage() {
  const [editing, setEditing] = createSignal<Partial<Remote> & { token?: string }>()
  const [msg, setMsg] = createSignal<{ ok: boolean; text: string }>()
  const [busy, setBusy] = createSignal(false)
  const remotes = () => app.settings()?.remotes ?? []
  async function save() {
    const r = editing()
    if (!r) return
    setBusy(true)
    setMsg(undefined)
    try {
      const res = await gateway.saveRemote(r)
      app.setSettings(res.settings)
      setEditing(undefined)
      setMsg({ ok: true, text: `Saved ${res.remote.name}. Its host is now reachable with internet off.` })
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) })
    } finally {
      setBusy(false)
    }
  }
  async function test(r: Remote) {
    setMsg(undefined)
    try {
      const who = await gateway.testRemote(r.id)
      setMsg({ ok: true, text: `${r.name}: signed in as ${who.login}${who.name ? ` (${who.name})` : ""}` })
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) })
    }
  }
  async function remove(r: Remote) {
    if (!(await confirm({ title: `Remove ${r.name}?`, body: "Its token is deleted and its host is no longer reachable with internet off. Cloned repos stay.", ok: "Remove", danger: true }))) return
    try {
      app.setSettings(await gateway.removeRemote(r.id))
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) })
    }
  }
  return (
    <>
      <h3>Git</h3>
      <p class="lede">HTTPS remotes with a personal access token. The agent runs plain git; the credential helper supplies the token, which never goes to the model.</p>
      <Notice msg={msg()} />
      <For each={remotes()}>
        {(r) => (
          <div class="card row" style={{ "justify-content": "space-between", "flex-wrap": "wrap" }}>
            <div>
              <div><b>{r.name}</b> <span class="muted" style={{ "font-size": "13px" }}>{r.type} · {r.baseURL}</span></div>
              <div class="muted" style={{ "font-size": "13px" }}>
                {r.username || "no username"} · {r.hasToken ? "token saved" : "no token"}
                {r.commitName || r.commitEmail ? ` · commits as ${r.commitName} <${r.commitEmail}>` : ""}
              </div>
            </div>
            <div class="row">
              <Show when={r.type !== "generic"}><button class="btn small" onClick={() => test(r)}>Test connection</button></Show>
              <button class="btn small" onClick={() => setEditing({ ...r, token: "" })}>Edit</button>
              <button class="btn small danger" onClick={() => remove(r)}>Remove</button>
            </div>
            <Show when={r.type === "gitea" || r.type === "github"}>
              <CiWatchRow remote={r} />
            </Show>
          </div>
        )}
      </For>
      <Show
        when={editing()}
        fallback={
          <div class="row">
            <button class="btn" onClick={() => setEditing({ type: "github", baseURL: "https://github.com" })}>Add GitHub</button>
            <button class="btn" onClick={() => setEditing({ type: "gitea", baseURL: "" })}>Add Gitea</button>
            <button class="btn" onClick={() => setEditing({ type: "generic", baseURL: "" })}>Add other HTTPS host</button>
          </div>
        }
      >
        {(r) => (
          <div class="card">
            <div class="grid2">
              <div class="field">
                <label>Type</label>
                <select value={r().type} onChange={(e) => setEditing({ ...r(), type: e.currentTarget.value as Remote["type"], baseURL: e.currentTarget.value === "github" ? "https://github.com" : r().baseURL })}>
                  <option value="github">GitHub</option>
                  <option value="gitea">Gitea</option>
                  <option value="generic">Generic HTTPS</option>
                </select>
              </div>
              <div class="field">
                <label>Base URL</label>
                <input value={r().baseURL ?? ""} disabled={r().type === "github"} placeholder={r().type === "gitea" ? "http://gitea_server_1:3000" : "https://git.example.com"} onInput={(e) => setEditing({ ...r(), baseURL: e.currentTarget.value })} />
                <Show when={r().type === "gitea"}><span class="hint">Its address on your network (http://192.168.1.10:3000), or its container's name when it shares clank's Docker network.</span></Show>
              </div>
              <div class="field">
                <label>Username</label>
                <input value={r().username ?? ""} onInput={(e) => setEditing({ ...r(), username: e.currentTarget.value })} />
              </div>
              <div class="field">
                <label>Token {r().id && r().hasToken ? "(saved; leave empty to keep)" : ""}</label>
                <input type="password" autocomplete="off" value={r().token ?? ""} onInput={(e) => setEditing({ ...r(), token: e.currentTarget.value })} />
                <span class="hint">Fine-grained, limited to the repos you need: a shell command could still read it.</span>
              </div>
              <div class="field">
                <label>Commit name</label>
                <input value={r().commitName ?? ""} onInput={(e) => setEditing({ ...r(), commitName: e.currentTarget.value })} />
              </div>
              <div class="field">
                <label>Commit email</label>
                <input value={r().commitEmail ?? ""} onInput={(e) => setEditing({ ...r(), commitEmail: e.currentTarget.value })} />
              </div>
            </div>
            <div class="row" style={{ "justify-content": "flex-end" }}>
              <button class="btn" onClick={() => setEditing(undefined)}>Cancel</button>
              <button class="btn primary" disabled={busy()} onClick={save}>{busy() ? "Saving…" : "Save"}</button>
            </div>
          </div>
        )}
      </Show>
      <div class="card" style={{ "margin-top": "16px" }}>
        <div class="row" style={{ "justify-content": "space-between" }}>
          <div>
            <b style={{ "font-size": "14px" }}>Isolate each session in a worktree</b>
            <div class="muted" style={{ "font-size": "13px" }}>
              Each new Code session in a repo gets its own copy of it (a git worktree) on a new branch oc/&lt;session-slug&gt;, so sessions running at the same time never
              edit the same files. Deleting the session removes its worktree once everything in it is pushed.
            </div>
          </div>
          <Switch
            label="Isolate each session in a worktree"
            on={app.settings()?.worktreePerSession ?? true}
            onChange={async (on) => app.setSettings(await gateway.setPreferences({ worktreePerSession: on }).catch((e) => (app.toast(errorText(e), true), app.settings()!)))}
          />
        </div>
      </div>
      <Show when={app.settings()?.worktreePerSession === false}>
        <div class="card" style={{ "margin-top": "16px" }}>
          <div class="row" style={{ "justify-content": "space-between" }}>
            <div>
              <b style={{ "font-size": "14px" }}>Work on a new branch</b>
              <div class="muted" style={{ "font-size": "13px" }}>Each new session starts on oc/&lt;session-slug&gt; in the repo itself, so main stays clean.</div>
            </div>
            <Switch
              label="Work on a new branch"
              on={app.settings()?.newBranchPerSession ?? false}
              onChange={async (on) => app.setSettings(await gateway.setPreferences({ newBranchPerSession: on }).catch((e) => (app.toast(errorText(e), true), app.settings()!)))}
            />
          </div>
        </div>
      </Show>
    </>
  )
}

// ---------------------------------------------------------------------------------------------

export const EGRESS_MODES: { id: EgressMode; label: string; desc: string }[] = [
  { id: "off", label: "Off", desc: "No public web: your model endpoints, git hosts, the local services below and other apps on clank's Docker network (by container name) stay reachable, plus hosts packs keep." },
  { id: "registries", label: "Registries only", desc: "Also the package registries (PyPI, npm, crates.io, the Go proxy, conda-forge, Maven Central) and those of installed packs, so dependencies install and nothing else." },
  { id: "on", label: "On", desc: "Any public host on ports 80 and 443." },
]

async function setEgress(mode: EgressMode) {
  try {
    app.setSettings(await gateway.setEgress(mode))
  } catch (e) {
    app.toast(errorText(e), true)
  }
}

function SocksCard() {
  const s = () => app.settings()?.socks ?? { enabled: false, host: "", port: 1080, username: "", hasPassword: false }
  const [host, setHost] = createSignal(s().host)
  const [port, setPort] = createSignal(String(s().port))
  const [username, setUsername] = createSignal(s().username)
  // undefined: not touched, so the saved password stays.
  const [password, setPassword] = createSignal<string>()
  const [busy, setBusy] = createSignal(false)
  const [msg, setMsg] = createSignal<{ ok: boolean; text: string }>()
  const form = () => ({ host: host().trim(), port: Number(port()), username: username().trim(), ...(password() === undefined ? {} : { password: password() }) })
  async function run(fn: () => Promise<string>) {
    setBusy(true)
    setMsg(undefined)
    try {
      setMsg({ ok: true, text: await fn() })
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) })
    } finally {
      setBusy(false)
    }
  }
  const save = (enabled: boolean) =>
    run(async () => {
      app.setSettings(await gateway.setSocks({ ...form(), enabled }))
      setPassword(undefined)
      return enabled ? "On. New connections to the public web go through the proxy." : "Saved. The proxy is off: public web traffic goes out directly."
    })
  const test = () =>
    run(async () => {
      const r = await gateway.testSocks(form())
      return `The proxy works: it reached ${r.site} in ${r.ms} ms.`
    })
  return (
    <div class="card">
      <div class="row" style={{ "justify-content": "space-between", "flex-wrap": "nowrap" }}>
        <div style={{ "min-width": 0 }}>
          <b style={{ "font-size": "14px" }}>SOCKS5 proxy</b>
          <div class="muted" style={{ "font-size": "13px" }}>
            Sends the agent's public web traffic (pages, package downloads, sites you allowed) through your proxy. The Internet setting above still decides
            what is allowed. If the proxy is down, those requests fail; they never go out directly.
          </div>
        </div>
        <Switch label="SOCKS5 proxy" on={s().enabled} onChange={(on) => void save(on)} />
      </div>
      <div class="grid2" style={{ "margin-top": "8px" }}>
        <div class="field">
          <label for="socks-host">Host</label>
          <input id="socks-host" value={host()} placeholder="192.168.1.20" onInput={(e) => setHost(e.currentTarget.value)} />
        </div>
        <div class="field">
          <label for="socks-port">Port</label>
          <input id="socks-port" type="number" min="1" max="65535" value={port()} onInput={(e) => setPort(e.currentTarget.value)} />
        </div>
        <div class="field">
          <label for="socks-user">Username (optional)</label>
          <input id="socks-user" autocomplete="off" value={username()} onInput={(e) => setUsername(e.currentTarget.value)} />
        </div>
        <div class="field">
          <label for="socks-password">Password (optional)</label>
          <input
            id="socks-password"
            type="password"
            autocomplete="new-password"
            value={password() ?? ""}
            placeholder={s().hasPassword && password() === undefined ? "Saved" : ""}
            onInput={(e) => setPassword(e.currentTarget.value)}
          />
        </div>
      </div>
      <div class="muted" style={{ "font-size": "12px" }}>
        Not sent through it: model endpoints, git hosts, remote MCP servers, SearXNG, Kiwix, local services and clank's own downloads. Site names are looked up
        by this machine's DNS, not by the proxy, so clank can keep private addresses blocked.
      </div>
      <Notice msg={msg()} />
      <div class="row" style={{ "justify-content": "flex-end" }}>
        <button class="btn" disabled={busy() || !host().trim()} onClick={() => void test()}>Test</button>
        <button class="btn primary" disabled={busy()} onClick={() => void save(s().enabled)}>Save</button>
      </div>
    </div>
  )
}

function LocalServicesCard() {
  const services = () => app.settings()?.localServices ?? []
  const [host, setHost] = createSignal("")
  const [port, setPort] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  async function save(next: { host: string; port: number }[]) {
    setBusy(true)
    try {
      app.setSettings(await gateway.setLocalServices(next))
    } catch (e) {
      app.toast(errorText(e), true)
    } finally {
      setBusy(false)
    }
  }
  function add() {
    const h = host().trim().toLowerCase()
    const p = Number(port())
    if (!h) return app.toast("Enter a container name or IP address, e.g. kiwix_web_1", true)
    if (!Number.isInteger(p) || p < 1 || p > 65535) return app.toast("Port: 1 to 65535", true)
    if (services().some((x) => x.host === h && x.port === p)) return app.toast("Already listed", true)
    void save([...services(), { host: h, port: p }])
    setHost("")
    setPort("")
  }
  return (
    <div class="card">
      <b style={{ "font-size": "14px" }}>Local services</b>
      <div class="muted" style={{ "font-size": "13px" }}>
        Services on your network by host and port, for those that aren't containers on clank's Docker network (e.g. 192.168.1.20:8080). Reachable
        whenever the kill switch is off, internet off included; the kill switch closes them.
      </div>
      <For each={services()} fallback={<div class="muted" style={{ "font-size": "13px", margin: "8px 0" }}>None yet.</div>}>
        {(x) => (
          <div class="row" style={{ "justify-content": "space-between", "font-size": "14px" }}>
            <span class="mono">{x.host}:{x.port}</span>
            <button class="btn small" disabled={busy()} onClick={() => void save(services().filter((y) => !(y.host === x.host && y.port === x.port)))}>
              Remove
            </button>
          </div>
        )}
      </For>
      <div class="row" style={{ "margin-top": "8px" }}>
        <input class="input" style={{ flex: 2, width: "auto" }} placeholder="Host, e.g. kiwix_web_1" value={host()} onInput={(e) => setHost(e.currentTarget.value)} />
        <input class="input" type="number" style={{ width: "96px" }} placeholder="Port" value={port()} onInput={(e) => setPort(e.currentTarget.value)} />
        <button class="btn" disabled={busy()} onClick={add}>Add</button>
      </div>
    </div>
  )
}

/** Containers reach each other on the container's own port; Kiwix's is 8080. */
function containerPortWarning(text: string) {
  try {
    const u = new URL(text)
    if (u.hostname.includes("_") && u.port && u.port !== "8080")
      return `${u.hostname} is a container: other apps reach it on its own port (8080 for Kiwix), not ${u.port}. Try http://${u.hostname}:8080.`
  } catch {}
  return ""
}

function KiwixCard() {
  const k = () => app.settings()?.kiwix ?? { url: "", publicUrl: "" }
  const [url, setUrl] = createSignal(k().url)
  const [publicUrl, setPublicUrl] = createSignal(k().publicUrl)
  const [msg, setMsg] = createSignal<{ ok: boolean; text: string }>()
  async function save() {
    setMsg(undefined)
    try {
      app.setSettings(await gateway.setKiwix({ url: url(), publicUrl: publicUrl() }))
      setMsg({ ok: true, text: "Saved. /kiwix and /wiki look things up in its Wikipedia book." })
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) })
    }
  }
  return (
    <div class="card">
      <b style={{ "font-size": "14px" }}>Offline library (Kiwix)</b>
      <div class="muted" style={{ "font-size": "13px" }}>
        Your own Kiwix server, for the /kiwix and /wiki skills. Lookups read its English Wikipedia book, offline.
      </div>
      <div class="grid2" style={{ "margin-top": "8px" }}>
        <div class="field">
          <label>Address the agent uses</label>
          <input value={url()} placeholder="http://kiwix_web_1:8080" onInput={(e) => setUrl(e.currentTarget.value)} />
          <span class="hint">The container name and its own port: http://kiwix_web_1:8080 for the Kiwix app, not the port in your browser.</span>
          <Show when={containerPortWarning(url())}>{(w) => <span class="hint" style={{ color: "var(--danger)" }}>{w()}</span>}</Show>
        </div>
        <div class="field">
          <label>Address your browser uses (for links)</label>
          <input value={publicUrl()} placeholder="http://192.168.1.10:8080" onInput={(e) => setPublicUrl(e.currentTarget.value)} />
          <span class="hint">Leave empty for no links in answers.</span>
        </div>
      </div>
      <Notice msg={msg()} />
      <div class="row" style={{ "justify-content": "flex-end" }}>
        <button class="btn primary" onClick={save}>Save</button>
      </div>
    </div>
  )
}

function InternetPage() {
  const s = () => app.settings()!
  return (
    <>
      <h3>Internet & sandbox</h3>
      <p class="lede">The agent's commands run in the clank container, which has no route out of its own. Its only way out is an egress proxy.</p>
      <div class="card">
        <div class="row" style={{ "justify-content": "space-between", "flex-wrap": "nowrap" }}>
          <div style={{ "min-width": 0 }}>
            <b style={{ "font-size": "14px" }}>Network kill switch: true offline mode</b>
            <div class="muted" style={{ "font-size": "13px" }}>
              Only your <span class="hosting-key self">self-hosted</span> model endpoints (Ollama) stay reachable. Everything else is cut, for the agent and for clank itself:
              git hosts (Gitea, GitHub), the offline library (Kiwix), SearXNG, other apps and local services, remote models, plugin and speech downloads, and the web.
            </div>
          </div>
          <Switch
            label="Network kill switch"
            on={s().offline}
            onChange={async (on) => {
              try {
                app.setSettings(await gateway.setOffline(on))
              } catch (e) {
                app.toast(errorText(e), true)
              }
            }}
          />
        </div>
      </div>
      <div class={`card ${s().offline ? "disabled-look" : ""}`} onClick={() => { if (s().offline) app.toast("The network kill switch is on", true) }}>
        <div class="row-between">
          <b style={{ "font-size": "14px" }}>Internet</b>
          <div class="seg" role="radiogroup" aria-label="Internet">
            <For each={EGRESS_MODES}>
              {(m) => (
                <button role="radio" aria-checked={s().egress === m.id} class={s().egress === m.id ? "on" : ""} onClick={() => void setEgress(m.id)}>
                  {m.label}
                </button>
              )}
            </For>
          </div>
        </div>
        <div class="muted" style={{ "font-size": "13px" }}>
          {EGRESS_MODES.find((m) => m.id === s().egress)?.desc} Raw TCP to the internet (SSH, databases) is always blocked, and so is the rest of your LAN.
        </div>
        <Show when={s().egress === "registries"}>
          <div class="muted mono" style={{ "font-size": "12px", "margin-top": "6px" }}>{s().registries.join(", ")}</div>
        </Show>
      </div>
      <SocksCard />
      <LocalServicesCard />
      <KiwixCard />
      <div class="card">
        <b style={{ "font-size": "14px" }}>Always reachable</b>
        <ul style={{ margin: "6px 0 0", "padding-left": "18px", "font-size": "14px" }}>
          <For each={s().allowlist} fallback={<li class="muted">Nothing yet: set up the model endpoint and git remotes.</li>}>
            {(a) => (
              <li class="mono" style={{ "font-size": "13px" }}>
                {a.host} <span class="muted">port {a.ports.join(", ")}</span>
                <Show when={s().allowedHosts?.includes(a.host)}>
                  {" "}
                  <span class="muted" style={{ "font-family": "var(--font-sans)" }}>(the agent asked)</span>{" "}
                  <button class="linkish" onClick={async () => { try { app.setSettings(await gateway.removeAllowedHost(a.host)) } catch (e) { app.toast(errorText(e), true) } }}>Remove</button>
                </Show>
              </li>
            )}
          </For>
        </ul>
      </div>
      <ChatsSection />
      <StorageSection />
      <ContainerCard />
    </>
  )
}

// The agent's container: its limits (editable in the Windows, Mac and Linux apps, through the host
// helper, which recreates the container) and how it is locked down.
function ContainerCard() {
  const s = () => app.settings()!
  const [editing, setEditing] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  const [msg, setMsg] = createSignal<{ ok: boolean; text: string }>()
  const [form, setForm] = createStore({ mem: "", cpus: "", pids: "", maxMem: 0, maxCpus: 0 })
  // Processes in use now, and what chats left running.
  const [procs, setProcs] = createSignal<Processes>()
  const [clearing, setClearing] = createSignal(false)
  const count = () => gateway.processes().then(setProcs, () => {})
  onMount(() => {
    void count()
    onCleanup(pollVisible(count, 5_000))
  })
  async function clear() {
    const ok = await confirm({
      title: "Clear leftovers?",
      body: `${leftoverText(procs()) ?? "Nothing is left over"}. They are ended now, except those of a chat that is working. Programs the agent started on purpose, like a test server, are among them; servers of the Preview tab stay.`,
      ok: "Clear",
    })
    if (!ok) return
    setClearing(true)
    try {
      const { cleared } = await gateway.clearLeftovers()
      setMsg({ ok: true, text: cleared ? `Ending ${cleared} process${cleared === 1 ? "" : "es"}; it takes a few seconds.` : "Nothing to end: what is left belongs to a chat that is working." })
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) })
    } finally {
      setClearing(false)
    }
  }
  // A Docker host sets them in .env, next to clank's compose file; elsewhere they are in that file.
  const snippet = () =>
    onDockerHost(s())
      ? `CLANK_MEM_LIMIT=${s().resources.memory}\nCLANK_CPUS=${s().resources.cpus}\nCLANK_PIDS_LIMIT=${s().resources.pids}`
      : `services:\n  server:\n    mem_limit: ${s().resources.memory}\n    cpus: ${s().resources.cpus}\n    pids_limit: ${s().resources.pids}`
  async function edit() {
    setMsg()
    setBusy(true)
    try {
      const r = await gateway.resources()
      setForm({ mem: r.mem.replace(/g$/i, ""), cpus: r.cpus, pids: r.pids, maxMem: r.max.memGB ?? 0, maxCpus: r.max.cpus ?? 0 })
      setEditing(true)
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) })
    } finally {
      setBusy(false)
    }
  }
  async function save() {
    const ok = await confirm({
      title: "Restart the agent?",
      body: "The agent's container is recreated with the new limits. Running sessions stop; your files and installed packages stay.",
      ok: "Restart agent",
    })
    if (!ok) return
    setBusy(true)
    setMsg()
    try {
      const r = await gateway.setResources({ mem: `${form.mem}g`, cpus: form.cpus, pids: form.pids })
      app.setSettings({ ...s(), resources: { ...s().resources, memory: r.mem, cpus: r.cpus, pids: r.pids } })
      setEditing(false)
      setMsg({ ok: true, text: r.restarting ? "Saved. The agent is restarting; this takes a few seconds." : "Saved." })
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) })
    } finally {
      setBusy(false)
    }
  }
  return (
    <div class="card" style={{ "font-size": "14px" }}>
      <div class="row" style={{ "justify-content": "space-between" }}>
        <b>Container</b>
        <Show when={s().resources.editable && !editing()}>
          <button class="btn" disabled={busy()} onClick={edit}>Change limits</button>
        </Show>
      </div>
      <Show
        when={editing()}
        fallback={
          <table class="tbl" style={{ "margin-top": "6px" }}>
            <tbody>
              <tr><td>Memory limit</td><td class="num">{s().resources.memory}</td></tr>
              <tr><td>CPUs</td><td class="num">{s().resources.cpus}</td></tr>
              <tr>
                <td>
                  Processes
                  <Show when={leftoverText(procs())}>
                    {(text) => <div class="muted" style={{ "font-size": "12.5px" }}>{text()}. <button class="linkish" disabled={clearing()} onClick={() => void clear()}>Clear leftovers</button></div>}
                  </Show>
                </td>
                <td class="num" style={procs()?.nearly ? { color: "var(--danger)" } : undefined}>{usedText(procs()) ?? s().resources.pids}</td>
              </tr>
              <tr><td>User</td><td class="num">uid 1000, no root, no capabilities</td></tr>
              <tr><td>Sandbox network</td><td class="num mono">{s().sandbox.join(", ") || "detecting…"}</td></tr>
            </tbody>
          </table>
        }
      >
        <div class="col" style={{ gap: "8px", "margin-top": "8px" }}>
          <label class="row" style={{ gap: "8px" }}>
            <span style={{ width: "130px" }}>Memory (GB)</span>
            <input class="input" type="number" min="1" max={form.maxMem || undefined} step="1" value={form.mem} onInput={(e) => setForm("mem", e.currentTarget.value)} style={{ width: "90px" }} />
            <span class="muted">this computer has {form.maxMem} GB</span>
          </label>
          <label class="row" style={{ gap: "8px" }}>
            <span style={{ width: "130px" }}>CPUs</span>
            <input class="input" type="number" min="0.5" max={form.maxCpus || undefined} step="0.5" value={form.cpus} onInput={(e) => setForm("cpus", e.currentTarget.value)} style={{ width: "90px" }} />
            <span class="muted">this computer has {form.maxCpus}</span>
          </label>
          <label class="row" style={{ gap: "8px" }}>
            <span style={{ width: "130px" }}>Processes</span>
            <input class="input" type="number" min="128" max="16384" step="64" value={form.pids} onInput={(e) => setForm("pids", e.currentTarget.value)} style={{ width: "90px" }} />
            <span class="muted">128 to 16384</span>
          </label>
          <div class="row" style={{ gap: "8px" }}>
            <button class="btn primary" disabled={busy()} onClick={save}>Save and restart agent</button>
            <button class="btn" disabled={busy()} onClick={() => setEditing(false)}>Cancel</button>
          </div>
        </div>
      </Show>
      <Show when={msg()}>
        <p style={{ color: msg()!.ok ? "var(--ok, inherit)" : "var(--danger)", "font-size": "13px" }}>{msg()!.text}</p>
      </Show>
      <Show
        when={s().resources.editable}
        fallback={
          <>
            <p class="muted" style={{ "font-size": "12.5px" }}>
              <Show
                when={onDockerHost(s())}
                fallback="The limits come from the app's docker-compose.yml and can't be changed from here. To change them, add this to the app's docker-compose.yml under the server service (it is replaced when the app updates), then restart the app:"
              >
                The limits can't be changed from here. To change them, set these in clank's <span class="mono">.env</span> on the server, then run{" "}
                <span class="mono">./clank.sh</span> or <span class="mono">docker compose up -d</span> again:
              </Show>
            </p>
            <pre class="mono" style={{ "font-size": "12px", "user-select": "all" }}>{snippet()}</pre>
            <button class="btn" onClick={() => navigator.clipboard?.writeText(snippet()).then(() => app.toast("Copied"))}>Copy</button>
          </>
        }
      >
        <p class="muted" style={{ "font-size": "12.5px", "margin-bottom": 0 }}>
          Installed packages persist in /opt/packages: pip install --user, npm i -g, cargo install, micromamba install -c conda-forge.
        </p>
      </Show>
    </div>
  )
}

// ---------------------------------------------------------------------------------------------

function PermissionsPage() {
  const [text, setText] = createSignal("")
  const [msg, setMsg] = createSignal<{ ok: boolean; text: string }>()
  const [saved, { refetch }] = createResource(async () => {
    const projects: any[] = await opencode.project.list().catch(() => [])
    const lists = await Promise.all(
      (Array.isArray(projects) ? projects : (projects as any).data ?? []).map(async (p: any) => ({
        project: p,
        rules: ((await opencode.permission.saved.list({ projectID: p.id } as never).catch(() => [])) as any[]) ?? [],
      })),
    )
    return lists.filter((l) => l.rules.length)
  })
  onMount(async () => {
    try {
      setText((await gateway.opencodeConfig()).text)
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) })
    }
  })
  async function save() {
    setMsg(undefined)
    try {
      setText((await gateway.saveOpencodeConfig(text())).text)
      setMsg({ ok: true, text: "Saved. opencode reloads its config by itself." })
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) })
    }
  }
  async function forget(id: string) {
    await opencode.permission.saved.remove({ id } as never).catch((e: unknown) => app.toast(errorText(e), true))
    void refetch()
  }
  return (
    <>
      <h3>Permissions</h3>
      <p class="lede">
        opencode's own rules: <span class="mono">allow</span>, <span class="mono">ask</span> or <span class="mono">deny</span> per tool and per pattern,
        e.g. <span class="mono">"git push *": "ask"</span>. Build asks by these rules, Plan is read-only, Auto approves anything not denied.
      </p>
      <div class="field">
        <label>opencode.json</label>
        <textarea rows={16} spellcheck={false} value={text()} onInput={(e) => setText(e.currentTarget.value)} />
        <span class="hint">The clank provider blocks, model and small_model are rewritten when you save the model endpoints.</span>
      </div>
      <Notice msg={msg()} />
      <div class="row" style={{ "justify-content": "flex-end", "margin-bottom": "18px" }}>
        <button class="btn primary" onClick={save}>Save</button>
      </div>
      <b style={{ "font-size": "14px" }}>Remembered with “Always allow”</b>
      <Show when={!saved.loading && !(saved() ?? []).length}>
        <div class="muted" style={{ "font-size": "13px", margin: "6px 0" }}>Nothing yet.</div>
      </Show>
      <For each={saved()}>
        {(group) => (
          <div class="card" style={{ "margin-top": "8px" }}>
            <div class="muted" style={{ "font-size": "13px", "margin-bottom": "4px" }}>{repoName(group.project.canonical ?? group.project.worktree ?? group.project.id, app.settings()?.workspace)}</div>
            <For each={group.rules}>
              {(rule: any) => (
                <div class="row" style={{ "justify-content": "space-between", "font-size": "13px" }}>
                  <span class="mono">{rule.action} {rule.resource ?? rule.pattern ?? ""}</span>
                  <button class="btn small" onClick={() => forget(rule.id)}>Forget</button>
                </div>
              )}
            </For>
          </div>
        )}
      </For>
    </>
  )
}

// ---------------------------------------------------------------------------------------------

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]

/**
 * Input tokens on remote endpoints this week, against an allowance the user types in (an API plan
 * with a weekly input cap). Counted by the gateway from the usage each model call reports.
 */
/** Where input tokens went, as one stacked bar and a legend. */
function BreakdownBar(props: { title: string; b: InputBreakdown }) {
  const parts = () => breakdownParts(props.b)
  const total = () => parts().reduce((n, p) => n + p.tokens, 0) || 1
  return (
    <div style={{ margin: "10px 0 0" }}>
      <div class="muted" style={{ "font-size": "12.5px", "margin-bottom": "4px" }}>{props.title}: where the input went</div>
      <div style={{ display: "flex", height: "10px", "border-radius": "4px", overflow: "hidden", background: "var(--divider)" }}>
        <For each={parts()}>
          {(p) => <div title={`${p.label}: ${formatTokens(p.tokens)}`} style={{ width: `${(p.tokens / total()) * 100}%`, background: p.color }} />}
        </For>
      </div>
      <div class="row" style={{ gap: "12px", "flex-wrap": "wrap", "font-size": "12.5px", "margin-top": "4px" }}>
        <For each={parts()}>
          {(p) => (
            <span title={p.hint}>
              <span aria-hidden="true" style={{ display: "inline-block", width: "8px", height: "8px", "border-radius": "2px", background: p.color, "margin-right": "4px" }} />
              {p.label} {formatTokens(p.tokens)} ({Math.round((p.tokens / total()) * 100)}%)
            </span>
          )}
        </For>
      </div>
    </div>
  )
}

function TokenAllowance() {
  const [tokens, { mutate }] = createResource(() => gateway.tokens())
  const u = () => app.settings()?.usage ?? { weeklyCap: 0, resetDay: 1 }
  const [cap, setCap] = createSignal(String(u().weeklyCap || ""))
  async function save(patch: { weeklyCap?: number; resetDay?: number }) {
    try {
      const next = await gateway.setTokens(patch)
      app.setSettings(next.settings)
      mutate(next.tokens)
    } catch (e) {
      app.toast(errorText(e), true)
      setCap(String(u().weeklyCap || ""))
    }
  }
  const max = () => Math.max(...(tokens()?.days ?? []).map((d) => d.input), 1)
  return (
    <>
      <p class="lede">Input tokens sent to remote endpoints, counted from what each model call reports. Self-hosted endpoints aren't counted.</p>
      <Show when={tokens()}>
        {(t) => (
          <div class="card" style={{ "margin-bottom": "12px" }}>
            <div class="row" style={{ "justify-content": "space-between" }}>
              <b>This week</b>
              <span>
                {formatTokens(t().week.input)} in · {t().week.requests} calls
                {t().weeklyCap > 0 ? ` · ${Math.round((t().share ?? 0) * 100)}% of ${formatTokens(t().weeklyCap)}` : ""}
              </span>
            </div>
            <Show when={t().weeklyCap > 0}>
              <div style={{ height: "8px", "border-radius": "4px", background: "var(--line, #ddd)", margin: "8px 0" }}>
                <div
                  style={{
                    height: "8px",
                    "border-radius": "4px",
                    width: `${Math.min(100, (t().share ?? 0) * 100)}%`,
                    background: (t().share ?? 0) >= 0.8 ? "var(--clank-red, #c33)" : "var(--clank-blue)",
                  }}
                />
              </div>
            </Show>
            <div class="muted" style={{ "font-size": "13px" }}>
              Since {t().week.since} · today {formatTokens(t().today.input)} in
              {t().lastRemote ? ` · last call ${formatTokens(t().lastRemote!.input)} in` : ""}
            </div>
            <Show when={t().calls?.length}>
              <h4>This week by endpoint</h4>
              <For each={t().calls}>{(row) => <div class="field">
                <b>{row.model || "Unknown model"} · {row.providerID}</b>
                <Show when={row.session}><span class="hint">Session {row.session}</span></Show>
                <Show when={row.elapsed > 0}><span class="hint">{(1000 * row.output / row.elapsed).toFixed(1)} output tok/s including processing
                  {row.timed && row.firstToken !== undefined ? " · " + Math.round(row.firstToken / row.timed) + " ms to first token" : row.firstByte !== undefined ? " · " + Math.round(row.firstByte / row.requests) + " ms to first byte" : ""}</span></Show>
                <span class="hint">{formatTokens(row.input)} in · {formatTokens(row.output)} out · {row.requests} calls · {formatTokens(Math.round(row.input / Math.max(1, row.requests)))} input per call
                  {row.cached ? " · " + Math.round((100 * row.cached) / Math.max(1, row.input)) + "% of it cached" : ""}
                  {row.cost !== undefined ? " · reported $" + row.cost.toFixed(5) : ""}
                </span>
              </div>}</For>
            </Show>
            <Show when={t().lastAgent?.breakdown}>
              {(b) => <BreakdownBar title={`Last agent step (${t().lastAgent!.model ?? t().lastAgent!.providerID}${t().lastAgent!.local ? ", self-hosted" : ""})`} b={b()} />}
            </Show>
            <Show when={t().week.breakdown}>{(b) => <BreakdownBar title="This week, remote" b={b()} />}</Show>
            <table class="tbl" style={{ margin: "10px 0 0" }}>
              <tbody>
                <For each={[...t().days].reverse().slice(0, 7)}>
                  {(d) => (
                    <tr>
                      <td style={{ width: "110px" }}>{d.day}</td>
                      <td><div style={{ height: "8px", "border-radius": "4px", background: "var(--clank-blue)", width: `${Math.max(2, (d.input / max()) * 100)}%` }} /></td>
                      <td class="num" style={{ width: "90px" }}>{formatTokens(d.input)}</td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
        )}
      </Show>
      <div class="grid2" style={{ "margin-bottom": "18px" }}>
        <div class="field">
          <label>Weekly input allowance</label>
          <div class="row" style={{ gap: "6px", "font-size": "14px", "flex-wrap": "nowrap" }}>
            <input
              class="input"
              inputmode="numeric"
              placeholder="none"
              style={{ width: "130px" }}
              value={cap()}
              onInput={(e) => setCap(e.currentTarget.value)}
              onChange={() => void save({ weeklyCap: Number(cap().replace(/[,_\s]/g, "") || 0) })}
            />
            <span class="muted">tokens</span>
          </div>
        </div>
        <div class="field">
          <label>Resets on</label>
          <select value={String(u().resetDay)} onChange={(e) => void save({ resetDay: Number(e.currentTarget.value) })}>
            <For each={WEEKDAYS}>{(d, i) => <option value={String(i())} selected={u().resetDay === i()}>{d} (UTC)</option>}</For>
          </select>
        </div>
      </div>
    </>
  )
}

function UsagePage() {
  const [usage] = createResource(() => gateway.usage())
  const max = () => Math.max(...(usage()?.days ?? []).map((d) => d.cost), 0.000001)
  return (
    <>
      <h3>Usage</h3>
      <TokenAllowance />
      <p class="lede">From the cost stored on each model call (reported by the endpoint, or from your rates). USD.</p>
      <Show when={usage.loading}><div class="muted">Loading…</div></Show>
      <Show when={usage.error}><div class="notice err">{errorText(usage.error)}</div></Show>
      <Show when={usage()}>
        {(u) => (
          <>
            <div class="card"><b>Total</b> <span style={{ float: "right" }}>{formatCost(u().total)}</span></div>
            <b style={{ "font-size": "14px" }}>Per day</b>
            <table class="tbl" style={{ margin: "6px 0 18px" }}>
              <tbody>
                <For each={u().days.slice(0, 60)} fallback={<tr><td class="muted">No costs yet</td></tr>}>
                  {(d) => (
                    <tr>
                      <td style={{ width: "110px" }}>{d.day}</td>
                      <td><div style={{ height: "8px", "border-radius": "4px", background: "var(--clank-blue)", width: `${Math.max(2, (d.cost / max()) * 100)}%` }} /></td>
                      <td class="num" style={{ width: "90px" }}>{formatCost(d.cost)}</td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
            <b style={{ "font-size": "14px" }}>Per session</b>
            <table class="tbl" style={{ "margin-top": "6px" }}>
              <thead><tr><th>Session</th><th>Repo</th><th>Updated</th><th class="num">Cost</th></tr></thead>
              <tbody>
                <For each={u().sessions.filter((s) => s.cost > 0 || !s.parentID)}>
                  {(s) => (
                    <tr>
                      <td>{s.parentID ? "↳ " : ""}{s.title}</td>
                      <td class="muted">{repoName(s.directory, app.settings()?.workspace)}</td>
                      <td class="muted">{relativeTime(s.updated)}</td>
                      <td class="num">{formatCost(s.cost)}</td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </>
        )}
      </Show>
    </>
  )
}
