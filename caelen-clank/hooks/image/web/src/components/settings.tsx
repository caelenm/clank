import { createResource, createSignal, For, Match, onMount, Show, Switch as SwitchCase } from "solid-js"
import { createStore, produce } from "solid-js/store"
import { app, errorText } from "../lib/state"
import { gateway, opencode, type CiSupport, type Endpoint, type InputBreakdown, type Remote, type Replay } from "../lib/api"
import { formatCost, formatTokens, relativeTime, repoName } from "../lib/format"
import { Icon } from "./icons"
import { confirm, Modal, Switch } from "./ui"
import { VoicePage } from "./voice"
import { DoctorPage, PacksPage } from "./packs"
import { StorageSection } from "./storage"
import { ToolsPage } from "./mcp"
import { PersonalizationPage } from "./personalization"
import { AgentsPage, SearchPage } from "./agents"
import { PluginsPage } from "./plugins"
import { FoldersPage } from "./folders"
import type { ContextStrategy, EgressMode } from "../lib/api"
import { guessHosting, hostingMark } from "../lib/hosting"

type Page = "folders" | "endpoint" | "git" | "personalization" | "agents" | "plugins" | "search" | "internet" | "permissions" | "usage" | "voice" | "tools" | "packs" | "doctor"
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
  { id: "tools", label: "Tools", icon: "plug" },
  { id: "packs", label: "Packs", icon: "package" },
  { id: "doctor", label: "Doctor", icon: "pulse" },
]

export function SettingsHost() {
  return (
    <Show when={app.settings() && page()}>
      {(p) => (
        <Modal label="Settings" onClose={() => setPage(undefined)}>
          <nav class="modal-nav">
            <h2>Settings</h2>
            <For each={PAGES.filter((x) => x.id !== "folders" || app.settings()?.folders)}>
              {(x) => (
                <button class={`sb-item ${p() === x.id ? "primary" : ""}`} style={{ "font-size": "14px" }} onClick={() => setPage(x.id)}>
                  <Icon name={x.icon} size={16} /> {x.label}
                </button>
              )}
            </For>
          </nav>
          <div class="modal-body">
            <div style={{ display: "flex", "justify-content": "flex-end", "margin-top": "-8px", "margin-right": "-12px" }}>
              <button class="icon-btn" title="Close" onClick={() => setPage(undefined)}><Icon name="x" /></button>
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
      efficiency: Boolean(e.efficiency),
      deviceGroup: e.deviceGroup ?? "",
      localProfile: e.localProfile ?? "auto",
      savingsMode: e.savingsMode ?? "background",
      helperMaxOutput: e.helperMaxOutput ?? 128,
      compactor: e.compactor ?? "",
      helperApproval: e.helperApproval ?? "",
      helperPricing: e.helperPricing ?? "metadata",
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
  })
  const [msg, setMsg] = createSignal<{ ok: boolean; text: string }>()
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
        .map((m) => ({ ref: `${e.providerID}/${m.id}`, label: `${e.name || "Endpoint"} · ${m.name || m.id}`, hosting: e.hosting })),
    )

  const destination = (i: number) => form.endpoints.find((d) => form.endpoints[i].compactor.startsWith(d.providerID + "/"))
  const approval = (i: number) => {
    const e = form.endpoints[i], d = destination(i)
    if (!d || !e.baseURL || !d.baseURL) return ""
    return JSON.stringify([e.baseURL.replace(/\/+$/, ""), e.hosting, d.baseURL.replace(/\/+$/, ""), d.hosting, e.compactor, e.helperPricing])
  }
  const presets = [
    ["Ollama", "http://host.docker.internal:11434/v1"],
    ["LM Studio", "http://host.docker.internal:1234/v1"],
    ["llama.cpp", "http://host.docker.internal:8080/v1"],
    ["vLLM", "http://host.docker.internal:8000/v1"],
    ["OpenRouter", "https://openrouter.ai/api/v1"],
  ]
  function addEndpoint() {
    const used = new Set(form.endpoints.map((e) => e.id))
    let n = form.endpoints.length + 2
    let id = `endpoint-${n}`
    while (used.has(id)) id = `endpoint-${++n}`
    setForm("endpoints", (es) => [
      ...es,
      { id, providerID: `clank-${id}`, name: "", baseURL: "", hosting: "self" as const, hostingSet: false, efficiency: false, deviceGroup: "", localProfile: "auto" as const, savingsMode: "background" as const, compactor: "", helperMaxOutput: 128, helperApproval: "", helperPricing: "metadata" as const, replay: undefined as Record<string, Replay> | undefined, headers: [], models: [], apiKey: "", clearKey: false, hasKey: false },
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
            if (x.rates) m.helperPriceUncertain = !!x.helperPriceUncertain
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
        : form.endpoints[i].hosting === "self" ? "Use host.docker.internal on desktop or a reachable LAN address on Umbrel. Check the listening address and port." : "Check the provider URL and network connection."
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
      const replayText = !r.replay ? "" : replay ? `\nEfficiency mode: earlier reasoning ${replayLabel(replay)}.` : `\nEfficiency mode: couldn't check how it takes earlier reasoning (${(r.replay as { error: string }).error}).`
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
      setForm("endpoints", i, "replay", r.settings.endpoints.find((x) => x.id === e.id)?.replay)
      const lines = r.results.map((x) => ("error" in x ? `${x.model}: couldn't check (${x.error})` : `${x.model}: earlier reasoning ${replayLabel(x)}`))
      setMsg({ ok: r.results.every((x) => !("error" in x)), text: `${e.name || "Endpoint"}\n${lines.join("\n")}` })
    } catch (err) {
      setMsg({ ok: false, text: `${e.name || "Endpoint"}: couldn't check how it takes earlier reasoning: ${errorText(err)}` })
    } finally {
      setBusy(undefined)
    }
  }
  async function save() {
    setBusy("save")
    setMsg(undefined)
    try {
      const next = await gateway.saveEndpoints({
        endpoints: form.endpoints.map((e, i) => ({
          id: e.id,
          name: e.name,
          baseURL: e.baseURL,
          hosting: e.hosting,
          efficiency: e.efficiency,
          deviceGroup: e.deviceGroup,
          localProfile: e.localProfile,
          savingsMode: e.savingsMode,
          helperMaxOutput: e.helperMaxOutput,
          compactor: e.compactor,
          helperApproval: e.helperApproval === approval(i) ? e.helperApproval : "",
          helperPricing: e.helperPricing,
          headers: headers(i),
          // Only prices the endpoint published are kept; clank never asks for rates.
          models: e.models.map((m) => ({ ...m, rates: m.ratesSource === "endpoint" ? m.rates : undefined })),
          ...(e.apiKey ? { apiKey: e.apiKey } : e.clearKey ? { clearKey: true } : {}),
        })),
        defaultModel: form.defaultModel,
        chatModel: form.chatModel,
        smallModel: form.smallModel,
      })
      app.setSettings(next)
      setForm({ endpoints: toForm(next.endpoints), defaultModel: next.defaultModel ?? "", chatModel: next.chatModel ?? "", smallModel: next.smallModel ?? "" })
      setMsg({ ok: true, text: next.endpoints.length ? "Saved. Every model list in clank now follows these endpoints." : "Saved. No endpoints are left: add one to chat or code." })
      app.refreshModels()
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) })
    } finally {
      setBusy(undefined)
    }
  }
  const num = (v: string) => (v === "" ? 0 : Number(v))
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
                      <button role="radio" aria-checked={e.hosting === h.id} class={e.hosting === h.id ? `on ${h.id}` : ""} title={h.id === "self" ? "Runs on your own hardware (Ollama, llama.cpp): green, and reachable with the kill switch on" : "Someone else's service: yellow, and closed by the kill switch"} onClick={() => setForm("endpoints", i(), { hosting: h.id, hostingSet: true })}>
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
                    if (preset) setForm("endpoints", i(), { name: preset[0], baseURL: preset[1], hosting: guessHosting(preset[1]), models: [], helperApproval: "" })
                  }}>
                    <option value="">Custom OpenAI-compatible</option>
                    <For each={presets}>{([name]) => <option>{name}</option>}</For>
                  </select>
                  <span class="hint">For another machine or Umbrel, use the model server’s reachable address.</span>
                </Show>
                <label>Name</label>
                <input value={e.name} placeholder="Ollama" onInput={(ev) => setForm("endpoints", i(), "name", ev.currentTarget.value)} />
              </div>
              <div class="field">
                <label>Base URL</label>
                <input
                  value={e.baseURL}
                  placeholder="http://umbrel.local:11434/v1"
                  onInput={(ev) => {
                    const baseURL = ev.currentTarget.value
                    setForm("endpoints", i(), e.hostingSet ? { baseURL } : { baseURL, hosting: guessHosting(baseURL) })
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
              <label class="row" style={{ gap: "8px" }}>
                <input type="checkbox" checked={e.efficiency} onChange={(ev) => setForm("endpoints", i(), "efficiency", ev.currentTarget.checked)} />
                Input token efficiency mode
              </label>
              <span class="hint">
                For APIs that bill input tokens and give output away. Every step of an agent loop sends the whole conversation again, so this keeps each request
                small: the input limits under Context strategy, earlier steps' reasoning sent back as one line, big tool output read first by your self-hosted
                reader model, and fewer, bigger steps. Off, the endpoint uses regular compaction. Reasoning effort isn't changed.
              </span>
              <Show when={e.hosting === "self"}>
                <div class="field">
                  <label>Inference device group</label>
                  <input value={e.deviceGroup} maxLength={64} placeholder="Automatic by hostname" onInput={ev => setForm("endpoints", i(), "deviceGroup", ev.currentTarget.value)} />
                  <span class="hint">Give servers sharing a GPU the same name. Clank pauses local helper work on this device during primary generation.</span>
                  <label>Local context profile</label>
                  <select value={e.localProfile} onChange={ev => setForm("endpoints", i(), "localProfile", ev.currentTarget.value as "auto" | "light" | "balanced" | "fast")}>
                    <option value="auto">Automatic · model window</option>
                    <option value="light">Lightweight · up to 16k</option>
                    <option value="balanced">Balanced · up to 32k</option>
                    <option value="fast">High throughput · up to 128k</option>
                  </select>
                  <span class="hint">Caps the trimming window without increasing the model limit. Switching models may unload the current one from memory.</span>
                </div>
              </Show>
              <Show when={e.efficiency}>
                <div class="field">
                  <label>Savings</label>
                  <select value={e.savingsMode} onChange={(ev) => setForm("endpoints", i(), "savingsMode", ev.currentTarget.value as "background" | "high" | "max")}>
                    <option value="background">Background only · no waiting</option>
                    <option value="high">When input high · up to 3s</option>
                    <option value="max">Max · up to 15s</option>
                  </select>
                  <span class="hint">Remote request targets are 100%, 75% and 50% of your budget. Local models keep their prompt cache.</span>
                  <label>Compactor</label>
                  <select onChange={(ev) => setForm("endpoints", i(), { compactor: ev.currentTarget.value, helperApproval: "", helperPricing: "metadata" })}>
                    <option value="">None · deterministic trimming</option>
                    <For each={allModels()}>{(m) => <option value={m.ref} selected={m.ref === e.compactor}>{m.label}</option>}</For>
                  </select>
                  <Show when={destination(i())}>{(dest) => <>
                    <label>Summary length</label>
                    <select value={String(e.helperMaxOutput)} onChange={ev => setForm("endpoints", i(), "helperMaxOutput", Number(ev.currentTarget.value))}>
                      <option value="0">Auto · 64–128 based on response speed</option>
                      <option value="64">64 tokens · ~4s at 16 tok/s</option>
                      <option value="128">128 tokens · ~8s at 16 tok/s</option>
                    </select>
                    <span class="hint">Destination · {dest().baseURL} ({dest().hosting}). Only self-hosted or zero-priced models qualify. Published positive or ambiguous rates disable the helper. On OpenRouter select a pinned :free model.</span>
                    <Show when={dest().hosting === "remote"}>
                      <label><input type="checkbox" checked={e.helperPricing === "free"} onChange={(ev) => setForm("endpoints", i(), { helperPricing: ev.currentTarget.checked ? "free" : "metadata", helperApproval: "" })} /> Treat as free if prices are unknown (your declaration)</label>
                    </Show>
                    <label><input type="checkbox" disabled={!approval(i())} checked={!!e.helperApproval && e.helperApproval === approval(i())} onChange={(ev) => setForm("endpoints", i(), "helperApproval", ev.currentTarget.checked ? approval(i()) : "")} /> Allow this endpoint to send task excerpts, earlier replies and tool output, including code, to this compactor</label>
                  </>}</Show>
                </div>
                <div class="row" style={{ gap: "8px", "margin-top": "4px", "flex-wrap": "wrap" }}>
                  <span class="hint" style={{ margin: 0, "white-space": "pre-line" }}>
                    {e.replay && Object.keys(e.replay).length
                      ? Object.entries(e.replay)
                          .map(([model, r]) => `${model}: earlier reasoning ${replayLabel(r)}`)
                          .join("\n") + "\nModels not listed send it back in full."
                      : "Earlier reasoning is sent back in full until tested. Save first. Checking uses real model calls and may incur charges."}
                  </span>
                  <button class="btn small" disabled={Boolean(busy()) || !app.settings()?.endpoints.some((x) => x.id === e.id)} onClick={() => void checkReplay(i())}>
                    {busy() === `${i()}:replay` ? "Checking…" : "Check replay (may cost tokens)"}
                  </button>
                </div>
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
          <label>Small model (titles, summaries)</label>
          <select value={form.smallModel} onChange={(ev) => setForm("smallModel", ev.currentTarget.value)}>
            <option value="" selected={!form.smallModel}>Same as the session's model</option>
            <For each={allModels()}>{(m) => <option value={m.ref} selected={m.ref === form.smallModel}>{hostingMark(m.hosting)} {m.label}</option>}</For>
          </select>
        </div>
      </div>
      <Notice msg={msg()} />
      <div class="row" style={{ "justify-content": "flex-end" }}>
        <button class="btn primary" disabled={Boolean(busy())} onClick={save}>{busy() === "save" ? "Saving…" : "Save"}</button>
      </div>
      <CompactionSettings />
    </>
  )
}

/**
 * Settings → Model endpoint → Compaction. The strategy picks trimming (patches/0007: no model call,
 * the prompt's start stays the same so a local server reuses its cache) or opencode's own
 * summarizing compaction, per endpoint. For summarizing, Settings writes `compaction` (buffer from
 * the percentage, keep at most 20k) and the compaction agent's model in opencode.json; the server
 * keeps what is left under 25% of the window (patches/0004).
 */
function CompactionSettings() {
  const c = () =>
    app.settings()?.compaction ?? { auto: true, percent: 90, model: "", strategy: "auto" as ContextStrategy, budget: 24000, promptBudget: 300000, reader: "" }
  const strategy = () => c().strategy ?? "auto"
  // Input token efficiency mode is per endpoint (Model endpoints); its limits and reader are set here.
  const efficient = () => (app.settings()?.endpoints ?? []).filter((e) => e.efficiency)
  const efficientRemote = () => efficient().filter((e) => (e.hosting ?? guessHosting(e.baseURL)) === "remote")
  const readers = () => models().filter((m) => m.hosting === "self")
  // Every endpoint's models (the shared list); a bare id saved before is the first endpoint's.
  const models = () => app.endpointModels()
  const rates = (ref: string) => {
    for (const e of app.settings()?.endpoints ?? []) for (const m of e.models) if (`${e.providerID}/${m.id}` === ref) return m
  }
  const [percent, setPercent] = createSignal(String(c().percent))
  const [model, setModel] = createSignal(c().model)
  const isPick = (m: { ref: string; id: string; providerID: string }) => m.ref === model() || (m.providerID === app.settings()?.providerID && m.id === model())
  const autoName = () => {
    const m = models().find((x) => x.providerID === app.settings()?.providerID && x.id === app.settings()?.compactionModel)
    return m ? m.name : "the session's model"
  }
  const [budget, setBudget] = createSignal(String(c().budget ?? 24000))
  const [promptBudget, setPromptBudget] = createSignal(String(c().promptBudget ?? 300000))
  /** Commits one of the two input limits; the gateway says what's allowed if it isn't. */
  const commitLimit = (key: "budget" | "promptBudget", value: string, reset: (v: string) => void) => {
    const n = Number(value.replace(/[,_\s]/g, ""))
    if (n === (c()[key] ?? undefined)) return
    void set({ [key]: n }).then(() => reset(String(c()[key] ?? 0)))
  }
  async function set(patch: Partial<{ auto: boolean; percent: number; model: string; strategy: ContextStrategy; budget: number; promptBudget: number; reader: string }>) {
    try {
      const next = await gateway.setCompaction(patch)
      app.setSettings(next)
      if (patch.model !== undefined) setModel(next.compaction?.model ?? "")
    } catch (e) {
      app.toast(errorText(e), true)
      setPercent(String(c().percent))
      setModel(c().model)
    }
  }
  const chooseModel = (value: string) => {
    if (value === model()) return
    setModel(value)
    void set({ model: value })
  }
  const commitPercent = () => {
    const n = Number(percent())
    if (!Number.isInteger(n) || n < 50 || n > 99) {
      setPercent(String(c().percent))
      app.toast("Compact between 50% and 99% of the context", true)
      return
    }
    if (n !== c().percent) void set({ percent: n })
  }
  return (
    <>
      <h3 style={{ "margin-top": "26px" }}>Compaction</h3>
      <p class="lede">
        Long conversations fill the model's context. clank keeps them short in one of two ways. <b>Trimming</b> drops the oldest turns and shortens older ones
        to what you asked and the final answer, with no model call; the start of the prompt stays the same between trims, so a local server reuses its prompt
        cache, and the model can search what was cut. <b>Summarizing</b> asks a model to summarize the conversation and carries on from the summary: what is
        left stays under 25% of the model's context, or 16k tokens when the endpoint doesn't say how big it is.
      </p>
      <div class="card" style={{ "margin-bottom": "12px" }}>
        <div class="field" style={{ margin: 0 }}>
          <label>Strategy</label>
          <select value={strategy()} onChange={(e) => void set({ strategy: e.currentTarget.value as ContextStrategy })}>
            <option value="auto" selected={strategy() === "auto"}>
              {efficientRemote().length && (c().budget ?? 0) > 0
                ? "Automatic: trim self-hosted endpoints, and remote ones in efficiency mode to the input per request; summarize other remote ones"
                : "Automatic: trim self-hosted endpoints, summarize remote ones"}
            </option>
            <option value="trim" selected={strategy() === "trim"}>Trim everywhere (no model call)</option>
            <option value="summarize" selected={strategy() === "summarize"}>Summarize everywhere</option>
          </select>
        </div>
        <p class="hint muted" style={{ "font-size": "12.5px", margin: "10px 0 0" }}>
          Trimming starts at 60% of the model's context and brings it back to about 35%. Your first message and short notes of what was dropped stay in.
        </p>
      </div>
      <div class="card" style={{ "margin-bottom": "12px" }}>
        <b style={{ "font-size": "14px" }}>Input token efficiency mode</b>
        <div class="muted" style={{ "font-size": "13px", margin: "4px 0 10px" }}>
          Every step of a task (each file read, command or edit) sends the whole conversation again, so input tokens add up fast on an API that charges
          for them. For remote endpoints in efficiency mode (turn it on under Model endpoints), these keep each request and each prompt small. Other
          endpoints use regular compaction. 0 turns a limit off.{" "}
          {efficient().length ? (
            <>
              In the mode now: <b>{efficient().map((e) => e.name || e.providerID).join(", ")}</b>.
            </>
          ) : (
            <b>No endpoint is in the mode, so none of this applies yet.</b>
          )}
        </div>
        <div class="grid2">
          <div class="field">
            <label>Input per request</label>
            <div class="row" style={{ gap: "6px", "font-size": "14px", "flex-wrap": "nowrap" }}>
              <input
                class="input"
                inputmode="numeric"
                style={{ width: "110px" }}
                value={budget()}
                onInput={(e) => setBudget(e.currentTarget.value)}
                onChange={() => commitLimit("budget", budget(), setBudget)}
              />
              <span class="muted">tokens</span>
            </div>
            <div class="hint muted" style={{ "font-size": "12px" }}>
              Older steps are shortened to what the model wrote about them, and file reads and command output are sized to fit. Default 24,000.
            </div>
          </div>
          <div class="field">
            <label>Input per prompt</label>
            <div class="row" style={{ gap: "6px", "font-size": "14px", "flex-wrap": "nowrap" }}>
              <input
                class="input"
                inputmode="numeric"
                style={{ width: "110px" }}
                value={promptBudget()}
                onInput={(e) => setPromptBudget(e.currentTarget.value)}
                onChange={() => commitLimit("promptBudget", promptBudget(), setPromptBudget)}
              />
              <span class="muted">tokens</span>
            </div>
            <div class="hint muted" style={{ "font-size": "12px" }}>
              Past it the model stops, says where it got to, and waits: reply <i>continue</i> to go on. Default 300,000.
            </div>
          </div>
        </div>
        <div class="field" style={{ margin: "4px 0 0" }}>
          <label>Reader model (self-hosted)</label>
          <select value={c().reader ?? ""} onChange={(e) => void set({ reader: e.currentTarget.value })}>
            <option value="" selected={!c().reader}>None: cut big output to size</option>
            <For each={readers()}>
              {(m) => (
                <option value={m.ref} selected={m.ref === c().reader}>
                  {hostingMark(m.hosting)} {m.endpointName} · {m.name}
                </option>
              )}
            </For>
          </select>
          <div class="hint muted" style={{ "font-size": "12px" }}>
            {readers().length
              ? "Big command and search output (over about 1,000 tokens) is read first by this model, which keeps the lines that matter for the task; the whole output stays in a file the agent can page through. The explore subagent runs on it too, so wide searches of the code cost no paid input. It needs tool calling."
              : "Add a self-hosted endpoint (Ollama, llama.cpp) under Model endpoints to pick one. Without a reader, big output is cut to fit instead."}
          </div>
        </div>
      </div>
      <div class="card">
        <div class="row" style={{ "justify-content": "space-between", "flex-wrap": "nowrap" }}>
          <div style={{ "min-width": 0 }}>
            <b style={{ "font-size": "14px" }}>Summarize automatically</b>
            <div class="muted" style={{ "font-size": "13px" }}>
              {strategy() === "trim"
                ? "Only if trimming isn't enough. Then the summary is written without a model call."
                : "Once the conversation is full enough, summarize it before the next turn."}
            </div>
          </div>
          <Switch label="Summarize automatically" on={c().auto} onChange={(on) => void set({ auto: on })} />
        </div>
        <div class="grid2" style={{ "margin-top": "12px" }}>
          <div class="field">
            <label>When</label>
            <div class="row" style={{ gap: "6px", "font-size": "14px", "flex-wrap": "nowrap" }}>
              <span class="muted">at</span>
              <input
                class="input"
                type="number"
                min="50"
                max="99"
                step="1"
                style={{ width: "72px" }}
                disabled={!c().auto}
                value={percent()}
                onInput={(e) => setPercent(e.currentTarget.value)}
                onChange={commitPercent}
                onBlur={commitPercent}
              />
              <span class="muted">% of the model's context</span>
            </div>
          </div>
          <div class="field">
            <label>Summary model</label>
            {/* `selected` on each option, not only `value` on the select: the options are rebuilt
                whenever settings refresh, and a bare value would fall back to the first one. */}
            <select value={model()} onChange={(e) => chooseModel(e.currentTarget.value)}>
              <option value="" selected={!model()}>Automatic (cheapest: {autoName()})</option>
              <For each={models()}>
                {(m) => {
                  const r = rates(m.ref)
                  return (
                    <option value={m.ref} selected={isPick(m)}>
                      {hostingMark(m.hosting)} {m.endpointName} · {m.name}
                      {r?.ratesSource === "endpoint" && Number(r.rates?.input) > 0 ? ` — $${r.rates!.input}/M in` : ""}
                    </option>
                  )
                }}
              </For>
            </select>
          </div>
        </div>
        <p class="hint muted" style={{ "font-size": "12.5px", margin: "10px 0 0" }}>
          The chat keeps its full history; the model continues from the summary. Models with no known context size compact at 32k tokens. Type /compact to do
          it now.
        </p>
      </div>
    </>
  )
}

// ---------------------------------------------------------------------------------------------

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
            <button class="btn" onClick={() => setEditing({ type: "gitea", baseURL: "" })}>Add Gitea (Umbrel)</button>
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
                  <option value="gitea">Gitea (Umbrel)</option>
                  <option value="generic">Generic HTTPS</option>
                </select>
              </div>
              <div class="field">
                <label>Base URL</label>
                <input value={r().baseURL ?? ""} disabled={r().type === "github"} placeholder={r().type === "gitea" ? "http://gitea_server_1:3000" : "https://git.example.com"} onInput={(e) => setEditing({ ...r(), baseURL: e.currentTarget.value })} />
                <Show when={r().type === "gitea"}><span class="hint">The Gitea container's name on Umbrel's network, or http://umbrel.local:&lt;port&gt;.</span></Show>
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
  { id: "off", label: "Off", desc: "No public web: your model endpoints, git hosts, the local services below and other apps on this Umbrel (by container name) stay reachable, plus hosts packs keep." },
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
        Services on your network by host and port, for those that aren't an Umbrel container (e.g. 192.168.1.20:8080). Reachable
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

/** Umbrel apps talk container to container on the container's port; Kiwix's is 8080. */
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
        The Kiwix server on this Umbrel, for the /kiwix and /wiki skills. Lookups read its English Wikipedia book, offline.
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
          <input value={publicUrl()} placeholder="http://umbrel.local:8080" onInput={(e) => setPublicUrl(e.currentTarget.value)} />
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
  const snippet = () =>
    `services:\n  server:\n    mem_limit: ${s().resources.memory}\n    cpus: ${s().resources.cpus}\n    pids_limit: ${s().resources.pids}`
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
              <tr><td>Processes</td><td class="num">{s().resources.pids}</td></tr>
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
              On Umbrel the limits come from the app's docker-compose.yml and can't be changed from here. To change them, add this to
              the app's docker-compose.yml under the server service (it is replaced when the app updates), then restart the app:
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
/** The parts of an input breakdown, in the order they are drawn. */
const BREAKDOWN_PARTS: { key: keyof InputBreakdown; label: string; color: string; hint: string }[] = [
  { key: "fixed", label: "Fixed text", color: "var(--text-muted)", hint: "System prompt and tool schemas, sent with every step" },
  { key: "conversation", label: "Conversation", color: "var(--clank-blue)", hint: "Your messages and the agent's own words and tool calls" },
  { key: "reasoning", label: "Earlier reasoning", color: "var(--remote)", hint: "Reasoning from earlier steps sent back (efficiency mode shortens it)" },
  { key: "toolResults", label: "Tool results", color: "var(--accent)", hint: "What file reads, searches and commands returned" },
]

/** Where input tokens went, as one stacked bar and a legend. */
function BreakdownBar(props: { title: string; b: InputBreakdown }) {
  const total = () => BREAKDOWN_PARTS.reduce((n, p) => n + (props.b[p.key] ?? 0), 0) || 1
  return (
    <div style={{ margin: "10px 0 0" }}>
      <div class="muted" style={{ "font-size": "12.5px", "margin-bottom": "4px" }}>{props.title}: where the input went</div>
      <div style={{ display: "flex", height: "10px", "border-radius": "4px", overflow: "hidden", background: "var(--divider)" }}>
        <For each={BREAKDOWN_PARTS}>
          {(p) => <div title={`${p.label}: ${formatTokens(props.b[p.key] ?? 0)}`} style={{ width: `${((props.b[p.key] ?? 0) / total()) * 100}%`, background: p.color }} />}
        </For>
      </div>
      <div class="row" style={{ gap: "12px", "flex-wrap": "wrap", "font-size": "12.5px", "margin-top": "4px" }}>
        <For each={BREAKDOWN_PARTS}>
          {(p) => (
            <span title={p.hint}>
              <span aria-hidden="true" style={{ display: "inline-block", width: "8px", height: "8px", "border-radius": "2px", background: p.color, "margin-right": "4px" }} />
              {p.label} {formatTokens(props.b[p.key] ?? 0)} ({Math.round(((props.b[p.key] ?? 0) / total()) * 100)}%)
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
              <h4>This week by endpoint and role</h4>
              <For each={t().calls}>{(row) => <div class="field">
                <b>{row.model || "Unknown model"} · {row.providerID} · {row.role}</b>
                <Show when={row.session}><span class="hint">Session {row.session}</span></Show>
                <Show when={row.elapsed > 0}><span class="hint">{(1000 * row.output / row.elapsed).toFixed(1)} output tok/s including processing
                  {row.timed && row.firstToken !== undefined ? " · " + Math.round(row.firstToken / row.timed) + " ms to first token" : row.firstByte !== undefined ? " · " + Math.round(row.firstByte / row.requests) + " ms to first byte" : ""}</span></Show>
                <span class="hint">{formatTokens(row.input)} in · {formatTokens(row.output)} out · {row.requests} calls
                  {row.estimatedUSD !== undefined ? " · estimated input savings $" + row.estimatedUSD.toFixed(5) : ""}
                  {row.cost !== undefined ? " · reported $" + row.cost.toFixed(5) : ""}
                  {row.role === "compactor" ? " · " + row.elapsed + " ms running · " + row.queue + " ms queued" :
                    " · estimated " + formatTokens(row.avoided) + " input saved after trimming (" + Math.round(100 * row.avoided / Math.max(1, row.input + row.avoided)) + "%) · " + row.wait + " ms waiting"}
                </span>
              </div>}</For>
              <span class="hint">All remote input including helpers · {formatTokens(t().remoteInputIncludingHelpers ?? t().week.input)}. Compactor usage is separate from the primary remote allowance. {t().lastRemote?.savings?.reason}</span>
            </Show>
            <Show when={t().lastRemote?.breakdown}>
              {(b) => <BreakdownBar title={`Last call (${t().lastRemote!.model ?? t().lastRemote!.providerID})`} b={b()} />}
            </Show>
            <Show when={t().week.breakdown}>{(b) => <BreakdownBar title="This week" b={b()} />}</Show>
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
