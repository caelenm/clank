// The files open in the editor, per folder: they stay, unsaved changes and all, while you look at
// another tab, session or page of clank. The editor's own state lives beside this in plain objects;
// what the interface shows of it (dirty, changed on disk…) is reactive.
import { createRoot, createSignal } from "solid-js"
import { createStore, produce } from "solid-js/store"
import type { EditorState, Text } from "@codemirror/state"
import type { EditorView } from "@codemirror/view"
import { gateway, type OpenedFile, type TreeEntry } from "../lib/api"
import { app, errorText } from "../lib/state"
import { insertIntoComposer } from "../lib/skills"
import { commentText } from "./comment-text"
import { asFile, lineEnding, smallestChange, type LineEnding } from "./change"

export type Tab = {
  path: string
  kind?: OpenedFile["kind"] // not there yet: loading
  size?: number
  dirty: boolean
  saving: boolean
  /** Shown masked: it can't be edited until you ask to see it. */
  masked: boolean
  readonly: boolean
  /** What happened to the file since it was opened, that you have to decide on. */
  disk?: "changed" | "gone"
  comparing: boolean
  error?: string
}
type Doc = {
  state: EditorState
  load: (view: EditorView, current: () => boolean) => Promise<void>
  saved: Text
  ending: LineEnding
  version?: string
  mark?: string
  shown: boolean
  scroll?: number
  disk?: { text: string; version?: string }
  again?: boolean
}
type Folder = { entries: TreeEntry[]; more: number; error?: string }

const parentOf = (p: string) => p.slice(0, Math.max(0, p.lastIndexOf("/")))
export const baseOf = (p: string) => p.slice(p.lastIndexOf("/") + 1)
const under = (p: string, folder: string) => p === folder || p.startsWith(`${folder}/`)
type Failure = Error & { status?: number; code?: string }

function create(dir: string) {
  const [tabs, setTabs] = createStore<Tab[]>([])
  const [active, setActive] = createSignal<string>()
  const [folders, setFolders] = createStore<Record<string, Folder | undefined>>({})
  const [expanded, setExpanded] = createSignal<ReadonlySet<string>>(new Set(), { equals: false })
  const [finds, askFind] = createSignal(0)
  const docs = new Map<string, Doc>()
  let view: EditorView | undefined
  let shown: string | undefined // the file in `view`

  const tab = (path: string) => tabs.find((t) => t.path === path)
  const patch = (path: string, next: Partial<Tab>) => setTabs((t) => t.path === path, next)
  const stateOf = (path: string) => (shown === path && view ? view.state : docs.get(path)?.state)
  const textOf = (path: string) => asFile(stateOf(path)?.doc.toString() ?? "", docs.get(path)?.ending ?? "\n")
  const settle = (path: string) => {
    const doc = docs.get(path)
    if (doc) patch(path, { dirty: !stateOf(path)!.doc.eq(doc.saved) })
  }

  async function read(path: string, show: boolean) {
    const file = await gateway.edit.open(dir, path, { show })
    if (!tab(path)) return
    if (file.kind !== "text") return patch(path, { kind: file.kind, size: file.size, error: undefined })
    const { openState } = await import("./setup")
    if (!tab(path)) return
    const masked = Boolean(file.secret && !show)
    const readonly = !file.version
    const { state, load } = openState({
      dir,
      path,
      text: file.text ?? "",
      readonly,
      minimap: window.innerWidth >= 1100,
      onChange: () => settle(path),
      onSave: () => void save(path),
      onFind: () => askFind((n) => n + 1),
      onComment: (c) => {
        insertIntoComposer(commentText({ ...c, path, unsaved: tab(path)?.dirty }), { append: true })
        app.toast("Added to your message")
      },
      others: () => [...docs].filter(([p]) => p !== path).map(([p]) => stateOf(p)!.doc.toString()),
      related: (p, text) => gateway.edit.related(dir, p, text),
    })
    docs.set(path, { state, load, saved: state.doc, ending: lineEnding(file.text ?? ""), version: file.version, mark: file.mark, shown: show })
    // Set last: the interface shows the editor as soon as the kind is known.
    if (shown === path) shown = undefined
    patch(path, { kind: "text", size: file.size, masked, readonly, dirty: false, disk: undefined, comparing: false, error: undefined })
    if (view && active() === path) place()
  }

  /** Opens a file (or goes to it). `show`: as it is, secrets too. */
  async function open(path: string, show = false) {
    if (!tab(path)) setTabs(tabs.length, { path, dirty: false, saving: false, masked: false, readonly: false, comparing: false })
    else if (!show && tab(path)!.kind) {
      setActive(path)
      return void check(path)
    }
    setActive(path)
    await read(path, show).catch((e) => patch(path, { error: errorText(e) }))
  }

  function drop(path: string) {
    const i = tabs.findIndex((t) => t.path === path)
    if (i < 0) return
    if (active() === path) setActive(tabs[i + 1]?.path ?? tabs[i - 1]?.path)
    docs.delete(path)
    if (shown === path) shown = undefined
    setTabs(produce((all) => void all.splice(i, 1)))
  }

  /** Puts new text in a file's editor, keeping the cursor, the scroll and the undo steps. */
  function put(path: string, text: string) {
    const state = stateOf(path)
    if (!state) return
    const change = smallestChange(state.doc.toString(), state.toText(text).toString())
    if (!change) return
    const spec = { changes: change, userEvent: "input.reload" }
    if (shown === path && view) view.dispatch(spec)
    else docs.get(path)!.state = state.update(spec).state
  }

  /** Whether the file is still what was opened: an untouched one follows the disk, a changed one asks. */
  async function check(path: string) {
    const doc = docs.get(path)
    const t = tab(path)
    if (!doc || !t || t.saving || t.comparing) return
    let file: OpenedFile
    try {
      file = await gateway.edit.open(dir, path, { show: doc.shown, known: doc.version ?? doc.mark })
    } catch (e) {
      if ((e as Failure).status === 404 && docs.get(path) === doc) patch(path, { disk: "gone" })
      return
    }
    // Saved, closed or opened anew while that was on its way: it says nothing about now.
    if (docs.get(path) !== doc || tab(path)?.saving || tab(path)?.comparing) return
    if (file.same) return patch(path, { disk: undefined })
    if (file.kind !== "text" || file.text === undefined || Boolean(file.version) !== Boolean(doc.version)) {
      return t.dirty ? patch(path, { disk: "changed" }) : void read(path, false).catch(() => {})
    }
    if (tab(path)!.dirty) {
      doc.disk = { text: file.text, version: file.version }
      return patch(path, { disk: "changed" })
    }
    accept(path, file.text, file.version, file.mark)
  }
  function accept(path: string, text: string, version?: string, mark?: string) {
    const doc = docs.get(path)!
    const state = stateOf(path)!
    if (lineEnding(text) !== doc.ending) return void read(path, doc.shown).catch(() => {})
    doc.version = version
    doc.mark = mark
    doc.disk = undefined
    doc.saved = state.toText(text)
    put(path, text)
    settle(path)
    patch(path, { disk: undefined, comparing: false })
  }

  const afterWrite = (r: { trust: boolean }) => {
    if (r.trust) app.toast("You changed this repo's opencode settings. clank asks you to trust them again before it uses them.")
  }

  async function save(path: string) {
    const doc = docs.get(path)
    const t = tab(path)
    if (!doc || !t || t.readonly || t.comparing) return
    if (t.saving) return void (doc.again = true)
    if (!t.dirty && !t.disk) return
    const state = stateOf(path)!
    const text = textOf(path)
    patch(path, { saving: true })
    try {
      const r = t.disk === "gone" ? await gateway.edit.create(dir, path, text) : await gateway.edit.save(dir, path, doc.version ?? "", text)
      doc.version = r.version
      doc.saved = state.doc
      patch(path, { disk: undefined, error: undefined })
      if (docs.has(path)) settle(path)
      afterWrite(r)
      if (t.disk === "gone") void loadFolder(parentOf(path))
    } catch (e) {
      const { code } = e as Failure
      if (code === "changed" || code === "exists") {
        patch(path, { saving: false, disk: "changed" })
        await startCompare(path)
      } else if (code === "gone") patch(path, { disk: "gone" })
      else app.toast(`Couldn't save ${baseOf(path)}: ${errorText(e)}`, true)
    } finally {
      patch(path, { saving: false })
      if (doc.again) {
        doc.again = false
        if (tab(path)?.dirty && !tab(path)?.disk) void save(path)
      }
    }
  }

  /** Fetches what is on disk now and shows it beside yours. */
  async function startCompare(path: string) {
    const doc = docs.get(path)
    if (!doc) return
    try {
      const file = await gateway.edit.open(dir, path, { show: true })
      if (file.kind !== "text" || file.text === undefined || !file.version) throw new Error("It isn't a text file any more. Copy what you need, then close it.")
      doc.disk = { text: file.text, version: file.version }
      patch(path, { comparing: true })
    } catch (e) {
      if ((e as Failure).status === 404) patch(path, { disk: "gone" })
      else app.toast(errorText(e), true)
    }
  }
  const versions = (path: string) => ({ disk: docs.get(path)?.disk?.text ?? "", mine: textOf(path) })
  /** Ends the comparison: `text` is yours as it is now, which replaces the file; without it the file on disk wins. */
  async function finishCompare(path: string, text?: string) {
    const doc = docs.get(path)
    if (!doc?.disk) return
    if (text === undefined) return accept(path, doc.disk.text, doc.disk.version)
    doc.version = doc.disk.version
    doc.saved = stateOf(path)!.toText(doc.disk.text)
    doc.disk = undefined
    put(path, text)
    settle(path)
    patch(path, { comparing: false, disk: undefined })
    await save(path)
  }
  const cancelCompare = (path: string) => patch(path, { comparing: false })

  // ---- the view

  function stash() {
    const doc = shown && docs.get(shown)
    if (doc && view) {
      doc.state = view.state
      doc.scroll = view.scrollDOM.scrollTop
    }
  }
  /** Shows the active file in the view. */
  function place() {
    const path = active()
    const doc = path && docs.get(path)
    if (!view || !doc || shown === path) return
    stash()
    shown = path
    view.setState(doc.state)
    const top = doc.scroll
    if (top) view.requestMeasure({ read: () => {}, write: (_, v) => void (v.scrollDOM.scrollTop = top) })
    const at = view
    void doc.load(at, () => view === at && shown === path)
  }
  function attach(next: EditorView) {
    view = next
    shown = undefined
    place()
  }
  function detach() {
    stash()
    view?.destroy()
    view = undefined
    shown = undefined
  }

  // ---- folders

  async function loadFolder(path: string) {
    try {
      const { entries, more } = await gateway.edit.tree(dir, path)
      setFolders(path, { entries, more, error: undefined })
    } catch (e) {
      // A folder that is gone leaves with its parent's next look.
      setFolders(path, path ? undefined : { entries: [], more: 0, error: errorText(e) })
      if (path) setExpanded((s) => new Set([...s].filter((p) => !under(p, path))))
    }
  }
  function toggle(path: string, on = !expanded().has(path)) {
    const next = new Set(expanded())
    if (on) {
      next.add(path)
      void loadFolder(path)
    } else next.delete(path)
    setExpanded(next)
  }
  const refresh = () => Promise.all(["", ...[...expanded()].filter((p) => folders[p])].map(loadFolder))
  function reveal(path: string) {
    for (let p = parentOf(path); p; p = parentOf(p)) if (!expanded().has(p)) toggle(p, true)
  }

  /** The folders down to a path, looked at again and opened: some of them may be new. */
  async function follow(path: string) {
    const above = [""]
    for (const part of parentOf(path).split("/").filter(Boolean)) above.push(above.at(-1) ? `${above.at(-1)}/${part}` : part)
    setExpanded(new Set([...expanded(), ...above.slice(1)]))
    await Promise.all(above.map(loadFolder))
  }

  async function make(path: string, folder: boolean) {
    afterWrite(await (folder ? gateway.edit.mkdir(dir, path) : gateway.edit.create(dir, path)))
    await follow(path)
    if (folder) toggle(path, true)
  }
  async function move(from: string, to: string) {
    const affected = tabs.filter((t) => under(t.path, from))
    if (affected.some((t) => t.dirty)) throw new Error("Save your changes to it first")
    afterWrite(await gateway.edit.move(dir, from, to))
    const at = active()
    for (const t of affected.map((t) => t.path)) {
      drop(t)
      void open(to + t.slice(from.length))
    }
    if (at && under(at, from)) setActive(to + at.slice(from.length))
    else if (at) setActive(at)
    if (expanded().has(from)) setExpanded(new Set([...expanded()].map((p) => (under(p, from) ? to + p.slice(from.length) : p))))
    await Promise.all([loadFolder(parentOf(from)), follow(to), ...[...expanded()].filter((p) => under(p, to)).map(loadFolder)])
  }
  async function remove(path: string) {
    afterWrite(await gateway.edit.remove(dir, path))
    for (const t of tabs.filter((t) => under(t.path, path)).map((t) => t.path)) drop(t)
    await loadFolder(parentOf(path))
  }

  return {
    dir, tabs, active, tab, open, close: drop, save, check, startCompare, versions, finishCompare, cancelCompare,
    attach, detach, place, view: () => view, folders, expanded, toggle, loadFolder, refresh, reveal, make, move, remove, finds, askFind,
    show: setActive,
  }
}

export type Editor = ReturnType<typeof create>
const editors = new Map<string, Editor>()
export function editorFor(dir: string): Editor {
  let e = editors.get(dir)
  if (!e) editors.set(dir, (e = createRoot(() => create(dir))))
  return e
}

/** The unsaved files, anywhere: leaving the page would lose them. */
export const unsaved = () => [...editors.values()].flatMap((e) => e.tabs.filter((t) => t.dirty).map((t) => `${e.dir}/${t.path}`))
window.addEventListener("beforeunload", (e) => {
  if (unsaved().length) e.preventDefault()
})
