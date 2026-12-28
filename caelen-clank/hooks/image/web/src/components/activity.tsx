// The side panel beside a session. Preview (the app you're building, live: preview.tsx), Files
// (what the agent read and changed, with the diff) and Terminal (its commands and their output).
// It follows the agent's newest activity until you pick a tab or a file, or use the page yourself.
import { createEffect, createMemo, createSignal, For, Match, on, onCleanup, Show, Switch } from "solid-js"
import { app, surfaceOf } from "../lib/state"
import { activities, type Activity } from "../lib/activity"
import { Icon } from "./icons"
import { Diff } from "./tools"
import { FilePreview } from "./files"
import { PreviewTab } from "./preview"
import { ContextTab } from "./context"
import { AllFiles } from "./editor"
import { editorFor } from "../editor/store"
import { commentText } from "../editor/comment-text"
import { insertIntoComposer } from "../lib/skills"

export type PanelTab = "browser" | "files" | "terminal" | "context"
const TABS: { id: PanelTab; label: string; icon: string }[] = [
  { id: "browser", label: "Preview", icon: "globe" },
  { id: "files", label: "Files", icon: "file" },
  { id: "terminal", label: "Terminal", icon: "terminal" },
  { id: "context", label: "Context", icon: "chart" },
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

type FileActivity = Extract<Activity, { kind: "file" }>

function ChangedFiles(props: { items: Activity[]; follow: boolean; onPick: () => void; dir?: string; onEdit: (path: string) => void }) {
  const files = createMemo(() => {
    const byPath = new Map<string, FileActivity>()
    for (const a of props.items) if (a.kind === "file" && a.path) byPath.set(a.path, a)
    return [...byPath.values()].sort((a, b) => b.time - a.time)
  })
  const [picked, setPicked] = createSignal<string>()
  // The file a comment is being written on: it stays as it is until that is done, whatever the agent does meanwhile.
  const [held, setHeld] = createSignal<FileActivity>()
  // Every message makes the list anew; the view is only made again when what it shows is something else.
  const current = createMemo(() => held() ?? (props.follow ? files()[0] : files().find((f) => f.path === picked()) ?? files()[0]), undefined, {
    equals: (a, b) => a?.id === b?.id && a?.path === b?.path && a?.status === b?.status && a?.diff?.patch === b?.diff?.patch,
  })
  const [view, setView] = createSignal<"diff" | "file">("diff")
  const comment = (c: { path: string; line: number; code: string; note: string }) => {
    insertIntoComposer(commentText({ ...c, from: c.line, to: c.line }), { append: true })
    app.toast("Added to your message")
  }
  return (
    <div class="ap-files">
      <Show when={files().length} fallback={<div class="ap-empty"><b>No files yet</b><span>Files the agent reads and edits show here as it works.</span></div>}>
        <div class="ap-file-list">
          <For each={files()}>
            {(f) => (
              <button class={`ap-file ${current()?.path === f.path ? "sel" : ""}`} title={f.path} onClick={() => (setHeld(undefined), setPicked(f.path), props.onPick())}>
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
                <Show when={props.dir && f.path.startsWith(`${props.dir}/`)}>
                  <button class="btn small" onClick={() => props.onEdit(f.path.slice(props.dir!.length + 1))}><Icon name="pencil" size={13} /> Edit</button>
                </Show>
                <Show when={f.diff}>
                  <div class="seg small">
                    <button class={view() === "diff" ? "on" : ""} onClick={() => setView("diff")}>Diff</button>
                    <button class={view() === "file" ? "on" : ""} onClick={() => setView("file")}>File</button>
                  </div>
                </Show>
              </div>
              <Show when={f.diff && view() === "diff"} fallback={<FilePreview file={{ path: f.path, name: base(f.path), kind: kindOf(f.path) }} height="100%" />}>
                <Diff diff={f.diff!} onComment={comment} onNoting={(on) => setHeld(on ? f : undefined)} />
              </Show>
            </div>
          )}
        </Show>
      </Show>
    </div>
  )
}

function FilesTab(props: { items: Activity[]; follow: boolean; onPick: () => void; dir?: string }) {
  const [all, setAll] = createSignal(Boolean(app.prefs.allFiles))
  // Following the agent shows what it touches; the editor is yours.
  const editing = () => Boolean(props.dir) && all() && !props.follow
  const choose = (on: boolean) => {
    setAll(on)
    app.setPrefs({ allFiles: on })
    props.onPick()
  }
  return (
    <>
      <Show when={props.dir}>
        <div class="ap-files-mode">
          <div class="seg small" role="group" aria-label="Which files">
            <button class={editing() ? "" : "on"} aria-pressed={!editing()} onClick={() => choose(false)}>Changed</button>
            <button class={editing() ? "on" : ""} aria-pressed={editing()} onClick={() => choose(true)}>All files</button>
          </div>
        </div>
      </Show>
      <Show
        when={editing() ? props.dir : undefined}
        keyed
        fallback={<ChangedFiles items={props.items} follow={props.follow} onPick={props.onPick} dir={props.dir} onEdit={(path) => (void editorFor(props.dir!).open(path), choose(true))} />}
      >
        {(dir) => <AllFiles dir={dir} changes={props.items.length} />}
      </Show>
    </>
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

/** Opens the side panel's Context tab from elsewhere (the ring in the top bar). Counts up, so asking again works. */
export const [contextAsked, askContext] = createSignal(0)
let seen = 0 // the last ask the panel acted on: it may open because of one

export function ActivityPanel(props: { sessionID: string; onClose: () => void }) {
  const items = useActivity(() => props.sessionID)
  const [tab, setTab] = createSignal<PanelTab>((app.prefs.panelTab as PanelTab) ?? "terminal")
  const [follow, setFollow] = createSignal(app.prefs.panelTab !== "context")
  const dir = () => {
    const s = app.data.session.get(props.sessionID)
    const d = s?.location.directory
    return d && surfaceOf(s as never) === "code" && d !== (app.settings()?.workspace ?? "/workspace") ? d : undefined
  }
  // An incognito session's files are only in the server's memory: the gateway can't read them.
  const editDir = () => {
    const d = app.data.session.get(props.sessionID)?.location.directory
    return d?.startsWith("/tmp/") ? undefined : d
  }
  const [wide, setWide] = createSignal(false)
  let panel!: HTMLElement
  /** Drags the panel's edge: a wider page, or more room for the chat. */
  function resize(e: PointerEvent & { currentTarget: HTMLElement }) {
    const bar = e.currentTarget
    const right = panel.getBoundingClientRect().right
    bar.setPointerCapture(e.pointerId)
    const move = (m: PointerEvent) => app.setPrefs({ panelWidth: Math.round(Math.min(window.innerWidth * 0.7, Math.max(380, right - m.clientX))) })
    bar.addEventListener("pointermove", move)
    bar.addEventListener("lostpointercapture", () => bar.removeEventListener("pointermove", move), { once: true })
  }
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
  createEffect(on(contextAsked, (n) => n > seen && ((seen = n), choose("context"))))
  return (
    <aside class={`activity-panel ${wide() ? "wide" : ""}`} aria-label="Preview, files, terminal and context" ref={panel} style={app.prefs.panelWidth ? { "--panel-w": `${app.prefs.panelWidth}px` } : {}}>
      <div class="ap-resize" title="Drag to resize; double-click to reset" onPointerDown={resize} onDblClick={() => app.setPrefs({ panelWidth: undefined })} />
      <div class="ap-head">
        <div class="seg" role="tablist">
          <For each={TABS}>
            {(t) => (
              <button role="tab" class={tab() === t.id ? "on" : ""} aria-selected={tab() === t.id} aria-label={t.label} title={t.label} onClick={() => choose(t.id)}>
                <Icon name={t.icon} size={14} /> <span class="ap-label">{t.label}</span>
              </button>
            )}
          </For>
        </div>
        <span class="spacer" />
        <button class={`btn small ${follow() ? "on" : ""}`} title="Switch to whatever the agent does next" aria-pressed={follow()} onClick={() => setFollow(!follow())}>
          Follow
        </button>
        <button class={`icon-btn ap-widen ${wide() ? "on" : ""}`} title={wide() ? "Show the chat again" : "Widen over the chat"} aria-pressed={wide()} onClick={() => setWide(!wide())}><Icon name="panel" size={16} /></button>
        <button class="icon-btn" title="Close" onClick={props.onClose}><Icon name="x" /></button>
      </div>
      <div class="ap-body">
        <Switch>
          <Match when={tab() === "browser"}><PreviewTab dir={dir()} active={tab() === "browser"} agentUsed={items().some((a) => a.kind === "browser")} onUse={() => setFollow(false)} /></Match>
          <Match when={tab() === "files"}><FilesTab items={items()} follow={follow()} onPick={() => setFollow(false)} dir={editDir()} /></Match>
          <Match when={tab() === "terminal"}><TerminalTab items={items()} /></Match>
          <Match when={tab() === "context"}><ContextTab sessionID={props.sessionID} /></Match>
        </Switch>
      </div>
    </aside>
  )
}
