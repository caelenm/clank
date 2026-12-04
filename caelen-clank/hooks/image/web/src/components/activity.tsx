// The side panel beside a session: watch the agent work. Browser (a live view of its headless
// Chromium), Files (what it read and changed, with the diff) and Terminal (its commands and their
// output). It follows the newest activity until you pick a tab or a file yourself.
import { createEffect, createMemo, createSignal, For, Match, on, onCleanup, Show, Switch } from "solid-js"
import { app } from "../lib/state"
import { activities, type Activity } from "../lib/activity"
import { Icon } from "./icons"
import { Diff } from "./tools"
import { FilePreview } from "./files"

export type PanelTab = "browser" | "files" | "terminal"
const TABS: { id: PanelTab; label: string; icon: string }[] = [
  { id: "browser", label: "Browser", icon: "globe" },
  { id: "files", label: "Files", icon: "file" },
  { id: "terminal", label: "Terminal", icon: "terminal" },
]

const KIND: [RegExp, "pdf" | "image" | "video" | "audio" | "html" | "text"][] = [
  [/\.pdf$/i, "pdf"],
  [/\.(png|jpe?g|gif|webp|avif|svg)$/i, "image"],
  [/\.(mp4|webm)$/i, "video"],
  [/\.(mp3|wav|ogg)$/i, "audio"],
  [/\.html?$/i, "html"],
]
const kindOf = (p: string) => KIND.find(([re]) => re.test(p))?.[1] ?? "text"
const base = (p: string) => p.split("/").at(-1) ?? p

/** Every activity of the session and its subagents. */
export function useActivity(sessionID: () => string) {
  return createMemo<Activity[]>(() => {
    const ids = new Set([sessionID(), ...app.data.session.family(sessionID())])
    const all: Activity[] = []
    for (const id of ids) {
      const dir = app.data.session.get(id)?.location.directory
      all.push(...activities((app.data.session.message.list(id) ?? []) as any[], dir))
    }
    return all.sort((a, b) => a.time - b.time)
  })
}

function BrowserTab(props: { active: boolean }) {
  const [frame, setFrame] = createSignal<string>()
  const [page, setPage] = createSignal<{ url: string; title: string }>()
  const [idle, setIdle] = createSignal<string>()
  createEffect(() => {
    if (!props.active) return
    const es = new EventSource("/clank/api/browser/stream")
    es.addEventListener("frame", (e) => {
      const d = JSON.parse((e as MessageEvent).data)
      if (typeof d.data === "string" && d.data.startsWith("/9j/")) setFrame(`data:image/jpeg;base64,${d.data}`)
      setIdle(undefined)
    })
    es.addEventListener("page", (e) => setPage(JSON.parse((e as MessageEvent).data)))
    es.addEventListener("idle", (e) => {
      setIdle(JSON.parse((e as MessageEvent).data).reason)
      setFrame(undefined)
    })
    onCleanup(() => es.close())
  })
  return (
    <div class="ap-browser">
      <div class="ap-url mono" title={page()?.url}>
        <Icon name="globe" size={13} /> {page()?.url || "about:blank"}
      </div>
      <Show
        when={frame()}
        fallback={
          <div class="ap-empty">
            <Show when={idle()} fallback={<span class="spinner" />}>
              <b>No browser running</b>
              <span>The agent's browser shows here, live, when it uses the Playwright browser tool (Settings → Tools; it needs the Chromium pack).</span>
            </Show>
          </div>
        }
      >
        <img class="ap-screen" src={frame()} alt={`The agent's browser: ${page()?.title || page()?.url || ""}`} />
      </Show>
    </div>
  )
}

function FilesTab(props: { items: Activity[]; follow: boolean; onPick: () => void }) {
  const files = createMemo(() => {
    const byPath = new Map<string, Extract<Activity, { kind: "file" }>>()
    for (const a of props.items) if (a.kind === "file" && a.path) byPath.set(a.path, a)
    return [...byPath.values()].sort((a, b) => b.time - a.time)
  })
  const [picked, setPicked] = createSignal<string>()
  const current = () => (props.follow ? files()[0] : files().find((f) => f.path === picked()) ?? files()[0])
  const [view, setView] = createSignal<"diff" | "file">("diff")
  return (
    <div class="ap-files">
      <Show when={files().length} fallback={<div class="ap-empty"><b>No files yet</b><span>Files the agent reads and edits show here as it works.</span></div>}>
        <div class="ap-file-list">
          <For each={files()}>
            {(f) => (
              <button class={`ap-file ${current()?.path === f.path ? "sel" : ""}`} title={f.path} onClick={() => (setPicked(f.path), props.onPick())}>
                <span class={`ap-act ${f.action}`}>{f.action === "read" ? "R" : f.action === "write" ? "W" : "E"}</span>
                <span class="grow">{base(f.path)}</span>
                <Show when={f.diff}>
                  <span class="add">+{f.diff!.additions}</span> <span class="del">−{f.diff!.deletions}</span>
                </Show>
              </button>
            )}
          </For>
        </div>
        <Show when={current()} keyed>
          {(f) => (
            <div class="ap-file-view">
              <div class="row ap-file-head">
                <span class="mono grow" title={f.path}>{f.path}</span>
                <Show when={f.diff}>
                  <div class="seg small">
                    <button class={view() === "diff" ? "on" : ""} onClick={() => setView("diff")}>Diff</button>
                    <button class={view() === "file" ? "on" : ""} onClick={() => setView("file")}>File</button>
                  </div>
                </Show>
              </div>
              <Show when={f.diff && view() === "diff"} fallback={<FilePreview file={{ path: f.path, name: base(f.path), kind: kindOf(f.path) }} height="100%" />}>
                <Diff diff={f.diff!} />
              </Show>
            </div>
          )}
        </Show>
      </Show>
    </div>
  )
}

function TerminalTab(props: { items: Activity[] }) {
  let el!: HTMLDivElement
  const shells = createMemo(() => props.items.filter((a): a is Extract<Activity, { kind: "shell" }> => a.kind === "shell").slice(-100))
  const [stick, setStick] = createSignal(true)
  createEffect(on(() => [shells().length, shells().at(-1)?.output.length], () => stick() && queueMicrotask(() => el && (el.scrollTop = el.scrollHeight))))
  return (
    <div class="ap-term" ref={el} onScroll={() => setStick(el.scrollHeight - el.scrollTop - el.clientHeight < 40)}>
      <Show when={shells().length} fallback={<div class="ap-empty"><b>No commands yet</b><span>Commands the agent runs, and what they print, show here.</span></div>}>
        <For each={shells()}>
          {(s) => (
            <div class="ap-cmd">
              <div class="ap-prompt">
                <span class="dollar">$</span> {s.command}
                <Show when={s.status === "running"}><span class="spinner" /></Show>
                <Show when={s.status === "error"}><span class="del"> (failed)</span></Show>
              </div>
              <Show when={s.output}>
                <pre>{s.output.length > 20000 ? "…" + s.output.slice(-20000) : s.output}</pre>
              </Show>
            </div>
          )}
        </For>
      </Show>
    </div>
  )
}

export function ActivityPanel(props: { sessionID: string; onClose: () => void }) {
  const items = useActivity(() => props.sessionID)
  const [tab, setTab] = createSignal<PanelTab>((app.prefs.panelTab as PanelTab) ?? "terminal")
  const [follow, setFollow] = createSignal(true)
  // Follow the newest activity: switch to its tab.
  createEffect(
    on(
      () => items().at(-1)?.id,
      () => {
        const last = items().at(-1)
        if (!follow() || !last) return
        setTab(last.kind === "shell" ? "terminal" : last.kind === "file" ? "files" : "browser")
      },
    ),
  )
  const choose = (t: PanelTab) => {
    setTab(t)
    setFollow(false)
    app.setPrefs({ panelTab: t })
  }
  return (
    <aside class="activity-panel" aria-label="What the agent is doing">
      <div class="ap-head">
        <div class="seg" role="tablist">
          <For each={TABS}>
            {(t) => (
              <button role="tab" class={tab() === t.id ? "on" : ""} aria-selected={tab() === t.id} onClick={() => choose(t.id)}>
                <Icon name={t.icon} size={14} /> {t.label}
              </button>
            )}
          </For>
        </div>
        <span class="spacer" />
        <button class={`btn small ${follow() ? "on" : ""}`} title="Switch to whatever the agent does next" aria-pressed={follow()} onClick={() => setFollow(!follow())}>
          Follow
        </button>
        <button class="icon-btn" title="Close" onClick={props.onClose}><Icon name="x" /></button>
      </div>
      <div class="ap-body">
        <Switch>
          <Match when={tab() === "browser"}><BrowserTab active={tab() === "browser"} /></Match>
          <Match when={tab() === "files"}><FilesTab items={items()} follow={follow()} onPick={() => setFollow(false)} /></Match>
          <Match when={tab() === "terminal"}><TerminalTab items={items()} /></Match>
        </Switch>
      </div>
    </aside>
  )
}
