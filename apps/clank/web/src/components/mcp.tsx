// Settings → Tools: MCP servers for the agent, from clank's catalog or added by hand.
import { createSignal, For, Show } from "solid-js"
import { app, errorText } from "../lib/state"
import { gateway, type ImportPreview, type Mcp, type McpCatalogItem, type McpEntry } from "../lib/api"
import { confirm } from "./ui"

const AGENT_LABEL: Record<string, string> = { build: "Build", plan: "Plan", chat: "Chat" }

/** Splits a command line like a shell would (quotes, no expansion). */
export function splitCommand(line: string): string[] {
  const out: string[] = []
  let cur = ""
  let quote: string | undefined
  let had = false
  for (const ch of line) {
    if (quote) {
      if (ch === quote) quote = undefined
      else cur += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
      had = true
    } else if (/\s/.test(ch)) {
      if (cur || had) out.push(cur)
      cur = ""
      had = false
    } else cur += ch
  }
  if (cur || had) out.push(cur)
  return out
}

function AgentBoxes(props: { value: string[]; onChange: (v: string[]) => void }) {
  return (
    <div class="row" style={{ gap: "12px", "font-size": "13px" }}>
      <span class="muted">Agents:</span>
      <For each={Object.keys(AGENT_LABEL)}>
        {(a) => (
          <label class="row" style={{ gap: "4px" }}>
            <input type="checkbox" checked={props.value.includes(a)} onChange={(e) => props.onChange(e.currentTarget.checked ? [...props.value, a] : props.value.filter((x) => x !== a))} />
            {AGENT_LABEL[a]}
          </label>
        )}
      </For>
    </div>
  )
}

function SecretFields(props: { names: string[]; saved?: Record<string, boolean>; values: Record<string, string>; onChange: (v: Record<string, string>) => void }) {
  return (
    <For each={props.names}>
      {(n) => (
        <div class="field">
          <label class="mono" style={{ "font-size": "12.5px" }}>{n} {props.saved?.[n] ? "(saved; leave empty to keep)" : ""}</label>
          <input type="password" autocomplete="off" value={props.values[n] ?? ""} onInput={(e) => props.onChange({ ...props.values, [n]: e.currentTarget.value })} />
        </div>
      )}
    </For>
  )
}

function ProtocolField(props: { value: string; onChange: (v: string) => void }) {
  return (
    <div class="field">
      <label>Protocol</label>
      <select value={props.value} onChange={(e) => props.onChange(e.currentTarget.value)}>
        <option value="auto">Auto (try 2026-07-28, fall back to legacy)</option>
        <option value="2026-07-28">2026-07-28 only</option>
        <option value="legacy">Legacy (initialize handshake)</option>
      </select>
      <span class="hint">Change this if the server fails with a protocol or handshake error.</span>
    </div>
  )
}

/**
 * Sign in to a remote MCP server with OAuth. The gateway does the exchange and keeps the tokens; the
 * popup opens the provider's page and comes back to /clank/oauth/callback, which tells us here.
 */
function SignIn(props: { s: McpEntry; onChange: (m: Mcp) => void; reload: () => Promise<void> }) {
  const [busy, setBusy] = createSignal(false)
  const [needsClient, setNeedsClient] = createSignal<string>()
  const [clientId, setClientId] = createSignal("")
  const [clientSecret, setClientSecret] = createSignal("")
  const o = () => props.s.oauth
  async function signIn() {
    // Opened at once, on the click, so the browser doesn't block it; pointed at the provider next.
    const popup = window.open("about:blank", "clank-mcp-oauth", "popup,width=560,height=720")
    setBusy(true)
    try {
      const { url } = await gateway.mcpSignIn(props.s.id, clientId() ? { clientId: clientId(), clientSecret: clientSecret() } : {})
      setNeedsClient()
      if (!popup) {
        window.location.assign(url)
        return
      }
      popup.location.href = url
      const done = (e: MessageEvent) => {
        if (e.origin !== window.location.origin || e.data?.type !== "clank-mcp-oauth") return
        window.removeEventListener("message", done)
        setBusy(false)
        if (e.data.ok) app.toast(`Signed in to ${props.s.title}`)
        else app.toast(e.data.error || "Sign-in failed", true)
        void props.reload()
      }
      window.addEventListener("message", done)
      // A popup closed without finishing: stop waiting.
      const timer = setInterval(() => {
        if (!popup.closed) return
        clearInterval(timer)
        setTimeout(() => {
          window.removeEventListener("message", done)
          setBusy(false)
          void props.reload()
        }, 500)
      }, 700)
    } catch (e: any) {
      popup?.close()
      setBusy(false)
      // The provider doesn't let apps register themselves: a client ID is needed.
      if (e?.status === 409) setNeedsClient(errorText(e))
      else app.toast(errorText(e), true)
    }
  }
  async function signOut() {
    if (!(await confirm({ title: `Sign out of ${props.s.title}?`, body: "clank forgets its tokens. To revoke its access completely, also remove clank in the provider's settings.", ok: "Sign out" }))) return
    try {
      props.onChange(await gateway.mcpSignOut(props.s.id))
    } catch (e) {
      app.toast(errorText(e), true)
    }
  }
  return (
    <div style={{ "margin-top": "6px", "font-size": "13px" }}>
      <Show
        when={o()?.connected}
        fallback={
          <div class="row" style={{ gap: "8px" }}>
            <button class="btn small primary" disabled={busy()} onClick={() => void signIn()}>{busy() ? "Waiting for sign-in…" : "Sign in"}</button>
            <span class="muted">{o()?.error ?? (props.s.auth === "oauth" ? "Needs you to sign in." : "If the server asks for OAuth sign-in.")}</span>
          </div>
        }
      >
        <div class="row" style={{ gap: "8px" }}>
          <span>Signed in{o()!.issuer ? ` with ${new URL(o()!.issuer!).host}` : ""}{o()!.since ? `, ${new Date(o()!.since!).toLocaleDateString()}` : ""}.</span>
          <Show when={o()!.error}><span style={{ color: "var(--danger)" }}>{o()!.error}</span></Show>
          <button class="btn small" onClick={() => void signOut()}>Sign out</button>
        </div>
      </Show>
      <Show when={needsClient()}>
        <div class="card" style={{ "margin-top": "6px" }}>
          <p style={{ margin: "0 0 6px" }}>{needsClient()}</p>
          <div class="grid2">
            <div class="field"><label>Client ID</label><input class="mono" value={clientId()} onInput={(e) => setClientId(e.currentTarget.value)} /></div>
            <div class="field"><label>Client secret (if it has one)</label><input type="password" autocomplete="off" value={clientSecret()} onInput={(e) => setClientSecret(e.currentTarget.value)} /></div>
          </div>
          <div class="row" style={{ "justify-content": "flex-end" }}>
            <button class="btn small primary" disabled={!clientId() || busy()} onClick={() => void signIn()}>Sign in</button>
          </div>
        </div>
      </Show>
    </div>
  )
}

function ServerRow(props: { s: McpEntry; onChange: (m: Mcp) => void; reload: () => Promise<void> }) {
  const [agents, setAgents] = createSignal(props.s.agents)
  const [secrets, setSecrets] = createSignal<Record<string, string>>({})
  const [open, setOpen] = createSignal(false)
  const [protocol, setProtocol] = createSignal(props.s.protocol ?? "auto")
  const update = async (patch: Record<string, unknown>) => {
    try {
      props.onChange(await gateway.updateMcp(props.s.id, { ...(props.s.catalog ? { catalog: props.s.catalog } : { type: props.s.type, command: props.s.command, url: props.s.url, environment: props.s.environment, secretNames: props.s.secrets }), agents: agents(), protocol: protocol(), enabled: props.s.enabled, ...patch }))
      setSecrets({})
    } catch (e) {
      app.toast(errorText(e), true)
    }
  }
  const status = () => props.s.status ?? "unknown"
  return (
    <div class="card">
      <div class="row" style={{ "justify-content": "space-between", "flex-wrap": "nowrap" }}>
        <div style={{ "min-width": 0 }}>
          <span class={`mcp-dot ${status()}`} title={status()} /> <b>{props.s.title}</b> <span class="muted mono" style={{ "font-size": "12px" }}>{props.s.id}</span>
          <div class="muted mono" style={{ "font-size": "12px", "margin-top": "2px", overflow: "hidden", "text-overflow": "ellipsis", "white-space": "nowrap" }}>
            {props.s.type === "local" ? props.s.command?.join(" ") : props.s.url}
          </div>
          <div class="muted" style={{ "font-size": "12.5px" }}>
            {status()}
            {props.s.error ? `: ${props.s.error}` : ""}
            {props.s.runsIn === "mcp" ? " · runs in its own container, with its secrets" : props.s.runsIn === "gateway" ? " · through clank's gateway, which adds its secrets" : ""}
          </div>
          <Show when={props.s.type === "remote" && props.s.oauth}>
            <SignIn s={props.s} onChange={props.onChange} reload={props.reload} />
          </Show>
        </div>
        <div class="row" style={{ gap: "6px", "flex-wrap": "nowrap" }}>
          <button class="btn small" onClick={() => setOpen(!open())}>{open() ? "Close" : "Edit"}</button>
          <button class="btn small" onClick={() => void update({ enabled: !props.s.enabled })}>{props.s.enabled ? "Disable" : "Enable"}</button>
          <button
            class="btn small danger"
            onClick={async () => {
              if (!(await confirm({ title: `Remove ${props.s.title}?`, body: "Its entry in opencode.json and its saved secrets are deleted.", ok: "Remove", danger: true }))) return
              try {
                props.onChange(await gateway.removeMcp(props.s.id))
              } catch (e) {
                app.toast(errorText(e), true)
              }
            }}
          >
            Remove
          </button>
        </div>
      </div>
      <Show when={open()}>
        <div style={{ "margin-top": "8px" }}>
          <AgentBoxes value={agents()} onChange={setAgents} />
          <SecretFields names={props.s.secrets} saved={props.s.hasSecret} values={secrets()} onChange={setSecrets} />
          <ProtocolField value={protocol()} onChange={setProtocol} />
          <div class="row" style={{ "justify-content": "flex-end", "margin-top": "6px" }}>
            <button class="btn small primary" onClick={() => void update({ secretValues: secrets() })}>Save</button>
          </div>
        </div>
      </Show>
    </div>
  )
}

function CatalogCard(props: { c: McpCatalogItem; onChange: (m: Mcp) => void }) {
  const [agents, setAgents] = createSignal(props.c.agents)
  const [secrets, setSecrets] = createSignal<Record<string, string>>({})
  const names = () => props.c.secrets.map((s) => (typeof s === "string" ? s : s.name))
  return (
    <div class="card">
      <div class="row" style={{ "justify-content": "space-between", "flex-wrap": "nowrap", "align-items": "flex-start" }}>
        <div>
          <b>{props.c.title}</b>
          <div class="muted" style={{ "font-size": "13px" }}>{props.c.description}</div>
          <div class="muted" style={{ "font-size": "12px", "margin-top": "4px" }}>
            {props.c.packs.length ? `Needs the ${props.c.packs.join(", ")} pack. ` : ""}
            {props.c.needsInternet ? "Needs internet on. " : ""}
            {props.c.auth === "oauth" ? `Sign in with your ${props.c.title} account after adding it; clank keeps the tokens, the agent never sees them. ` : ""}
            {props.c.egress.length ? `First start downloads it from ${props.c.egress.join(", ")} (Registries only is enough).` : ""}
          </div>
        </div>
        <button
          class="btn small primary"
          disabled={props.c.added}
          onClick={async () => {
            try {
              props.onChange(await gateway.addMcp({ catalog: props.c.id, agents: agents(), secretValues: secrets() }))
            } catch (e) {
              app.toast(errorText(e), true)
            }
          }}
        >
          {props.c.added ? "Added" : "Add"}
        </button>
      </div>
      <Show when={!props.c.added}>
        <div style={{ "margin-top": "6px" }}>
          <AgentBoxes value={agents()} onChange={setAgents} />
          <SecretFields names={names()} values={secrets()} onChange={setSecrets} />
        </div>
      </Show>
    </div>
  )
}

function CustomForm(props: { onChange: (m: Mcp) => void; onDone: () => void }) {
  const [id, setId] = createSignal("")
  const [type, setType] = createSignal<"local" | "remote">("local")
  const [command, setCommand] = createSignal("")
  const [url, setUrl] = createSignal("")
  const [env, setEnv] = createSignal("")
  const [secretNames, setSecretNames] = createSignal("")
  const [secrets, setSecrets] = createSignal<Record<string, string>>({})
  const [agents, setAgents] = createSignal(["build", "plan"])
  const [protocol, setProtocol] = createSignal("auto")
  const names = () => secretNames().split(/[\s,]+/).filter(Boolean)
  async function save() {
    try {
      const environment = Object.fromEntries(
        env()
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean)
          .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
      )
      props.onChange(await gateway.addMcp({ id: id(), type: type(), command: splitCommand(command()), url: url(), environment, secretNames: names(), secretValues: secrets(), agents: agents(), protocol: protocol() }))
      props.onDone()
    } catch (e) {
      app.toast(errorText(e), true)
    }
  }
  return (
    <div class="card">
      <div class="grid2">
        <div class="field"><label>Name</label><input value={id()} placeholder="my_tools" onInput={(e) => setId(e.currentTarget.value)} /></div>
        <div class="field">
          <label>Type</label>
          <select value={type()} onChange={(e) => setType(e.currentTarget.value as "local" | "remote")}>
            <option value="local">Local (a command in the agent's container)</option>
            <option value="remote">Remote (an HTTP URL)</option>
          </select>
        </div>
      </div>
      <Show when={type() === "local"} fallback={<div class="field"><label>URL</label><input value={url()} placeholder="https://mcp.example.com/mcp" onInput={(e) => setUrl(e.currentTarget.value)} /><span class="hint">Its host becomes reachable from the sandbox while this entry exists.</span></div>}>
        <div class="field"><label>Command</label><input class="mono" value={command()} placeholder="npx -y @scope/server@1.2.3 --flag" onInput={(e) => setCommand(e.currentTarget.value)} /></div>
        <div class="field"><label>Environment (KEY=value per line)</label><textarea rows={2} class="mono" value={env()} onInput={(e) => setEnv(e.currentTarget.value)} /></div>
      </Show>
      <div class="field">
        <label>Secret names (comma-separated){type() === "remote" ? ", sent as headers" : ", set as environment variables"}</label>
        <input class="mono" value={secretNames()} placeholder={type() === "remote" ? "AUTHORIZATION" : "API_KEY"} onInput={(e) => setSecretNames(e.currentTarget.value)} />
      </div>
      <SecretFields names={names()} values={secrets()} onChange={setSecrets} />
      <AgentBoxes value={agents()} onChange={setAgents} />
      <ProtocolField value={protocol()} onChange={setProtocol} />
      <div class="row" style={{ "justify-content": "flex-end", "margin-top": "8px" }}>
        <button class="btn" onClick={props.onDone}>Cancel</button>
        <button class="btn primary" onClick={() => void save()}>Add</button>
      </div>
    </div>
  )
}

/** Servers and permission rules from a Claude Code or Codex settings file: paste or pick, look, add once. */
function ImportForm(props: { onChange: (m: Mcp) => void; onDone: () => void }) {
  const [text, setText] = createSignal("")
  const [preview, setPreview] = createSignal<ImportPreview>()
  const [picked, setPicked] = createSignal<string[]>([])
  const [rules, setRules] = createSignal(true)
  const [busy, setBusy] = createSignal(false)
  const edit = (value: string) => {
    setText(value)
    setPreview()
  }
  const run = async (work: () => Promise<void>) => {
    setBusy(true)
    try {
      await work()
    } catch (e) {
      app.toast(errorText(e), true)
    } finally {
      setBusy(false)
    }
  }
  const look = () =>
    run(async () => {
      const found = await gateway.previewImport(text())
      setPicked(found.servers.map((s) => s.id))
      setRules(found.rules.length > 0)
      setPreview(found)
    })
  const save = () =>
    run(async () => {
      const done = await gateway.saveImport({ text: text(), servers: picked(), rules: rules() })
      props.onChange(done.mcp)
      app.toast(`Added ${done.added.length} server${done.added.length === 1 ? "" : "s"} and ${done.rules} rule${done.rules === 1 ? "" : "s"}`)
      props.onDone()
    })
  const small = { "font-size": "12.5px" }
  return (
    <div class="card">
      <b>Import from Claude Code or Codex</b>
      <div class="field" style={{ "margin-top": "6px" }}>
        <label for="import-text">Settings file</label>
        <textarea id="import-text" rows={6} class="mono" spellcheck={false} value={text()} placeholder={'{ "mcpServers": { … } }'} onInput={(e) => edit(e.currentTarget.value)} />
        <input
          type="file"
          aria-label="Choose a settings file"
          accept=".json,.toml"
          onChange={async (e) => {
            const file = e.currentTarget.files?.[0]
            if (file) edit(await file.text())
          }}
        />
        <span class="hint">Claude Code's .mcp.json or settings.json, or Codex's config.toml. Nothing is saved until you have seen what it becomes.</span>
      </div>
      <Show when={preview()}>
        {(p) => (
          <>
            <Show when={p().servers.length}>
              <b style={{ "font-size": "13px" }}>MCP servers</b>
              <For each={p().servers}>
                {(s) => (
                  <label class="row" style={{ gap: "8px", "align-items": "flex-start", "flex-wrap": "nowrap", margin: "6px 0" }}>
                    <input type="checkbox" checked={picked().includes(s.id)} onChange={(e) => setPicked(e.currentTarget.checked ? [...picked(), s.id] : picked().filter((x) => x !== s.id))} />
                    <span style={{ "min-width": 0 }}>
                      <span class="mono">{s.id}</span> <span class="muted" style={small}>{s.enabled ? "" : "(disabled) "}for Build and Plan</span>
                      <div class="muted mono" style={{ ...small, "overflow-wrap": "anywhere" }}>{s.type === "local" ? s.command?.join(" ") : s.url}</div>
                      <Show when={Object.keys(s.environment).length}>
                        <div class="muted mono" style={{ ...small, "overflow-wrap": "anywhere" }}>{Object.entries(s.environment).map(([k, v]) => `${k}=${v}`).join("  ")}</div>
                      </Show>
                      <For each={s.secrets}>
                        {(x) => <div style={small}><span class="mono">{x.name}</span> <span class="muted">{x.hasValue ? "kept as a secret the agent can't read" : "has no value here: enter it with Edit after importing"}</span></div>}
                      </For>
                      <For each={s.notes}>{(n) => <div class="muted" style={small}>{n}</div>}</For>
                    </span>
                  </label>
                )}
              </For>
            </Show>
            <Show when={p().rules.length}>
              <label class="row" style={{ gap: "8px", "margin-top": "8px" }}>
                <input type="checkbox" checked={rules()} onChange={(e) => setRules(e.currentTarget.checked)} />
                <b style={{ "font-size": "13px" }}>Permission rules, in every repository</b>
              </label>
              <For each={p().rules}>
                {(r) => (
                  <div style={{ ...small, margin: "4px 0 4px 24px", "overflow-wrap": "anywhere" }}>
                    <span class="mono">{r.from}</span>
                    <div class="muted mono">{r.rules.map((x) => `${x.effect} ${x.action} ${x.resource}`).join(", ")}</div>
                    <Show when={r.note}><div class="muted">{r.note}</div></Show>
                  </div>
                )}
              </For>
            </Show>
            <Show when={p().skipped.length}>
              <b style={{ "font-size": "13px" }}>Not imported</b>
              <For each={p().skipped}>{(s) => <div style={{ ...small, margin: "4px 0", "overflow-wrap": "anywhere" }}><span class="mono">{s.name}</span> <span class="muted">{s.reason}</span></div>}</For>
            </Show>
          </>
        )}
      </Show>
      <div class="row" style={{ "justify-content": "flex-end", "margin-top": "8px" }}>
        <button class="btn" onClick={props.onDone}>Cancel</button>
        <Show when={preview()} fallback={<button class="btn primary" disabled={!text().trim() || busy()} onClick={() => void look()}>Preview</button>}>
          <button class="btn primary" disabled={busy() || (!picked().length && !rules())} onClick={() => void save()}>Import</button>
        </Show>
      </div>
    </div>
  )
}

export function ToolsPage() {
  const [data, setData] = createSignal<Mcp>()
  const [custom, setCustom] = createSignal(false)
  const [importing, setImporting] = createSignal(false)
  const load = () => gateway.mcp().then(setData, (e) => app.toast(errorText(e), true)) as Promise<void>
  void load()
  return (
    <>
      <h3>Tools</h3>
      <p class="lede">
        MCP servers give the agent more tools. Local ones run in the agent's container, as the agent does, except those that need secrets: they run in a
        container of their own that holds them. Remote ones are reached through clank's gateway, which adds their secrets and sign-in tokens. The agent can use
        these tools but can't read their secrets.
      </p>
      <Show when={data()?.servers.length}>
        <b style={{ "font-size": "14px" }}>Added</b>
        <For each={data()!.servers}>{(s) => <ServerRow s={s} onChange={setData} reload={load} />}</For>
        <div class="row" style={{ "justify-content": "flex-end", "margin-bottom": "10px" }}>
          <button class="btn small" onClick={() => void load()}>Refresh status</button>
        </div>
      </Show>
      <b style={{ "font-size": "14px" }}>Catalog</b>
      <For each={data()?.catalog ?? []}>{(c) => <CatalogCard c={c} onChange={setData} />}</For>
      <Show when={custom()} fallback={<button class="btn" onClick={() => setCustom(true)}>Add custom</button>}>
        <CustomForm onChange={setData} onDone={() => setCustom(false)} />
      </Show>{" "}
      <Show when={importing()} fallback={<button class="btn" onClick={() => setImporting(true)}>Import from Claude Code or Codex</button>}>
        <ImportForm onChange={setData} onDone={() => setImporting(false)} />
      </Show>
    </>
  )
}
