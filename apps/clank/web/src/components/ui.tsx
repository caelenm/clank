// Small shared pieces: anchored menus, modal dialogs, switches, confirm.
import { createSignal, onCleanup, onMount, Show, type JSX, type ParentProps } from "solid-js"
import { Portal } from "solid-js/web"

/** A menu anchored to `anchor`, opening upward when there is more room above (the chips sit at the bottom). */
export function Menu(props: ParentProps<{ anchor: HTMLElement; onClose: () => void; align?: "left" | "right"; width?: number }>) {
  let el!: HTMLDivElement
  const [pos, setPos] = createSignal<JSX.CSSProperties>({ visibility: "hidden" })
  const place = () => {
    const r = props.anchor.getBoundingClientRect()
    const vw = window.innerWidth
    const vh = window.innerHeight
    const w = Math.min(el.offsetWidth || props.width || 260, vw - 16)
    let left = props.align === "right" ? r.right - w : r.left
    left = Math.max(8, Math.min(left, vw - w - 8))
    const above = r.top > vh - r.bottom
    setPos(
      above
        ? { left: `${left}px`, bottom: `${vh - r.top + 6}px`, "max-height": `${Math.min(440, r.top - 16)}px` }
        : { left: `${left}px`, top: `${r.bottom + 6}px`, "max-height": `${Math.min(440, vh - r.bottom - 16)}px` },
    )
  }
  onMount(() => {
    place()
    const down = (e: PointerEvent) => {
      if (!el.contains(e.target as Node) && !props.anchor.contains(e.target as Node)) props.onClose()
    }
    const key = (e: KeyboardEvent) => e.key === "Escape" && props.onClose()
    document.addEventListener("pointerdown", down, true)
    document.addEventListener("keydown", key)
    window.addEventListener("resize", place)
    onCleanup(() => {
      document.removeEventListener("pointerdown", down, true)
      document.removeEventListener("keydown", key)
      window.removeEventListener("resize", place)
    })
  })
  return (
    <Portal>
      <div ref={el} class="menu" style={{ ...pos(), ...(props.width ? { width: `${props.width}px` } : {}) }} role="menu">
        {props.children}
      </div>
    </Portal>
  )
}

/** The dialogs on screen, the one in front last. */
const open: object[] = []

export function Modal(props: ParentProps<{ onClose: () => void; small?: boolean; label: string }>) {
  // Escape closes the dialog in front only: a question over Settings must not take Settings with it.
  onMount(() => {
    const me = {}
    open.push(me)
    const key = (e: KeyboardEvent) => e.key === "Escape" && open.at(-1) === me && props.onClose()
    document.addEventListener("keydown", key)
    onCleanup(() => {
      document.removeEventListener("keydown", key)
      open.splice(open.indexOf(me), 1)
    })
  })
  return (
    <Portal>
      <div class="modal-back" onPointerDown={(e) => e.target === e.currentTarget && props.onClose()}>
        <div class={`modal ${props.small ? "small" : ""}`} role="dialog" aria-modal="true" aria-label={props.label}>
          {props.children}
        </div>
      </div>
    </Portal>
  )
}

export function Switch(props: { on: boolean; onChange: (on: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      class={`switch ${props.on ? "on" : ""}`}
      role="switch"
      aria-checked={props.on}
      aria-label={props.label}
      disabled={props.disabled}
      onClick={() => props.onChange(!props.on)}
    />
  )
}

const [confirmState, setConfirmState] = createSignal<{
  title: string
  body: string
  ok: string
  cancel?: string
  danger?: boolean
  resolve: (ok: boolean) => void
}>()

export function confirm(opts: { title: string; body: string; ok?: string; cancel?: string; danger?: boolean }) {
  return new Promise<boolean>((resolve) => setConfirmState({ ok: "Continue", ...opts, resolve }))
}

export function ConfirmHost() {
  const close = (ok: boolean) => {
    confirmState()?.resolve(ok)
    setConfirmState(undefined)
  }
  return (
    <Show when={confirmState()}>
      {(c) => (
        <Modal small label={c().title} onClose={() => close(false)}>
          <div class="modal-body">
            <h3>{c().title}</h3>
            <p class="lede" style={{ "white-space": "pre-wrap" }}>{c().body}</p>
            <div class="row" style={{ "justify-content": "flex-end" }}>
              <button class="btn" onClick={() => close(false)}>{c().cancel ?? "Cancel"}</button>
              <button class={`btn ${c().danger ? "danger" : "primary"}`} autofocus onClick={() => close(true)}>
                {c().ok}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </Show>
  )
}

const [promptState, setPromptState] = createSignal<{ title: string; value: string; resolve: (v?: string) => void }>()

export function ask(title: string, value = "") {
  return new Promise<string | undefined>((resolve) => setPromptState({ title, value, resolve }))
}

export function AskHost() {
  let input!: HTMLInputElement
  const close = (v?: string) => {
    promptState()?.resolve(v)
    setPromptState(undefined)
  }
  return (
    <Show when={promptState()}>
      {(p) => (
        <Modal small label={p().title} onClose={() => close()}>
          <form
            class="modal-body"
            onSubmit={(e) => {
              e.preventDefault()
              close(input.value)
            }}
          >
            <h3 style={{ "margin-bottom": "12px" }}>{p().title}</h3>
            <input ref={input} class="input" value={p().value} autofocus />
            <div class="row" style={{ "justify-content": "flex-end", "margin-top": "14px" }}>
              <button type="button" class="btn" onClick={() => close()}>Cancel</button>
              <button type="submit" class="btn primary">Save</button>
            </div>
          </form>
        </Modal>
      )}
    </Show>
  )
}
