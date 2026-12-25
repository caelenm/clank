// Files → All files: the project's folder tree and an editor (src/editor/ has what they are made of).
import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show } from "solid-js"
import { app, errorText } from "../lib/state"
import { fileUrl, opencode } from "../lib/api"
import { pollVisible } from "../lib/poll"
import { baseOf, editorFor, type Editor, type Tab } from "../editor/store"
import { FilePreview, formatSize } from "./files"
import { Icon } from "./icons"
import { confirm, Menu } from "./ui"

const joined = (folder: string, name: string) => (folder ? `${folder}/${name}` : name)
const parentOf = (p: string) => p.slice(0, Math.max(0, p.lastIndexOf("/")))
type Draft = { kind: "file" | "folder" | "rename"; at: string } // `at`: the folder it goes in, or what is renamed

function NameInput(props: { value: string; label: string; onDone: (name: string | undefined) => void }) {
  let el!: HTMLInputElement
  let done = false
  const finish = (name?: string) => done || ((done = true), props.onDone(name?.trim() || undefined))
  onMount(() => {
    el.focus()
    const dot = props.value.lastIndexOf(".")
    el.setSelectionRange(0, dot > 0 ? dot : props.value.length)
  })
  return (
    <input
      ref={el}
      class="ed-name"
      value={props.value}
      aria-label={props.label}
      spellcheck={false}
      autocapitalize="off"
      onClick={(e) => e.stopPropagation()}
      onBlur={() => finish(el.value === props.value ? undefined : el.value)}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === "Enter") finish(el.value)
        if (e.key === "Escape") (e.preventDefault(), finish())
      }}
    />
  )
}

function Tree(props: { editor: Editor; onOpen: (path: string) => void }) {
  const ed = props.editor
  const [focused, setFocused] = createSignal<string>()
  const [draft, setDraft] = createSignal<Draft>()
  const [menu, setMenu] = createSignal<{ path: string; anchor: HTMLElement }>()
  const [query, setQuery] = createSignal("")
  const [found, setFound] = createSignal<string[]>()
  let filter!: HTMLInputElement
  let list!: HTMLDivElement

  // Every row by its path, so a refresh only touches what changed.
  const kinds = new Map<string, "file" | "directory">()
  const rows = createMemo(() => {
    const out: string[] = []
    const walk = (folder: string) => {
      for (const e of ed.folders[folder]?.entries ?? []) {
        const path = joined(folder, e.name)
        kinds.set(path, e.type)
        out.push(path)
        if (e.type === "directory" && ed.expanded().has(path)) walk(path)
      }
    }
    walk("")
    return out
  })
  const isFolder = (p: string) => kinds.get(p) === "directory"
  const depth = (p: string) => p.split("/").length - 1

  onMount(() => void ed.refresh())
  createEffect(on(ed.finds, () => (filter.focus(), filter.select()), { defer: true }))
  createEffect(on(ed.active, (p) => p && (ed.reveal(p), setFocused(p))))

  let timer: ReturnType<typeof setTimeout> | undefined
  let asked = 0
  function search(text: string) {
    setQuery(text)
    clearTimeout(timer)
    const n = ++asked
    if (!text.trim()) return setFound(undefined)
    timer = setTimeout(async () => {
      const res = (await opencode.file.find({ location: { directory: ed.dir }, query: text.trim(), limit: "60" } as never).catch(() => [])) as unknown
      const all = (Array.isArray(res) ? res : ((res as { data?: unknown[] })?.data ?? [])) as { path: string; type: string }[]
      if (n === asked) setFound(all.filter((e) => e.type !== "directory").map((e) => e.path))
    }, 120)
  }
  onCleanup(() => clearTimeout(timer))

  const activate = (path: string) => {
    setFocused(path)
    if (isFolder(path)) ed.toggle(path)
    else props.onOpen(path)
  }
  const failed = (e: unknown) => app.toast(errorText(e), true)
  function start(kind: Draft["kind"], at: string) {
    setMenu(undefined)
    if (kind !== "rename" && at) ed.toggle(at, true)
    setDraft({ kind, at })
  }
  function named(name?: string) {
    const d = draft()
    setDraft(undefined)
    list.focus({ preventScroll: true })
    if (!d || !name) return
    const clean = name.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")
    if (!clean) return
    if (d.kind === "rename") {
      const to = joined(parentOf(d.at), clean)
      if (to !== d.at) void ed.move(d.at, to).catch(failed)
    } else {
      const path = joined(d.at, clean)
      void ed.make(path, d.kind === "folder").then(() => d.kind === "file" && props.onOpen(path)).catch(failed)
    }
  }
  async function remove(path: string) {
    setMenu(undefined)
    const unsaved = ed.tabs.some((t) => t.dirty && (t.path === path || t.path.startsWith(`${path}/`)))
    const ok = await confirm({
      title: `Delete ${baseOf(path)}?`,
      body: `${isFolder(path) ? "The folder and everything in it" : "The file"} is deleted for good${unsaved ? ", with changes you haven't saved" : ""}. Only what Git has committed can be brought back.`,
      ok: "Delete",
      danger: true,
    })
    if (ok) await ed.remove(path).catch(failed)
  }
  function key(e: KeyboardEvent) {
    if (e.ctrlKey || e.metaKey || e.altKey || e.target !== list) return
    const all = rows()
    const at = focused()
    const i = at ? all.indexOf(at) : -1
    const go = (n: number) => {
      const next = all[Math.max(0, Math.min(all.length - 1, n))]
      setFocused(next)
      list.querySelector(`[data-path="${CSS.escape(next ?? "")}"]`)?.scrollIntoView({ block: "nearest" })
    }
    const act: Record<string, (() => void) | undefined> = {
      ArrowDown: () => go(i + 1),
      ArrowUp: () => go(i - 1),
      Home: () => go(0),
      End: () => go(all.length - 1),
      ArrowRight: () => at && isFolder(at) && (ed.expanded().has(at) ? go(i + 1) : ed.toggle(at, true)),
      ArrowLeft: () => at && (isFolder(at) && ed.expanded().has(at) ? ed.toggle(at, false) : parentOf(at) && go(all.indexOf(parentOf(at)))),
      Enter: () => at && activate(at),
      " ": () => at && activate(at),
      F2: () => at && start("rename", at),
      Delete: () => at && void remove(at),
    }
    if (!act[e.key]) return
    e.preventDefault()
    act[e.key]!()
  }
  const target = () => (focused() && kinds.has(focused()!) ? (isFolder(focused()!) ? focused()! : parentOf(focused()!)) : "")
  const DraftRow = (p: { at: string; level: number }) => (
    <Show when={draft() && draft()!.kind !== "rename" && draft()!.at === p.at}>
      <div class="ed-row" style={{ "padding-left": `${8 + p.level * 12}px` }}>
        <Icon name={draft()!.kind === "folder" ? "folder" : "file"} size={14} />
        <NameInput value="" label={draft()!.kind === "folder" ? "New folder's name" : "New file's name"} onDone={named} />
      </div>
    </Show>
  )
  return (
    <div class="ed-tree">
      <div class="ed-find">
        <input
          ref={filter}
          type="search"
          placeholder="Find a file"
          aria-label="Find a file"
          value={query()}
          spellcheck={false}
          autocapitalize="off"
          onInput={(e) => search(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && found()?.[0]) (props.onOpen(found()![0]), search(""))
            if (e.key === "Escape") search("")
          }}
        />
        <button class="icon-btn" title="New file" onClick={() => start("file", target())}><Icon name="plus" size={15} /></button>
        <button class="icon-btn" title="New folder" onClick={() => start("folder", target())}><Icon name="folder" size={15} /></button>
        <button class="icon-btn" title="Refresh" onClick={() => void ed.refresh()}><Icon name="refresh" size={15} /></button>
      </div>
      <Show when={!found()} fallback={
        <div class="ed-rows">
          <For each={found()} fallback={<div class="muted ed-none">No file by that name</div>}>
            {(p) => (
              <button class="ed-row ed-hit" title={p} onClick={() => (props.onOpen(p), search(""))}>
                <Icon name="file" size={14} /> <span>{baseOf(p)}</span> <span class="muted">{parentOf(p)}</span>
              </button>
            )}
          </For>
        </div>
      }>
        <div class="ed-rows" role="tree" aria-label="Files" tabindex="0" ref={list} onKeyDown={key} aria-activedescendant={focused() ? `ed-${CSS.escape(focused()!)}` : undefined}>
          <Show when={ed.folders[""]?.error}><div class="notice err">{ed.folders[""]!.error}</div></Show>
          <DraftRow at="" level={0} />
          <For each={rows()}>
            {(path) => (
              <>
                <div
                  id={`ed-${CSS.escape(path)}`}
                  data-path={path}
                  role="treeitem"
                  aria-level={depth(path) + 1}
                  aria-expanded={isFolder(path) ? ed.expanded().has(path) : undefined}
                  aria-selected={ed.active() === path}
                  class={`ed-row ${ed.active() === path ? "sel" : ""} ${focused() === path ? "at" : ""}`}
                  style={{ "padding-left": `${8 + depth(path) * 12}px` }}
                  title={path}
                  onClick={() => activate(path)}
                  onContextMenu={(e) => (e.preventDefault(), setFocused(path), setMenu({ path, anchor: e.currentTarget }))}
                >
                  <Show when={isFolder(path)} fallback={<Icon name="file" size={14} />}>
                    <Icon name="chevron" size={12} class={`chev ${ed.expanded().has(path) ? "down" : ""}`} />
                  </Show>
                  <Show when={draft()?.kind === "rename" && draft()!.at === path} fallback={<span class="ed-label">{baseOf(path)}</span>}>
                    <NameInput value={baseOf(path)} label="New name" onDone={named} />
                  </Show>
                  <button class="icon-btn tiny" tabindex="-1" title={`More for ${baseOf(path)}`} onClick={(e) => (e.stopPropagation(), setMenu({ path, anchor: e.currentTarget }))}>
                    <Icon name="more" size={14} />
                  </button>
                </div>
                <Show when={isFolder(path) && ed.expanded().has(path)}>
                  <DraftRow at={path} level={depth(path) + 1} />
                  <Show when={ed.folders[path]?.more}><div class="muted ed-none">{ed.folders[path]!.more} more not shown. Find them by name above.</div></Show>
                </Show>
              </>
            )}
          </For>
          <Show when={ed.folders[""] && !ed.folders[""]!.error && !rows().length && !draft()}><div class="muted ed-none">This folder is empty</div></Show>
        </div>
      </Show>
      <Show when={menu()} keyed>
        {(m) => (
          <Menu anchor={m.anchor} onClose={() => setMenu(undefined)} width={190} align="right">
            <Show when={isFolder(m.path)}>
              <button class="menu-item" role="menuitem" onClick={() => start("file", m.path)}><Icon name="plus" size={15} /> New file</button>
              <button class="menu-item" role="menuitem" onClick={() => start("folder", m.path)}><Icon name="folder" size={15} /> New folder</button>
            </Show>
            <Show when={!isFolder(m.path)}>
              <a class="menu-item" role="menuitem" href={fileUrl(`${ed.dir}/${m.path}`, true)} download="" onClick={() => setMenu(undefined)}><Icon name="download" size={15} /> Download</a>
            </Show>
            <button class="menu-item" role="menuitem" onClick={() => start("rename", m.path)}><Icon name="pencil" size={15} /> Rename</button>
            <button class="menu-item danger" role="menuitem" onClick={() => void remove(m.path)}><Icon name="trash" size={15} /> Delete</button>
          </Menu>
        )}
      </Show>
    </div>
  )
}

/** What is on disk, and yours. */
function Compare(props: { editor: Editor; tab: Tab }) {
  let host!: HTMLDivElement
  let made: { text: () => string; destroy: () => void } | undefined
  let gone = false
  const path = props.tab.path
  const [narrow, setNarrow] = createSignal(false)
  onMount(async () => {
    const { compare } = await import("../editor/setup")
    if (gone) return
    setNarrow(host.clientWidth < 640)
    made = compare(host, { path, ...props.editor.versions(path), narrow: narrow() })
  })
  onCleanup(() => ((gone = true), made?.destroy()))
  return (
    <div class="ed-compare">
      <div class="ed-note">
        <span><b>This file changed while you were editing it.</b> {narrow() ? "Red is what the file has, green is yours." : "The file is on the left, yours on the right."} You can take single changes from it, and edit yours.</span>
        <div class="row">
          <button class="btn small" onClick={() => props.editor.cancelCompare(path)}>Back</button>
          <button class="btn small" onClick={() => void props.editor.finishCompare(path)}>Use the one on disk</button>
          <button class="btn small primary" onClick={() => made && void props.editor.finishCompare(path, made.text())}>Save mine</button>
        </div>
      </div>
      <div class="ed-host" ref={host} />
    </div>
  )
}

function CodeView(props: { editor: Editor }) {
  let host!: HTMLDivElement
  let gone = false
  onMount(async () => {
    const { EditorView } = await import("../editor/setup")
    if (!gone) props.editor.attach(new EditorView({ parent: host }))
  })
  onCleanup(() => ((gone = true), props.editor.detach()))
  createEffect(() => (props.editor.active(), props.editor.tab(props.editor.active() ?? "")?.kind, props.editor.place()))
  return <div class="ed-host" ref={host} />
}

export function AllFiles(props: { dir: string; changes: number }) {
  const ed = editorFor(props.dir)
  const tab = createMemo(() => ed.tabs.find((t) => t.path === ed.active()))
  const [browsing, setBrowsing] = createSignal(!ed.active()) // narrow panels show the tree or the file
  const open = (path: string) => (setBrowsing(false), void ed.open(path))
  const comment = async () => {
    const { commentOn } = await import("../editor/setup")
    if (ed.view()) commentOn(ed.view()!)
  }
  async function close(t: Tab) {
    if (t.dirty) {
      const ok = await confirm({ title: `Close ${baseOf(t.path)} without saving?`, body: "The changes you made to it are lost.", ok: "Close without saving", danger: true })
      if (!ok) return
    }
    ed.close(t.path)
    if (!ed.tabs.length) setBrowsing(true)
  }
  // What the agent did, or anything else: the open file and the folders follow.
  const look = () => ed.active() && void ed.check(ed.active()!)
  createEffect(on(() => props.changes, () => (look(), void ed.refresh()), { defer: true }))
  createEffect(on(ed.active, look, { defer: true }))
  const stop = pollVisible(look, 4000)
  onCleanup(() => stop())
  return (
    <div class={`ed ${browsing() ? "browsing" : ""}`}>
      <Tree editor={ed} onOpen={open} />
      <div class="ed-main">
        <div class="ed-tabs">
          <button class="icon-btn ed-back" title="Show the files" onClick={() => setBrowsing(true)}><Icon name="folder" size={16} /></button>
          <div class="ed-tablist" role="tablist" aria-label="Open files">
            <For each={ed.tabs}>
              {(t) => (
                <div class={`ed-tab ${ed.active() === t.path ? "on" : ""}`} onAuxClick={(e) => e.button === 1 && void close(t)}>
                  <button role="tab" aria-selected={ed.active() === t.path} title={t.path} onClick={() => ed.show(t.path)}>{baseOf(t.path)}</button>
                  <button class={`ed-close ${t.dirty ? "dirty" : ""}`} title={t.dirty ? `Close ${baseOf(t.path)} (not saved)` : `Close ${baseOf(t.path)}`} onClick={() => void close(t)}>
                    <Icon name="x" size={12} />
                  </button>
                </div>
              )}
            </For>
          </div>
          <Show when={tab()?.kind === "text" && !tab()!.comparing}>
            <button class="icon-btn" title="Comment on the selected lines (Ctrl+Alt+C)" onClick={() => void comment()}><Icon name="chat" size={16} /></button>
            <Show when={!tab()!.readonly}>
              <button class="btn small" disabled={tab()!.saving || (!tab()!.dirty && tab()!.disk !== "gone")} onClick={() => void ed.save(tab()!.path)} title="Save (Ctrl+S)">{tab()!.saving ? "Saving…" : "Save"}</button>
            </Show>
          </Show>
        </div>
        <Show when={tab()} fallback={<div class="ap-empty"><b>Pick a file</b><span>Look at it, change it, or comment on its lines for the agent.</span></div>}>
          {(t) => (
            <>
              <Show when={t().error}><div class="notice err">{t().error}</div></Show>
              <Show when={t().masked}>
                <div class="ed-note"><span>This file seems to hold secrets, so they are hidden and it can't be edited.</span><button class="btn small" onClick={() => void ed.open(t().path, true)}>Show and edit</button></div>
              </Show>
              <Show when={t().readonly && !t().masked}><div class="ed-note"><span>Read-only: files over 2 MB can't be edited here.</span></div></Show>
              <Show when={t().disk === "changed" && !t().comparing}>
                <div class="ed-note warn"><span>This file changed on disk since you started editing.</span><button class="btn small" onClick={() => void ed.startCompare(t().path)}>Compare</button></div>
              </Show>
              <Show when={t().disk === "gone"}>
                <div class="ed-note warn"><span>This file was deleted or moved.{t().readonly ? "" : " Save puts yours back."}</span></div>
              </Show>
              <Show when={!t().kind && !t().error}><div class="muted ed-none">Loading…</div></Show>
              <Show when={t().kind && t().kind !== "text"}>
                <div class="ed-other">
                  <Show when={t().kind !== "binary" && t().kind !== "large"} fallback={
                    <div class="ap-empty"><b>{t().kind === "large" ? "Too big to open here" : "Not a text file"}</b><span>{formatSize(t().size ?? 0)}</span><a class="btn small" href={fileUrl(`${ed.dir}/${t().path}`, true)} download=""><Icon name="download" size={14} /> Download</a></div>
                  }>
                    <FilePreview file={{ path: `${ed.dir}/${t().path}`, name: baseOf(t().path), kind: t().kind as "image" }} height="100%" />
                  </Show>
                </div>
              </Show>
              <Show when={t().comparing ? t().path : undefined} keyed>{(_) => <Compare editor={ed} tab={t()} />}</Show>
            </>
          )}
        </Show>
        {/* Kept while other kinds of files show, so it needn't be built again for each. */}
        <Show when={ed.tabs.some((t) => t.kind === "text")}>
          <div class="ed-code" hidden={tab()?.kind !== "text" || tab()?.comparing}><CodeView editor={ed} /></div>
        </Show>
      </div>
    </div>
  )
}
