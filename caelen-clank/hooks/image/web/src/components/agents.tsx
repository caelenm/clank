// Settings → Agents (subagents and the live panel) and Settings → Search.
import { createSignal, For, Show } from "solid-js"
import { app, errorText } from "../lib/state"
import { hostingMark } from "../lib/hosting"
import { gateway, type Settings } from "../lib/api"
import { Switch } from "./ui"

function Row(props: { title: string; desc: string; children: any }) {
  return (
    <div class="row" style={{ "justify-content": "space-between", "flex-wrap": "nowrap", "margin-top": "10px" }}>
      <div style={{ flex: 1, "min-width": 0 }}>
        <b style={{ "font-size": "14px" }}>{props.title}</b>
        <div class="muted" style={{ "font-size": "13px" }}>{props.desc}</div>
      </div>
      {props.children}
    </div>
  )
}

async function save(fn: () => Promise<Settings>, done?: string) {
  try {
    app.setSettings(await fn())
    if (done) app.toast(done)
  } catch (e) {
    app.toast(errorText(e), true)
  }
}

export function AgentsPage() {
  const s = () => app.settings()!
  const sub = () => s().subagents ?? { enabled: false, max: 4, model: "" }
  // Every endpoint's models (the shared list); a bare id saved before is the first endpoint's.
  const models = () => app.endpointModels()
  const picked = (m: { ref: string; id: string; providerID: string }) => m.ref === sub().model || (m.providerID === s().providerID && m.id === sub().model)
  return (
    <>
      <h3>Agents</h3>
      <div class="card">
        <Row title="Subagents" desc="Let the agent hand parts of a task to helper agents (General, Explore) that run in parallel and report back. Each runs a full model turn, so they use more tokens and more of your endpoint at once.">
          <Switch label="Subagents" on={sub().enabled} onChange={(on) => void save(() => gateway.setSubagents({ enabled: on }), on ? "Subagents on" : "Subagents off")} />
        </Row>
        <div class="field">
          <label>Reviewer</label>
          <select onChange={e => void save(() => gateway.setSubagents({ reviewer: e.currentTarget.value }))}>
            <option value="">Prepare a review in the current conversation</option>
            <For each={models()}>{m => <option value={m.ref} selected={m.ref === s().subagents?.reviewer}>{hostingMark(m.hosting)} {m.endpointName} · {m.name}</option>}</For>
          </select>
          <span class="hint">Use /review to open a separate read-only Plan session in the same directory. The reviewer can read repository files.</span>
        </div>
        <Show when={sub().enabled}>
          <div class="field">
            <label>Explore model</label>
            <select onChange={e => void save(() => gateway.setSubagents({ explore: e.currentTarget.value }))}>
              <option value="">Use reader if configured, otherwise subagent model</option>
              <For each={models()}>{m => <option value={m.ref} selected={m.ref === s().subagents?.explore}>{hostingMark(m.hosting)} {m.endpointName} · {m.name}</option>}</For>
            </select>
          </div>
          <div class="grid2" style={{ "margin-top": "10px" }}>
            <div class="field">
              <label>At most at once (per session)</label>
              <select value={String(sub().max)} onChange={(e) => void save(() => gateway.setSubagents({ max: Number(e.currentTarget.value) }))}>
                <For each={[1, 2, 3, 4, 5, 6, 7, 8]}>{(n) => <option value={String(n)}>{n}</option>}</For>
              </select>
              <span class="hint">A local model serves one request at a time unless it is set up for more; keep this at what it can run in parallel.</span>
            </div>
            <div class="field">
              <label>Subagent model</label>
              <select value={sub().model} onChange={(e) => void save(() => gateway.setSubagents({ model: e.currentTarget.value }))}>
                <option value="" selected={!sub().model}>Same as the session</option>
                <For each={models()}>{(m) => <option value={m.ref} selected={picked(m)}>{hostingMark(m.hosting)} {m.endpointName} · {m.name}</option>}</For>
              </select>
              <span class="hint">A smaller, faster model often does well for searching and reading.</span>
            </div>
          </div>
        </Show>
      </div>
      <div class="card">
        <Row title="Watch the agent work" desc="A panel beside the chat that follows what the agent does: the browser it drives, the files it reads and edits, and the commands it runs.">
          <Switch label="Watch the agent work" on={s().ui?.sidePanel ?? true} onChange={(on) => void save(() => gateway.setUi({ sidePanel: on }))} />
        </Row>
      </div>
    </>
  )
}

export function SearchPage() {
  const s = () => app.settings()!
  const search = () => s().search ?? { provider: "builtin", searxngURL: "http://searxng-web:8080" }
  const [url, setUrl] = createSignal(search().searxngURL)
  const [testing, setTesting] = createSignal(false)
  const [result, setResult] = createSignal<{ ok: boolean; text: string }>()
  async function test() {
    setTesting(true)
    setResult(undefined)
    try {
      const r = await gateway.testSearch(url().trim())
      setResult({ ok: true, text: `SearXNG answered with ${r.results} result(s).` })
      return true
    } catch (e) {
      setResult({ ok: false, text: errorText(e) })
      return false
    } finally {
      setTesting(false)
    }
  }
  /** A changed URL is saved as soon as you leave the field (and used, when SearXNG is picked), then tested. */
  async function commitUrl() {
    const next = url().trim()
    if (next === search().searxngURL) return
    if (!next && search().provider === "searxng") return setUrl(search().searxngURL)
    await save(() => gateway.setSearch({ ...(search().provider === "searxng" ? { provider: "searxng" } : {}), searxngURL: next }))
    if (next) void test()
  }
  return (
    <>
      <h3>Search</h3>
      <p class="lede">How the agent searches the web, in Chat (the Search button under the message box) and in Code.</p>
      <div class="card">
        <label class="radio-row">
          <input type="radio" name="search" checked={search().provider === "builtin"} onChange={() => void save(() => gateway.setSearch({ provider: "builtin" }))} />
          <div>
            <b>Built-in</b>
            <div class="muted" style={{ "font-size": "13px" }}>opencode's own web search. Works when Internet is on (Settings → Internet & sandbox).</div>
          </div>
        </label>
        <label class="radio-row">
          <input type="radio" name="search" checked={search().provider === "searxng"} onChange={() => void save(() => gateway.setSearch({ provider: "searxng", searxngURL: url().trim() }))} />
          <div>
            <b>Your SearXNG</b>
            <div class="muted" style={{ "font-size": "13px" }}>Private search through your own instance. Its host is always reachable from the sandbox, so search works with Internet off; reading the pages it finds still needs Internet on.</div>
          </div>
        </label>
        <div class="field" style={{ "margin-top": "8px" }}>
          <label>SearXNG URL</label>
          <div class="row">
            <input
              class="mono"
              style={{ flex: 1, width: "auto" }}
              placeholder="http://searxng-web:8080"
              value={url()}
              onInput={(e) => setUrl(e.currentTarget.value)}
              onBlur={() => void commitUrl()}
              onKeyDown={(e) => e.key === "Enter" && void commitUrl()}
            />
            <button class="btn" disabled={testing() || !url().trim()} onClick={() => void test()}>{testing() ? "Testing…" : "Test"}</button>
          </div>
          <span class="hint">
            A SearXNG container named searxng-web on clank's Docker network (http://searxng-web:8080) is found and used by itself until you pick a search here. Changes save when you leave the field. JSON
            results must be on: add json under search.formats in its settings.yml.
          </span>
        </div>
        <Show when={result()}>
          <div class={`notice ${result()!.ok ? "" : "err"}`}>{result()!.text}</div>
        </Show>
      </div>
    </>
  )
}
