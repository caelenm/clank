// The editor itself: CodeMirror 6 with VS Code's shortcuts and colours. Loaded when a file is first
// opened, and each language when it is first needed.
import { autocompletion, closeBrackets, type CompletionSource } from "@codemirror/autocomplete"
import { history } from "@codemirror/commands"
import { bracketMatching, foldGutter, indentOnInput, indentUnit, LanguageDescription } from "@codemirror/language"
import { languages } from "@codemirror/language-data"
import { linter, lintGutter, type Diagnostic } from "@codemirror/lint"
import { MergeView, unifiedMergeView } from "@codemirror/merge"
import { highlightSelectionMatches, search } from "@codemirror/search"
import { Compartment, EditorState, type Extension } from "@codemirror/state"
import { crosshairCursor, drawSelection, dropCursor, EditorView, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars, keymap, lineNumbers, rectangularSelection } from "@codemirror/view"
import { showMinimap } from "@replit/codemirror-minimap"
import { vscodeKeymap } from "@replit/codemirror-vscode-keymap"
import { vscodeDarkInit } from "@uiw/codemirror-theme-vscode"
import { tsAutocompleteWorker, tsFacetWorker, tsHoverWorker, tsSyncWorker } from "@valtown/codemirror-ts"
import * as Comlink from "comlink"
import type { RelatedFiles } from "../lib/api"
import { asFile, indentOf, lineEnding, smallestChange } from "./change"
import { comments, commentOn } from "./comments"
import type { TsWorker } from "./ts.worker"
import { wordSource } from "./words"

export { commentOn, EditorState, EditorView, smallestChange }

const SCRIPT = /\.([mc]?[jt]s|[jt]sx)$/i
const SMALL = 500_000 // above this, only the plain editor: no suggestions, no overview

const theme = [
  vscodeDarkInit({ settings: { background: "transparent", gutterBackground: "var(--bg-main)", fontFamily: "var(--font-mono)" } }),
  EditorView.theme({ "&": { height: "100%", fontSize: "13px" }, ".cm-scroller": { lineHeight: "1.55" } }, { dark: true }),
]

const base = (): Extension => [
  lineNumbers(),
  highlightActiveLineGutter(),
  highlightSpecialChars(),
  history(),
  foldGutter(),
  drawSelection(),
  dropCursor(),
  EditorState.allowMultipleSelections.of(true),
  indentOnInput(),
  bracketMatching(),
  closeBrackets(),
  rectangularSelection(),
  crosshairCursor(),
  highlightActiveLine(),
  highlightSelectionMatches(),
  search({ top: true }),
  keymap.of(vscodeKeymap),
  theme,
]

// ---- TypeScript: one worker, on one project at a time

let ts: { worker: Worker; api: Comlink.Remote<TsWorker>; key?: string; ready: Promise<unknown> } | undefined

/** Gives the worker a file's project. Its files are named from the folder's root. */
async function openScript(dir: string, path: string, text: string, related: (path: string, text: string) => Promise<RelatedFiles>) {
  const found = await related(path, text).catch((): RelatedFiles => ({ files: [], paths: {} }))
  if (!ts) {
    const worker = new Worker(new URL("./ts.worker.ts", import.meta.url), { type: "module", name: "clank-typescript" })
    ts = { worker, api: Comlink.wrap<TsWorker>(worker), ready: Promise.resolve() }
  }
  const key = JSON.stringify([dir, found.paths])
  if (ts.key !== key) {
    ts.key = key
    ts.ready = ts.api.open(found.paths)
  }
  await ts.ready
  await ts.api.add([...found.files.map((f) => ({ path: `/${f.path}`, text: f.text })), { path: `/${path}`, text }])
  return ts.api
}

function scriptTools(api: Comlink.Remote<TsWorker>, path: string, words: CompletionSource): Extension {
  const at = `/${path}`
  const types = tsAutocompleteWorker()
  return [
    tsFacetWorker.of({ worker: api as never, path: at }),
    tsSyncWorker(),
    tsHoverWorker(),
    autocompletion({ override: [async (context) => (await types(context)) ?? (context.explicit ? words(context) : null)] }),
    linter(async (view): Promise<Diagnostic[]> => {
      const size = view.state.doc.length
      return (await api.syntax(at)).filter((d) => d.from <= size).map((d) => ({ ...d, to: Math.min(d.to, size), severity: "error" as const }))
    }),
    lintGutter(),
  ]
}

export type OpenOptions = {
  dir: string
  path: string
  text: string
  readonly: boolean
  minimap: boolean
  onChange: (state: EditorState) => void
  onSave: () => void
  onFind: () => void
  onComment: (c: { from: number; to: number; code: string; note: string }) => void
  /** The other open files' text, for words. */
  others: () => string[]
  related: (path: string, text: string) => Promise<RelatedFiles>
}

/** Only \n ends a line in a file that mixes line endings; elsewhere any of them does. */
const endings = (text: string) => (lineEnding(text) === "mixed" ? EditorState.lineSeparator.of("\n") : [])

/** A file's editor state, and `load`, which brings its language to the view it is shown in. */
export function openState(o: OpenOptions) {
  const language = new Compartment()
  const tools = new Compartment()
  const rights = new Compartment()
  const small = o.text.length < SMALL
  const words = wordSource(o.others)
  const state = EditorState.create({
    doc: o.text,
    extensions: [
      endings(o.text),
      indentUnit.of(indentOf(o.text)),
      EditorState.tabSize.of(4),
      keymap.of([
        { key: "Mod-s", run: () => (o.onSave(), true), preventDefault: true },
        { key: "Mod-p", run: () => (o.onFind(), true), preventDefault: true },
      ]),
      base(),
      comments(o.onComment),
      EditorView.contentAttributes.of({ "aria-label": `Editing ${o.path}` }),
      rights.of(o.readonly ? [EditorState.readOnly.of(true), EditorView.editable.of(false), EditorView.contentAttributes.of({ tabindex: "0" })] : []),
      language.of([]),
      tools.of(small && !o.readonly ? [autocompletion(), EditorState.languageData.of(() => [{ autocomplete: words }])] : []),
      o.minimap && small ? showMinimap.of({ create: () => ({ dom: document.createElement("div") }), displayText: "blocks", showOverlay: "always" }) : [],
      EditorView.updateListener.of((u) => u.docChanged && o.onChange(u.state)),
    ],
  })
  let loaded = false
  async function load(view: EditorView, current: () => boolean) {
    if (loaded || !small) return
    loaded = true
    const name = o.path.split("/").at(-1)!
    const found = LanguageDescription.matchFilename(languages, name)
    const support = await found?.load().catch(() => undefined)
    // Another file may be in the view by now: this one's language waits for its next turn.
    if (!current()) return void (loaded = false)
    if (support) view.dispatch({ effects: language.reconfigure(support) })
    if (o.readonly || !SCRIPT.test(name)) return
    const api = await openScript(o.dir, o.path, view.state.doc.toString(), o.related).catch(() => undefined)
    if (!current()) return void (loaded = false)
    if (api) view.dispatch({ effects: tools.reconfigure(scriptTools(api, o.path, words)) })
  }
  return { state, load }
}

/** Beside each difference in the narrow view. "Accept" and "reject" would leave you guessing whose is whose. */
function chunkButton(type: "accept" | "reject", action: (e: MouseEvent) => void) {
  const b = document.createElement("button")
  b.name = type
  b.type = "button"
  b.textContent = type === "accept" ? "Keep mine" : "Take the disk's"
  b.onmousedown = action
  return b
}

/** Two versions of a file: what is on disk, and yours, which can take pieces of the other. */
export function compare(parent: HTMLElement, o: { path: string; disk: string; mine: string; narrow: boolean }) {
  const language = new Compartment()
  const shared = [base(), language.of([]), endings(o.mine), EditorView.lineWrapping]
  const views: EditorView[] = []
  let mine: EditorView
  let destroy: () => void
  if (o.narrow) {
    mine = new EditorView({ parent, doc: o.mine, extensions: [shared, unifiedMergeView({ original: o.disk, mergeControls: chunkButton })] })
    views.push(mine)
    destroy = () => mine.destroy()
  } else {
    const merge = new MergeView({
      parent,
      a: { doc: o.disk, extensions: [shared, EditorState.readOnly.of(true), EditorView.editable.of(false)] },
      b: { doc: o.mine, extensions: shared },
      revertControls: "a-to-b",
      collapseUnchanged: { margin: 3, minSize: 6 },
    })
    mine = merge.b
    views.push(merge.a, merge.b)
    destroy = () => merge.destroy()
  }
  void LanguageDescription.matchFilename(languages, o.path.split("/").at(-1)!)?.load().then((support) => views.forEach((v) => v.dom.isConnected && v.dispatch({ effects: language.reconfigure(support) })), () => {})
  return { text: () => asFile(mine.state.doc.toString(), lineEnding(o.mine)), destroy }
}
