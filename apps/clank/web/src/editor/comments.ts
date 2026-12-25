// Comments on lines: a blue + beside the line you point at. Press it (or drag over a few lines, or
// select them first), write, and the note goes into the message box with the lines it is about.
import { StateEffect, StateField, type EditorState } from "@codemirror/state"
import { Decoration, EditorView, gutter, GutterMarker, keymap, WidgetType, type DecorationSet } from "@codemirror/view"

type Range = { from: number; to: number } // line numbers
const hover = StateEffect.define<number>()
const mark = StateEffect.define<Range | undefined>()
const openBox = StateEffect.define<Range | undefined>()

class Plus extends GutterMarker {
  toDOM() {
    const el = document.createElement("span")
    el.className = "cm-comment-add"
    el.textContent = "+"
    el.title = "Comment on this line (drag for more)"
    return el
  }
}
const plus = new Plus()
const hovered = StateField.define<number>({
  create: () => 0,
  update: (v, tr) => tr.effects.reduce((n, e) => (e.is(hover) ? e.value : n), v),
})

/** The lines selected, or the one the cursor is on. */
export function selectedLines(state: EditorState): Range {
  const { from, to, empty } = state.selection.main
  const last = state.doc.lineAt(to)
  // A selection that ends at the start of a line doesn't include it.
  return { from: state.doc.lineAt(from).number, to: !empty && last.from === to && to > from ? last.number - 1 : last.number }
}

export function commentOn(view: EditorView, range = selectedLines(view.state)) {
  view.dispatch({ effects: [openBox.of(range), EditorView.scrollIntoView(view.state.doc.line(range.to).to, { y: "nearest", yMargin: 160 })] })
  return true
}

export function comments(send: (c: { from: number; to: number; code: string; note: string }) => void) {
  class Box extends WidgetType {
    constructor(readonly range: Range) {
      super()
    }
    eq(other: Box) {
      return other.range.from === this.range.from && other.range.to === this.range.to
    }
    get estimatedHeight() {
      return 120
    }
    ignoreEvent() {
      return true
    }
    toDOM(view: EditorView) {
      const { from, to } = this.range
      const form = document.createElement("form")
      form.className = "cm-comment-box"
      const label = document.createElement("label")
      label.textContent = from === to ? `Comment on line ${from}` : `Comment on lines ${from}-${to}`
      const text = document.createElement("textarea")
      text.rows = 2
      text.placeholder = "What should the agent know or do here?"
      label.append(text)
      const row = document.createElement("div")
      const button = (name: string, cls: string, type: "button" | "submit") => Object.assign(document.createElement("button"), { type, className: cls, textContent: name })
      const cancel = button("Cancel", "btn small", "button")
      const add = button("Add to message", "btn small primary", "submit")
      row.append(cancel, add)
      form.append(label, row)
      const close = () => {
        view.dispatch({ effects: openBox.of(undefined) })
        view.focus()
      }
      cancel.onclick = close
      form.onsubmit = (e) => {
        e.preventDefault()
        if (!text.value.trim()) return text.focus()
        const doc = view.state.doc
        const end = Math.min(to, doc.lines)
        send({ from, to: end, code: doc.sliceString(doc.line(Math.min(from, end)).from, doc.line(end).to), note: text.value })
        close()
      }
      form.onkeydown = (e) => {
        if (e.key === "Escape") (e.preventDefault(), e.stopPropagation(), close())
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) (e.preventDefault(), form.requestSubmit())
      }
      requestAnimationFrame(() => text.focus({ preventScroll: true }))
      return form
    }
  }

  const lit = Decoration.line({ class: "cm-comment-line" })
  const draw = (state: EditorState, range: Range | undefined, box: boolean): DecorationSet => {
    if (!range) return Decoration.none
    const from = Math.min(range.from, range.to)
    const to = Math.min(Math.max(range.from, range.to), state.doc.lines)
    const out = []
    for (let n = from; n <= to; n++) out.push(lit.range(state.doc.line(n).from))
    if (box) out.push(Decoration.widget({ widget: new Box({ from, to }), block: true, side: 1 }).range(state.doc.line(to).to))
    return Decoration.set(out, true)
  }
  const field = StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(value, tr) {
      for (const e of tr.effects) {
        if (e.is(openBox)) return draw(tr.state, e.value, true)
        if (e.is(mark)) return draw(tr.state, e.value, false)
      }
      return tr.docChanged ? value.map(tr.changes) : value
    },
    provide: (f) => EditorView.decorations.from(f),
  })

  const lineAt = (view: EditorView, y: number) => view.state.doc.lineAt(view.lineBlockAtHeight(y - view.documentTop).from).number
  return [
    hovered,
    field,
    gutter({
      class: "cm-comment-gutter",
      // On the line you point at, and on the cursor's: there is no pointing with a finger.
      lineMarker: (view, line) => {
        const n = view.state.doc.lineAt(line.from).number
        return n === view.state.field(hovered) || (!view.state.field(hovered) && n === view.state.doc.lineAt(view.state.selection.main.head).number) ? plus : null
      },
      lineMarkerChange: (u) => u.selectionSet || u.docChanged || u.startState.field(hovered) !== u.state.field(hovered),
      initialSpacer: () => plus,
      domEventHandlers: {
        pointerdown(view, block, event) {
          const e = event as PointerEvent
          if (e.button) return false
          e.preventDefault()
          const start = view.state.doc.lineAt(block.from).number
          const picked = selectedLines(view.state)
          let range = !view.state.selection.main.empty && start >= picked.from && start <= picked.to ? picked : { from: start, to: start }
          const move = (m: PointerEvent) => {
            const to = lineAt(view, m.clientY)
            if (to === range.to && start === range.from) return
            if (to !== start) range = { from: start, to }
            view.dispatch({ effects: mark.of(range) })
          }
          const up = () => {
            window.removeEventListener("pointermove", move)
            window.removeEventListener("pointerup", up)
            window.removeEventListener("pointercancel", up)
            commentOn(view, { from: Math.min(range.from, range.to), to: Math.max(range.from, range.to) })
          }
          window.addEventListener("pointermove", move)
          window.addEventListener("pointerup", up)
          window.addEventListener("pointercancel", up)
          return true
        },
      },
    }),
    EditorView.domEventHandlers({
      mousemove(e, view) {
        const n = lineAt(view, e.clientY)
        if (n !== view.state.field(hovered)) view.dispatch({ effects: hover.of(n) })
      },
      mouseleave(_, view) {
        if (view.state.field(hovered)) view.dispatch({ effects: hover.of(0) })
      },
    }),
    keymap.of([{ key: "Mod-Alt-c", run: (view) => commentOn(view), preventDefault: true }]),
  ]
}
