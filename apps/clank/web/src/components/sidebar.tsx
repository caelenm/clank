import { createMemo, createSignal, For, Show } from "solid-js"
import type { SessionInfo } from "@opencode/client"
import { app, errorText, sessionTitle, type Surface } from "../lib/state"
import { gateway, opencode, type SearchHit } from "../lib/api"
import { relativeTime, repoDir, repoName, worktreeName } from "../lib/format"
import { Glyph, Icon } from "./icons"
import { ask, confirm, Menu, Modal } from "./ui"
import { exportMarkdown } from "../lib/export"
import { openSettings } from "./settings"
import { PluginsMenu } from "./plugins"
import { Avatar } from "./personalization"
import { refreshSkills } from "../lib/skills"

export function Sidebar(props: { onNavigate?: () => void }) {
  const [pluginsAnchor, setPluginsAnchor] = createSignal<HTMLElement>()
  const [ctx, setCtx] = createSignal<{ session: SessionInfo; anchor: HTMLElement }>()
  const [searching, setSearching] = createSignal(false)

  // Code: grouped by repo. Chat: one list, newest first.
  const groups = createMemo(() => {
    const chat = app.prefs.surface === "chat"
    const map = new Map<string, SessionInfo[]>()
    for (const s of app.surfaceRoots()) {
      // A session in its own worktree is listed under the repo it belongs to.
      const key = chat ? "" : (repoDir(s.location.directory, app.settings()?.workspace) ?? s.location.directory)
      map.set(key, [...(map.get(key) ?? []), s])
    }
    return [...map].sort((a, b) => b[1][0].time.updated - a[1][0].time.updated)
  })
  const setSurface = (surface: Surface) => {
    if (surface === app.prefs.surface) return
    // A session of the other kind is no longer in the list: start fresh instead.
    if (app.route().name === "session") app.navigate("/")
    app.setPrefs({ surface })
  }

  const open = (id: string) => {
    app.navigate(`/s/${encodeURIComponent(id)}`)
    props.onNavigate?.()
  }

  async function rename(s: SessionInfo) {
    const title = await ask("Rename session", s.title ?? "")
    if (title === undefined || !title.trim()) return
    await opencode.session.update({ sessionID: s.id, title: title.trim() } as never).catch((e: unknown) => app.toast(errorText(e), true))
    void app.data.session.sync(s.id)
  }

  async function remove(s: SessionInfo) {
    const root = app.settings()?.workspace
    const worktree = worktreeName(s.location.directory, root)
    // Another session in the same worktree (a fork) keeps it.
    const shared = worktree && app.surfaceRoots().some((o) => o.id !== s.id && o.location.directory === s.location.directory)
    const body = worktree
      ? `"${s.title ?? "Untitled"}" and its messages will be deleted, and its worktree (${worktree}) too if everything in it is committed and pushed; otherwise the worktree stays.`
      : `"${s.title ?? "Untitled"}" and its messages will be deleted. Files in the repo stay as they are.`
    const ok = await confirm({ title: "Delete session?", body, ok: "Delete", danger: true })
    if (!ok) return
    await opencode.session.remove({ sessionID: s.id } as never).catch((e: unknown) => app.toast(errorText(e), true))
    app.data.session.forget(s.id)
    if (app.route().name === "session" && (app.route() as { id: string }).id === s.id) app.navigate("/")
    if (worktree && !shared) {
      const r = await gateway.removeWorktree(s.location.directory).catch((e: unknown) => ({ removed: false, reason: errorText(e) }))
      if (!r.removed) app.toast(`Kept the worktree ${worktree}: ${r.reason}. Settings → Storage can delete it.`)
    }
  }

  return (
    <>
      <div class="sb-top">
        <div class="wordmark">
          <Glyph />
          <span>clank</span>
        </div>
        <div class="surface-switch" role="tablist" aria-label="Chat or Code">
          <button role="tab" aria-selected={app.prefs.surface === "chat"} class={app.prefs.surface === "chat" ? "on" : ""} title="Chat" onClick={() => setSurface("chat")}>
            <Icon name="chat" size={17} />
          </button>
          <button role="tab" aria-selected={app.prefs.surface === "code"} class={app.prefs.surface === "code" ? "on" : ""} title="Code" onClick={() => setSurface("code")}>
            <Icon name="code" size={17} />
          </button>
        </div>
        <span style={{ flex: 1 }} />
        <button class="icon-btn" title="Collapse sidebar" onClick={() => app.setPrefs({ collapsed: true })}>
          <Icon name="sidebar" />
        </button>
      </div>
      <nav class="sb-nav">
        <button class={`sb-item ${app.route().name === "new" ? "primary" : ""}`} onClick={() => { app.navigate("/"); props.onNavigate?.() }}>
          <Icon name="plus" /> New
        </button>
        <button class="sb-item" onClick={() => setSearching(true)}>
          <Icon name="search" /> Search
        </button>
        <button class={`sb-item ${app.route().name === "files" ? "primary" : ""}`} onClick={() => { app.navigate("/files"); props.onNavigate?.() }}>
          <Icon name="folder" /> Files
        </button>
        <button class="sb-item" onClick={(e) => { void refreshSkills(); setPluginsAnchor(e.currentTarget) }}>
          <Icon name="puzzle" /> Plugins
        </button>
        <button class={`sb-item ${app.route().name === "cowork" ? "primary" : ""}`} onClick={() => { app.navigate("/cowork"); props.onNavigate?.() }}>
          <Icon name="users" /> Cowork
        </button>
      </nav>
      <Show when={pluginsAnchor()}>
        {(a) => <PluginsMenu anchor={a()} onClose={() => setPluginsAnchor(undefined)} onPick={props.onNavigate} />}
      </Show>
      <div class="sb-section">
        <span>Recents</span>
        <Show when={app.busy().size > 0}>
          <span class="dot" title={`${app.busy().size} running or waiting`} />
        </Show>
      </div>
      <div class="sb-list">
        <Show when={app.sessionsLoaded() && groups().length === 0}>
          <div class="muted" style={{ padding: "6px 10px", "font-size": "13px" }}>{app.prefs.surface === "chat" ? "No chats yet" : "No sessions yet"}</div>
        </Show>
        <For each={groups()}>
          {([dir, sessions]) => (
            <div class="sb-group">
              <Show when={app.prefs.surface === "code"}>
                <div class="sb-group-title">{repoName(dir, app.settings()?.workspace)}</div>
              </Show>
              <For each={sessions}>
                {(s) => {
                  const state = () => app.busy().get(s.id)
                  const active = () => app.route().name === "session" && (app.route() as { id: string }).id === s.id
                  return (
                    <button
                      class={`sb-session ${active() ? "active" : ""}`}
                      onClick={() => open(s.id)}
                      onContextMenu={(e) => {
                        e.preventDefault()
                        setCtx({ session: s, anchor: e.currentTarget })
                      }}
                      title={sessionTitle(s.id)}
                    >
                      <span class="title">{sessionTitle(s.id)}</span>
                      <Show when={state()} fallback={<span class="muted" style={{ "font-size": "12px" }}>{relativeTime(s.time.updated)}</span>}>
                        <span class={`dot ${state() === "running" ? "pulse" : ""}`} title={state() === "waiting" ? "Waiting for you" : "Running"} />
                      </Show>
                    </button>
                  )
                }}
              </For>
            </div>
          )}
        </For>
      </div>
      <Show when={ctx()}>
        {(c) => (
          <Menu anchor={c().anchor} onClose={() => setCtx(undefined)}>
            <button class="menu-item" onClick={() => { const s = c().session; setCtx(undefined); void rename(s) }}>
              <Icon name="pencil" /> Rename
            </button>
            <button class="menu-item" onClick={() => { const s = c().session; setCtx(undefined); void exportMarkdown(s.id).catch((e) => app.toast(errorText(e), true)) }}>
              <Icon name="download" /> Share as Markdown
            </button>
            <div class="menu-sep" />
            <button class="menu-item" style={{ color: "var(--danger)" }} onClick={() => { const s = c().session; setCtx(undefined); void remove(s) }}>
              <Icon name="trash" /> Delete
            </button>
          </Menu>
        )}
      </Show>

      <div class="sb-footer">
        <button class="icon-btn" style={{ padding: 0 }} title="Personalization" onClick={() => openSettings("personalization")}>
          <Avatar />
        </button>
        <span style={{ flex: 1, overflow: "hidden", "text-overflow": "ellipsis", "white-space": "nowrap" }}>{app.settings()?.personalization?.name?.trim() || "Umbrel"}</span>
        <span class={`conn ${app.connection.status()}`} title={app.connection.error() ?? app.connection.status()}>
          <i /> {app.connection.status() === "connected" ? "Live" : app.connection.status() === "connecting" ? "Connecting" : "Reconnecting"}
        </span>
        <button class="icon-btn" title="Settings" onClick={() => openSettings("endpoint")}>
          <Icon name="settings" />
        </button>
      </div>
      <Show when={searching()}>
        <SearchDialog onClose={() => setSearching(false)} onOpen={(id) => { setSearching(false); open(id) }} />
      </Show>
    </>
  )
}

function SearchDialog(props: { onClose: () => void; onOpen: (id: string) => void }) {
  const [query, setQuery] = createSignal("")
  const [results, setResults] = createSignal<SearchHit[]>([])
  const [busy, setBusy] = createSignal(false)
  let timer: ReturnType<typeof setTimeout> | undefined
  const run = (q: string) => {
    setQuery(q)
    clearTimeout(timer)
    if (!q.trim()) return setResults([])
    timer = setTimeout(async () => {
      setBusy(true)
      try {
        const r = await gateway.searchSessions(q.trim())
        if (query() === q) setResults(r.results)
      } catch (e) {
        app.toast(errorText(e), true)
      } finally {
        setBusy(false)
      }
    }, 250)
  }
  return (
    <Modal small label="Search sessions" onClose={props.onClose}>
      <div class="modal-body">
        <input class="input" placeholder="Search exact text in messages" autofocus value={query()} onInput={(e) => run(e.currentTarget.value)} />
        <div style={{ "margin-top": "10px", "max-height": "50vh", "overflow-y": "auto" }}>
          <Show when={busy()}>
            <div class="muted" style={{ padding: "6px" }}>Searching…</div>
          </Show>
          <Show when={!busy() && query().trim() && results().length === 0}>
            <div class="muted" style={{ padding: "6px" }}>No matches</div>
          </Show>
          <For each={results()}>
            {(s) => (
              <button class="menu-item" style={{ "align-items": "flex-start" }} onClick={() => props.onOpen(s.parentID ? app.data.session.root(s.id) : s.id)}>
                <span style={{ flex: 1, "min-width": 0 }}>
                  <span style={{ display: "block", overflow: "hidden", "text-overflow": "ellipsis", "white-space": "nowrap" }}>{s.title ?? "Untitled"}</span>
                  <span class="muted" style={{ display: "block", "font-size": "12px", "white-space": "normal", "overflow-wrap": "anywhere" }}>
                    <span class="mono">{s.role === "user" ? "you" : "model"}:</span> {s.snippet}
                  </span>
                </span>
                <span class="r">{s.directory ? repoName(s.directory, app.settings()?.workspace) : ""} · {relativeTime(s.updated)}</span>
              </button>
            )}
          </For>
        </div>
      </div>
    </Modal>
  )
}
