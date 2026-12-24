import { pollVisible } from "../lib/poll"
// Files: what the agent shared with you (share_file), and everything it created or changed,
// newest first, with an inline preview. Also the file card shown in the chat.
import { createResource, createSignal, For, Match, onCleanup, Show, Switch } from "solid-js"
import { app, errorText } from "../lib/state"
import { fileUrl, gateway, openUrl, type FileEntry } from "../lib/api"
import { relativeTime, repoName } from "../lib/format"
import { redact } from "../lib/redact"
import { Icon } from "./icons"

export function formatSize(n: number) {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`
  if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${(n / 1024 ** 3).toFixed(1)} GB`
}

const KIND_ICON: Record<FileEntry["kind"], string> = {
  pdf: "file",
  image: "image",
  video: "file",
  audio: "file",
  html: "code",
  text: "file",
  binary: "box",
}

function TextPreview(props: { path: string }) {
  const [text] = createResource(
    () => props.path,
    async (p) => {
      const res = await fetch(fileUrl(p), { headers: { range: "bytes=0-262143" } })
      if (!res.ok && res.status !== 206) throw new Error(`${res.status}`)
      // A file the agent touched may hold a .env: the preview masks what a written transcript would.
      return redact(await res.text())
    },
  )
  return (
    <Show when={!text.loading} fallback={<div class="muted">Loading…</div>}>
      <pre class="tool-pre" style={{ "max-height": "none", margin: 0 }}>{text.error ? `Could not load: ${errorText(text.error)}` : text()}</pre>
    </Show>
  )
}

export function FilePreview(props: { file: Pick<FileEntry, "path" | "kind" | "name">; height?: string }) {
  const h = () => props.height ?? "70vh"
  return (
    <Switch fallback={<div class="muted" style={{ padding: "16px 0" }}>No preview for this kind of file. Download it to open it.</div>}>
      <Match when={props.file.kind === "pdf"}>
        <iframe class="file-frame" src={fileUrl(props.file.path)} style={{ height: h() }} title={props.file.name} />
      </Match>
      <Match when={props.file.kind === "image"}>
        <img class="file-img" src={fileUrl(props.file.path)} alt={props.file.name} />
      </Match>
      <Match when={props.file.kind === "video"}>
        <video class="file-img" src={fileUrl(props.file.path)} controls />
      </Match>
      <Match when={props.file.kind === "audio"}>
        <audio src={fileUrl(props.file.path)} controls style={{ width: "100%" }} />
      </Match>
      <Match when={props.file.kind === "html"}>
        {/* A frame page of clank's; the agent-made page runs in a sandboxed frame inside it. */}
        <iframe class="file-frame" src={openUrl(props.file.path)} style={{ height: h() }} title={props.file.name} />
      </Match>
      <Match when={props.file.kind === "text"}>
        <TextPreview path={props.file.path} />
      </Match>
    </Switch>
  )
}

function FileActions(props: { path: string }) {
  return (
    <>
      <a class="btn small" href={openUrl(props.path)} target="_blank" rel="noopener">
        <Icon name="external" size={14} /> Open
      </a>
      <a class="btn small" href={fileUrl(props.path, true)} download="">
        <Icon name="download" size={14} /> Download
      </a>
    </>
  )
}

/** The card for a file the agent shared in a session. */
export function SharedFileCard(props: { path: string; name: string; size?: number; title?: string; note?: string; kind: FileEntry["kind"] }) {
  const [open, setOpen] = createSignal(props.kind === "image")
  const canPreview = () => props.kind !== "binary"
  return (
    <div class="file-card">
      <div class="file-card-head">
        <span class="file-icon">
          <Icon name={KIND_ICON[props.kind]} size={20} />
        </span>
        <div style={{ flex: 1, "min-width": 0 }}>
          <div class="file-card-name">{props.title ?? props.name}</div>
          <div class="muted" style={{ "font-size": "12.5px" }}>
            {props.title ? `${props.name} · ` : ""}
            {props.kind.toUpperCase()}
            {props.size !== undefined ? ` · ${formatSize(props.size)}` : ""}
            {props.note ? ` · ${props.note}` : ""}
          </div>
        </div>
        <div class="row" style={{ gap: "6px" }}>
          <Show when={canPreview()}>
            <button class="btn small" onClick={() => setOpen(!open())}>{open() ? "Hide" : "Preview"}</button>
          </Show>
          <FileActions path={props.path} />
        </div>
      </div>
      <Show when={open()}>
        <div style={{ "margin-top": "10px" }}>
          <FilePreview file={{ path: props.path, name: props.name, kind: props.kind }} height="520px" />
        </div>
      </Show>
    </div>
  )
}

export function FilesView() {
  const [tab, setTab] = createSignal<"shared" | "changed">("shared")
  const [selected, setSelected] = createSignal<FileEntry>()
  const [files, { refetch }] = createResource(tab, (kind) => gateway.files(kind))
  // Pick up files shared while the page is open.
  const timer = pollVisible(() => void refetch(), 10_000)
  onCleanup(() => timer())
  const when = (f: FileEntry) => f.shared ?? f.changed ?? f.modified
  // Several files at once, as a zip: tick rows (shift-click ticks a range), then Download.
  const [picked, setPicked] = createSignal<Set<string>>(new Set())
  let lastPicked: number | undefined
  const clearPicked = () => ((lastPicked = undefined), setPicked(new Set<string>()))
  function pick(i: number, e: MouseEvent) {
    const list = files() ?? []
    const next = new Set(picked())
    const on = !next.has(list[i].path)
    const [from, to] = e.shiftKey && lastPicked !== undefined ? [Math.min(lastPicked, i), Math.max(lastPicked, i)] : [i, i]
    for (let j = from; j <= to; j++) on ? next.add(list[j].path) : next.delete(list[j].path)
    lastPicked = i
    setPicked(next)
  }
  const allPicked = () => Boolean(files()?.length) && files()!.every((f) => picked().has(f.path))
  function downloadZip() {
    const form = document.createElement("form")
    form.method = "POST"
    form.action = "/clank/api/files/zip"
    form.style.display = "none"
    const input = document.createElement("input")
    input.name = "paths"
    input.value = JSON.stringify([...picked()])
    form.append(input)
    document.body.append(form)
    form.submit()
    form.remove()
  }
  return (
    <>
      <div class="topbar">
        <Show when={app.prefs.collapsed}>
          <button class="icon-btn" title="Open sidebar" onClick={() => app.setPrefs({ collapsed: false })}>
            <Icon name="sidebar" />
          </button>
        </Show>
        <span class="title">Files</span>
        <span class="spacer" />
        <Show when={picked().size}>
          <button class="btn small" onClick={clearPicked}>Clear</button>
          <button class="btn small primary" onClick={downloadZip} title="Download the ticked files as one .zip">
            <Icon name="download" size={14} /> Download .zip ({picked().size})
          </button>
        </Show>
        <button class="icon-btn" title="Refresh" onClick={() => void refetch()}>
          <Icon name="refresh" />
        </button>
      </div>
      <div class={`files ${selected() ? "has-preview" : ""}`}>
        <div class="files-list">
          <div class="seg" role="tablist">
            <button class={tab() === "shared" ? "on" : ""} role="tab" onClick={() => (setTab("shared"), setSelected(undefined), clearPicked())}>
              Shared with you
            </button>
            <button class={tab() === "changed" ? "on" : ""} role="tab" onClick={() => (setTab("changed"), setSelected(undefined), clearPicked())}>
              Made or changed by the agent
            </button>
          </div>
          <Show when={files.error}>
            <div class="notice err">{errorText(files.error)}</div>
          </Show>
          <Show when={files() && files()!.length === 0}>
            <div class="muted" style={{ padding: "18px 4px", "font-size": "14px" }}>
              {tab() === "shared"
                ? "Nothing shared yet. Ask the agent for a file (\"make me a PDF of…\") and it hands it over here."
                : "The agent hasn't created or changed any files yet."}
            </div>
          </Show>
          <Show when={files()?.length}>
            <label class="file-pickall muted">
              <input type="checkbox" checked={allPicked()} onChange={() => (allPicked() ? clearPicked() : setPicked(new Set((files() ?? []).map((f) => f.path))))} />
              Select all
            </label>
          </Show>
          <For each={files()}>
            {(f, i) => (
              <div class={`file-row ${selected()?.path === f.path ? "sel" : ""} ${picked().has(f.path) ? "picked" : ""}`} role="button" tabIndex={0} onClick={() => setSelected(f)} onKeyDown={(e) => e.key === "Enter" && setSelected(f)}>
                <span class="file-check" onClick={(e) => (e.stopPropagation(), pick(i(), e))}>
                  <input type="checkbox" checked={picked().has(f.path)} aria-label={`Select ${f.name}`} tabIndex={0} onClick={(e) => e.preventDefault()} />
                </span>
                <span class="file-icon">
                  <Icon name={KIND_ICON[f.kind]} size={18} />
                </span>
                <span class="file-main">
                  <span class="file-name">{f.title ?? f.name}</span>
                  <span class="muted file-sub">
                    {tab() === "shared" ? (f.title ? f.name : (f.source ? repoName(f.source.slice(0, f.source.lastIndexOf("/")), app.settings()?.workspace) : "")) : f.folder}
                  </span>
                </span>
                <span class="muted file-meta">{formatSize(f.size)}</span>
                <span class="muted file-meta">{relativeTime(when(f))}</span>
              </div>
            )}
          </For>
        </div>
        <Show when={selected()}>
          {(f) => (
            <div class="files-preview">
              <div class="row" style={{ "justify-content": "space-between", "margin-bottom": "10px", "flex-wrap": "nowrap" }}>
                <div style={{ "min-width": 0 }}>
                  <div class="file-card-name">{f().title ?? f().name}</div>
                  <div class="muted" style={{ "font-size": "12.5px" }}>
                    {f().path} · {formatSize(f().size)}
                  </div>
                </div>
                <div class="row" style={{ gap: "6px", "flex-wrap": "nowrap" }}>
                  <Show when={f().sessionID}>
                    <button class="btn small" onClick={() => app.navigate(`/s/${encodeURIComponent(f().sessionID!)}`)}>Session</button>
                  </Show>
                  <FileActions path={f().path} />
                  <button class="icon-btn" title="Close preview" onClick={() => setSelected(undefined)}>
                    <Icon name="x" />
                  </button>
                </div>
              </div>
              <FilePreview file={f()} />
            </div>
          )}
        </Show>
      </div>
    </>
  )
}
