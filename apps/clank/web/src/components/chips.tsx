// The row under the composer: Environment ("Container", internet on/off), Repo, Branch, Model,
// Effort, Mode. Before a session starts they pick what the next session uses; inside a session
// they act on that session.
import { createMemo, createResource, createSignal, For, Show } from "solid-js"
import type { ModelInfo } from "@opencode/client"
import { app, errorText, WORKSPACE, type Mode } from "../lib/state"
import { gateway, opencode, type Branches, type RemoteRepo } from "../lib/api"
import { relativeTime, repoName } from "../lib/format"
import { Icon } from "./icons"
import { ask, confirm, Menu, Modal } from "./ui"
import { openSettings } from "./settings"

const MODE_LABEL: Record<Mode, string> = { build: "Build", plan: "Plan", auto: "Auto" }
const MODE_DESC: Record<Mode, string> = { build: "asks before risky steps", plan: "read-only planning", auto: "approves anything not denied" }
const ALL_MODES: Mode[] = ["build", "plan", "auto"]

export async function toggleInternet() {
  const s = app.settings()
  if (!s) return
  const on = !s.internet
  const ok = await confirm({
    title: on ? "Turn internet on?" : "Turn internet off?",
    body: on
      ? "Commands the agent runs will be able to reach any public website on ports 80 and 443 (package registries, APIs, downloads). Your LAN, the Umbrel and other apps stay closed."
      : "The agent will reach only the model endpoint and your git hosts.",
    ok: on ? "Turn on" : "Turn off",
  })
  if (!ok) return
  try {
    app.setSettings(await gateway.setInternet(on))
    app.toast(on ? "Internet on" : "Internet off")
  } catch (e) {
    app.toast(errorText(e), true)
  }
}

export function Chips(props: { sessionID?: string; chat?: boolean }) {
  const [menu, setMenu] = createSignal<{ kind: string; anchor: HTMLElement }>()
  const [modelQuery, setModelQuery] = createSignal("")
  const filteredModels = createMemo(() => {
    const q = modelQuery().trim().toLowerCase()
    if (!q) return app.models()
    return app.models().filter(m =>
      [m.id, m.name, app.endpointModel(m.providerID, m.id)?.endpointName].some(value => value?.toLowerCase().includes(q)),
    )
  })
  const [picker, setPicker] = createSignal(false)
  const session = () => (props.sessionID ? app.data.session.get(props.sessionID) : undefined)
  const dir = () => session()?.location.directory ?? app.prefs.dir ?? WORKSPACE
  const isRepo = () => dir() !== (app.settings()?.workspace ?? WORKSPACE)
  const open = (kind: string) => (e: MouseEvent) => {
    if (menu()?.kind === kind) return close()
    setMenu({ kind, anchor: e.currentTarget as HTMLElement })
    if (kind === "branch") void refetchBranches()
  }
  const close = () => {
    setMenu(undefined)
    setModelQuery("")
  }

  // ---- branch
  const [branches, { refetch: refetchBranches, mutate: setBranches }] = createResource(
    () => (isRepo() ? dir() : undefined),
    (d) => gateway.branches(d).catch(() => undefined),
  )
  const branchName = () => branches()?.current ?? app.repos().find((r) => r.dir === dir())?.branch

  // ---- model, effort, mode
  const currentModel = createMemo<ModelInfo | undefined>(() => {
    const ref = (session() as any)?.model as { id: string; providerID: string } | undefined
    // A model whose endpoint was deleted still names the session's model, marked as removed.
    if (ref) return app.models().find((m) => m.id === ref.id && m.providerID === ref.providerID) ?? ({ id: ref.id, providerID: ref.providerID, name: app.endpointModel(ref.providerID, ref.id) ? ref.id : `${ref.id} (removed)` } as ModelInfo)
    return app.selectedModel()
  })
  const variant = () => ((session() as any)?.model?.variant as string | undefined) ?? app.prefs.variant
  const variants = () => ((currentModel() as any)?.variants ?? []) as { id: string }[]
  const mode = (): Mode => {
    const s = session() as any
    if (!s) return app.prefs.mode
    if (s.metadata?.clankMode === "auto") return "auto"
    return s.agent === "plan" ? "plan" : "build"
  }
  /** Modes Settings allows for a model; empty or missing means all three. */
  const modesFor = (m?: ModelInfo): Mode[] => {
    const st = app.settings()
    if (!m || !st) return ALL_MODES
    const e = (st.endpoints ?? []).find((x) => x.providerID === m.providerID)
    const configured = e?.models.find((x) => x.id === m.id)?.modes
    return configured?.length ? configured : ALL_MODES
  }
  const allowed = () => modesFor(currentModel())
  const restricted = () => allowed().length < ALL_MODES.length

  async function chooseModel(m: ModelInfo) {
    close()
    const previous = currentModel()
    const endpoints = app.settings()?.endpoints ?? []
    const from = endpoints.find(e => e.providerID === previous?.providerID)
    const to = endpoints.find(e => e.providerID === m.providerID)
    if (previous && from?.hosting === "self" && to?.hosting === "self" && previous.id !== m.id) {
      const device = (e: typeof from) => e.deviceGroup || new URL(e.baseURL).hostname
      if (device(from) === device(to) && !await confirm({ title: "Switch local model?",
        body: "Loading " + m.id + " on this device may unload " + previous.id + ". The first response may take longer.", ok: "Switch" })) return
    }
    if (props.sessionID && from?.hosting === "self" && to?.hosting === "remote" &&
      !await confirm({ title: "Send this chat to a remote model?", body: "Continuing sends local history to " + to.baseURL + ". Remote summarization is blocked for mixed sessions.", ok: "Switch and share history" })) return
    const modes = modesFor(m)
    const nextMode = modes.includes(mode()) ? mode() : modes[0] ?? "plan"
    if (!props.sessionID) {
      app.setNextModel(`${m.providerID}/${m.id}`)
      return app.setPrefs({ variant: undefined, mode: nextMode })
    }
    void gateway.cancelCompaction(props.sessionID).catch(() => {})
    await opencode.session
      .switchModel({ sessionID: props.sessionID, model: { id: m.id, providerID: m.providerID } } as never)
      .catch((e: unknown) => app.toast(errorText(e), true))
    // Do not leave a session in a mode this model cannot use.
    if (nextMode !== mode()) {
      const s = session() as any
      const agent = nextMode === "plan" ? "plan" : "build"
      if (s?.agent !== agent) await opencode.session.switchAgent({ sessionID: props.sessionID, agent } as never).catch(() => {})
      // The gateway's record is what the auto-approver goes by (metadata is only for display).
      await gateway.setSessionMode(props.sessionID, nextMode).catch((e: unknown) => app.toast(errorText(e), true))
      await opencode.session.update({ sessionID: props.sessionID, metadata: { ...(s?.metadata ?? {}), clankMode: nextMode } } as never).catch(() => {})
    }
    void app.data.session.sync(props.sessionID)
  }
  async function chooseVariant(v: string | undefined) {
    close()
    const m = currentModel()
    if (!props.sessionID || !m) return app.setPrefs({ variant: v })
    await opencode.session
      .switchModel({ sessionID: props.sessionID, model: { id: m.id, providerID: m.providerID, ...(v ? { variant: v } : {}) } } as never)
      .catch((e: unknown) => app.toast(errorText(e), true))
    void app.data.session.sync(props.sessionID)
  }
  async function chooseMode(next: Mode) {
    close()
    if (!props.sessionID) return app.setPrefs({ mode: next })
    const s = session() as any
    try {
      const agent = next === "plan" ? "plan" : "build"
      if (s?.agent !== agent) await opencode.session.switchAgent({ sessionID: props.sessionID, agent } as never)
      await gateway.setSessionMode(props.sessionID, next)
      await opencode.session.update({ sessionID: props.sessionID, metadata: { ...(s?.metadata ?? {}), clankMode: next } } as never)
      void app.data.session.sync(props.sessionID)
    } catch (e) {
      app.toast(errorText(e), true)
    }
  }

  // ---- chat search: the chat agent searches; chat_offline doesn't
  const searchOn = () => (session() ? (session() as any).agent !== "chat_offline" : app.prefs.chatSearch)
  const searchNote = () => {
    const st = app.settings()
    if (st?.search?.provider === "searxng") return "Search with your SearXNG"
    return st?.internet ? "Search the web" : "Search the web (needs Internet on in Settings, or your SearXNG)"
  }
  const offline = () => Boolean(app.settings()?.offline)
  const offlineToast = () => app.toast("You are in offline mode", true)
  async function toggleSearch() {
    if (offline() && !app.settings()?.searchLocal) return offlineToast()
    const next = !searchOn()
    if (!props.sessionID) return app.setPrefs({ chatSearch: next })
    try {
      await opencode.session.switchAgent({ sessionID: props.sessionID, agent: next ? "chat" : "chat_offline" } as never)
      app.setPrefs({ chatSearch: next })
      void app.data.session.sync(props.sessionID)
    } catch (e) {
      app.toast(errorText(e), true)
    }
  }

  async function switchBranch(name: string, create = false) {
    close()
    const d = dir()
    let stash = false
    if (branches()?.dirty) {
      const ok = await confirm({
        title: "Uncommitted changes",
        body: `${branches()!.dirty} file(s) have changes that aren't committed. Stash them and switch to ${name}? (git stash keeps them; git stash pop brings them back.)`,
        ok: "Stash and switch",
      })
      if (!ok) return
      stash = true
    }
    try {
      const r = await gateway.checkout({ dir: d, branch: name, create, stash })
      setBranches(r.branches)
      void app.refreshRepos()
      app.toast(`On ${r.branches.current}`)
    } catch (e) {
      app.toast(errorText(e), true)
    }
  }

  return (
    <>
      {/* Two groups: what the left one holds scrolls sideways when there is no room, and Model,
          Effort and the mode never do, so Build/Plan/Auto stays on screen with the panel open and
          on a phone. */}
      <div class="chips">
        <div class="chips-scroll">
          <Show when={!props.chat}>
          <button class="chip" aria-expanded={menu()?.kind === "env"} onClick={open("env")} title="Where code runs">
            <Icon name="box" size={16} /> Container
            <Icon name="globe" size={14} class={`globe ${app.settings()?.internet ? "on" : ""}`} title={app.settings()?.internet ? "Internet on" : "Internet off"} />
          </button>
          <button class="chip" aria-expanded={menu()?.kind === "repo"} onClick={props.sessionID ? undefined : open("repo")} disabled={Boolean(props.sessionID)} style={props.sessionID ? { opacity: 1, cursor: "default" } : undefined} title={dir()}>
            <Icon name="repo" size={16} /> {isRepo() ? repoName(dir(), app.settings()?.workspace).split("/").at(-1) : "No repo"}
            <Show when={!props.sessionID}><Icon name="caret" class="caret" /></Show>
          </button>
          <Show when={isRepo()}>
            <button class="chip" aria-expanded={menu()?.kind === "branch"} onClick={open("branch")}>
              <Icon name="branch" size={16} /> {branchName() ?? "…"}
              <Show when={branches()?.local.find((b) => b.name === branches()?.current)}>
                {(b) => (
                  <Show when={b().ahead || b().behind}>
                    <span class="sub" style={{ "font-size": "12px" }}>{b().ahead ? `↑${b().ahead}` : ""}{b().behind ? `↓${b().behind}` : ""}</span>
                  </Show>
                )}
              </Show>
            </button>
          </Show>
          </Show>
          <Show when={props.chat}>
            <button class={`chip ${searchOn() ? "on" : ""} ${offline() && !app.settings()?.searchLocal ? "disabled-look" : ""}`} onClick={() => void toggleSearch()} title={`${searchNote()}: ${searchOn() ? "on" : "off"}`} aria-pressed={searchOn()}>
              <Icon name="search" size={15} /> Search
            </button>
          </Show>
        </div>
        <div class="chips-end">
          <button class="chip" aria-expanded={menu()?.kind === "model"} onClick={open("model")}>
            <Show when={currentModel() && app.endpointModel(currentModel()!.providerID, currentModel()!.id)}>
              {(em) => <span class={`hosting-dot ${em().hosting}`} title={em().hosting === "remote" ? `Remote: ${em().endpointName}` : `Self-hosted: ${em().endpointName}`} />}
            </Show>
            {currentModel()?.name ?? currentModel()?.id ?? "No model"}
          </button>
          <Show when={variants().length}>
            <button class="chip" aria-expanded={menu()?.kind === "effort"} onClick={open("effort")} title="Reasoning effort">
              <span class="sub">{variant() && variant() !== "default" ? variant()!.replace(/^\w/, (c) => c.toUpperCase()) : "Default"}</span>
            </button>
          </Show>
          <Show when={!props.chat}>
            <button class="chip" aria-expanded={menu()?.kind === "mode"} onClick={open("mode")} title={restricted() ? "Mode: some modes are off for this model" : "Mode: Build, Plan or Auto"}>{MODE_LABEL[mode()]}</button>
          </Show>
        </div>
      </div>

      <Show when={menu()}>
        {(m) => (
          <Menu anchor={m().anchor} onClose={close} align={["model", "effort", "mode"].includes(m().kind) ? "right" : "left"}>
            <Show when={m().kind === "env"}>
              <div class="menu-label">Environment</div>
              <div class="menu-item" style={{ cursor: "default" }}>
                <Icon name="box" /> Container
                <span class="r">{app.settings()?.resources.memory} RAM · {app.settings()?.resources.cpus} CPUs</span>
              </div>
              <button class="menu-item" onClick={() => { close(); void toggleInternet() }}>
                <Icon name="globe" class={`globe ${app.settings()?.internet ? "on" : ""}`} /> Internet
                <span class="r">{app.settings()?.offline ? "Fully offline" : app.settings()?.egress === "registries" ? "Registries only" : app.settings()?.internet ? "On" : "Off"}</span>
              </button>
              <Show when={app.settings()?.egress !== "registries"}>
                <button class="menu-item" onClick={async () => { close(); try { app.setSettings(await gateway.setEgress("registries")); app.toast("Registries only") } catch (e) { app.toast(errorText(e), true) } }}>
                  <Icon name="package" /> Registries only
                  <span class="r">PyPI, npm, crates…</span>
                </button>
              </Show>
              <div class="menu-label" style={{ "white-space": "normal" }}>
                Always reachable: {(app.settings()?.allowlist ?? []).map((a) => a.host).join(", ") || "nothing yet"}
              </div>
            </Show>
            <Show when={m().kind === "repo"}>
              <div class="menu-label">Repositories</div>
              <For each={app.repos()}>
                {(r) => (
                  <button class={`menu-item ${r.dir === dir() ? "sel" : ""}`} onClick={() => { close(); app.setPrefs({ dir: r.dir }) }}>
                    <Icon name="repo" /> {r.name}
                    <span class="r">{r.branch}</span>
                  </button>
                )}
              </For>
              <button class={`menu-item ${!isRepo() ? "sel" : ""}`} onClick={() => { close(); app.setPrefs({ dir: undefined }) }}>
                <Icon name="folder" /> No repo <span class="r">/workspace</span>
              </button>
              <div class="menu-sep" />
              <button class="menu-item" onClick={() => { close(); setPicker(true) }}>
                <Icon name="download" /> Clone from remote…
              </button>
            </Show>
            <Show when={m().kind === "branch"}>
              <BranchMenu branches={branches()} loading={branches.loading} onPick={(b) => switchBranch(b)} onCreate={async () => {
                close()
                const name = await ask(`New branch from ${branchName()}`)
                if (name?.trim()) void switchBranch(name.trim(), true)
              }} onFetch={async () => {
                try { setBranches((await gateway.fetchRemote(dir())).branches) } catch (e) { app.toast(errorText(e), true) }
              }} />
            </Show>
            <Show when={m().kind === "model"}>
              <div class="menu-label">Models</div>
              <Show when={app.models().length > 8}>
                <input class="search" aria-label="Filter models" placeholder="Find model or endpoint" autofocus
                  value={modelQuery()} onInput={e => setModelQuery(e.currentTarget.value)} />
              </Show>
              <For each={filteredModels()} fallback={<div class="menu-item muted">{app.models().length ? "No matching models" : "No models. Add an endpoint in Settings."}</div>}>
                {(model) => {
                  const em = () => app.endpointModel(model.providerID, model.id)
                  return (
                    <button class={`menu-item ${model.id === currentModel()?.id && model.providerID === currentModel()?.providerID ? "sel" : ""} ${em()?.blocked ? "disabled-look" : ""}`} onClick={() => (em()?.blocked ? app.toast("The network kill switch is on: only self-hosted endpoints can be used", true) : chooseModel(model))}>
                      <span class={`hosting-dot ${em()?.hosting ?? "self"}`} title={em()?.hosting === "remote" ? "Remote endpoint" : "Self-hosted endpoint"} />
                      {model.name ?? model.id}
                      <span class="r">{em()?.endpointName ?? model.id}</span>
                    </button>
                  )
                }}
              </For>
              <div class="menu-sep" />
              <button class="menu-item" onClick={() => { close(); openSettings("endpoint") }}>
                <Icon name="settings" /> Model endpoint…
              </button>
            </Show>
            <Show when={m().kind === "effort"}>
              <div class="menu-label">Reasoning effort</div>
              <button class={`menu-item ${!variant() || variant() === "default" ? "sel" : ""}`} onClick={() => chooseVariant(undefined)}>Default</button>
              <For each={variants()}>
                {(v) => (
                  <button class={`menu-item ${v.id === variant() ? "sel" : ""}`} onClick={() => chooseVariant(v.id)}>
                    {v.id.replace(/^\w/, (c) => c.toUpperCase())}
                  </button>
                )}
              </For>
            </Show>
            <Show when={m().kind === "mode"}>
              <For each={ALL_MODES}>
                {(x) => {
                  const ok = () => allowed().includes(x)
                  return (
                    <button class={`menu-item ${mode() === x ? "sel" : ""}`} style={ok() ? undefined : { opacity: 0.45 }} disabled={!ok()} onClick={() => void chooseMode(x)}>
                      {MODE_LABEL[x]}{" "}
                      <span class="r">
                        {!ok() ? "not available for this model" : x === "plan" && restricted() ? "other modes not available" : MODE_DESC[x]}
                      </span>
                    </button>
                  )
                }}
              </For>
            </Show>
          </Menu>
        )}
      </Show>
      <Show when={picker()}>
        <RepoPicker onClose={() => setPicker(false)} />
      </Show>
    </>
  )
}

function BranchMenu(props: { branches?: Branches; loading: boolean; onPick: (b: string) => void; onCreate: () => void; onFetch: () => void }) {
  const [q, setQ] = createSignal("")
  const filter = <T extends { name: string }>(list: T[]) => list.filter((b) => b.name.toLowerCase().includes(q().toLowerCase()))
  return (
    <>
      <input class="search" placeholder="Find a branch" value={q()} onInput={(e) => setQ(e.currentTarget.value)} autofocus />
      <Show when={props.branches} fallback={<div class="menu-item muted">{props.loading ? "Loading…" : "Not a git repository"}</div>}>
        {(b) => (
          <>
            <Show when={b().dirty}>
              <div class="menu-label" style={{ color: "var(--status-waiting)" }}>{b().dirty} uncommitted change(s)</div>
            </Show>
            <button class="menu-item" onClick={props.onCreate}>
              <Icon name="plus" /> New branch from {b().current}
            </button>
            <button class="menu-item" onClick={props.onFetch}>
              <Icon name="refresh" /> Fetch from remote
            </button>
            <div class="menu-label">Local</div>
            <For each={filter(b().local)}>
              {(l) => (
                <button class={`menu-item ${l.name === b().current ? "sel" : ""}`} onClick={() => l.name !== b().current && props.onPick(l.name)}>
                  <Icon name={l.name === b().current ? "check" : "branch"} /> {l.name}
                  <span class="r">{l.ahead ? `↑${l.ahead} ` : ""}{l.behind ? `↓${l.behind}` : ""}{!l.ahead && !l.behind && l.date ? relativeTime(l.date * 1000) : ""}</span>
                </button>
              )}
            </For>
            <Show when={filter(b().remote).length}>
              <div class="menu-label">Remote</div>
              <For each={filter(b().remote).slice(0, 50)}>
                {(r) => (
                  <button class="menu-item" onClick={() => props.onPick(r.name)}>
                    <Icon name="cloud" /> {r.name}
                  </button>
                )}
              </For>
            </Show>
          </>
        )}
      </Show>
    </>
  )
}

/** "Choose environment": clone one of your repos from a remote, paste a URL, or start an empty repo. */
export function RepoPicker(props: { onClose: () => void }) {
  const remotes = () => (app.settings()?.remotes ?? []).filter((r) => r.type !== "generic" && r.hasToken)
  const [remoteID, setRemoteID] = createSignal(remotes()[0]?.id)
  const [q, setQ] = createSignal("")
  const [url, setUrl] = createSignal("")
  const [busy, setBusy] = createSignal<string>()
  const [repos] = createResource(remoteID, (id) => gateway.remoteRepos(id).catch((e) => { app.toast(errorText(e), true); return [] as RemoteRepo[] }))
  const cloned = (fullName: string) => app.repos().find((r) => r.name.toLowerCase() === fullName.toLowerCase())
  const shown = () => (repos() ?? []).filter((r) => !q() || r.fullName.toLowerCase().includes(q().toLowerCase())).slice(0, 100)

  async function clone(cloneUrl: string) {
    setBusy(cloneUrl)
    try {
      const r = await gateway.clone(cloneUrl)
      await app.refreshRepos()
      app.setPrefs({ dir: r.dir })
      app.toast(`Cloned into ${r.dir}`)
      props.onClose()
    } catch (e) {
      app.toast(`Clone failed: ${errorText(e)}`, true)
    } finally {
      setBusy(undefined)
    }
  }
  async function createEmpty() {
    const name = await ask("New empty repository (git init)")
    if (!name?.trim()) return
    setBusy("init")
    try {
      const r = await gateway.init(name.trim())
      await app.refreshRepos()
      app.setPrefs({ dir: r.dir })
      props.onClose()
    } catch (e) {
      app.toast(errorText(e), true)
    } finally {
      setBusy(undefined)
    }
  }

  return (
    <Modal label="Choose environment" onClose={props.onClose} small>
      <div class="modal-body" style={{ "min-height": "420px" }}>
        <h3>Choose environment</h3>
        <p class="lede">Repos are cloned to /workspace/&lt;owner&gt;/&lt;repo&gt; over HTTPS, inside the sandbox.</p>
        <Show when={app.repos().length}>
          <div class="tool-label" style={{ "margin-bottom": "4px" }}>Already here</div>
          <For each={app.repos().slice(0, 6)}>
            {(r) => (
              <button class="menu-item" onClick={() => { app.setPrefs({ dir: r.dir }); props.onClose() }}>
                <Icon name="repo" /> {r.name} <span class="r">{r.branch}</span>
              </button>
            )}
          </For>
          <div class="menu-sep" />
        </Show>
        <Show
          when={remotes().length}
          fallback={
            <div class="notice warn">
              No GitHub or Gitea account yet. <a href="#" onClick={(e) => { e.preventDefault(); props.onClose(); openSettings("git") }}>Add one in Settings → Git</a>, or paste a clone URL below.
            </div>
          }
        >
          <div class="row" style={{ "margin-bottom": "8px" }}>
            <select class="input" style={{ width: "auto" }} value={remoteID()} onChange={(e) => setRemoteID(e.currentTarget.value)}>
              <For each={remotes()}>{(r) => <option value={r.id}>{r.name}</option>}</For>
            </select>
            <input class="input" style={{ flex: 1, width: "auto" }} placeholder="Search your repos" value={q()} onInput={(e) => setQ(e.currentTarget.value)} />
          </div>
          <div style={{ "max-height": "280px", "overflow-y": "auto" }}>
            <Show when={repos.loading}><div class="muted" style={{ padding: "6px" }}>Loading…</div></Show>
            <For each={shown()}>
              {(r) => (
                <button class="menu-item" disabled={Boolean(busy())} onClick={() => (cloned(r.fullName) ? (app.setPrefs({ dir: cloned(r.fullName)!.dir }), props.onClose()) : clone(r.cloneUrl))}>
                  <Icon name={r.private ? "lock" : "repo"} /> {r.fullName}
                  <span class="r">{busy() === r.cloneUrl ? "Cloning…" : cloned(r.fullName) ? "cloned" : relativeTime(r.updated)}</span>
                </button>
              )}
            </For>
          </div>
        </Show>
        <div class="menu-sep" />
        <form class="row" style={{ "margin-top": "8px" }} onSubmit={(e) => { e.preventDefault(); if (url().trim()) void clone(url().trim()) }}>
          <input class="input" style={{ flex: 1, width: "auto" }} placeholder="https://host/owner/repo.git" value={url()} onInput={(e) => setUrl(e.currentTarget.value)} />
          <button class="btn" type="submit" disabled={Boolean(busy()) || !url().trim()}>{busy() === url().trim() ? "Cloning…" : "Clone"}</button>
        </form>
        <button class="menu-item" style={{ "margin-top": "8px" }} disabled={Boolean(busy())} onClick={createEmpty}>
          <Icon name="plus" /> New empty repo (git init)
        </button>
      </div>
    </Modal>
  )
}
