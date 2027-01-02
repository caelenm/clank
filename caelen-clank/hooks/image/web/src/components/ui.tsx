// Small shared pieces: anchored menus, modal dialogs, switches, confirm.
import { createSignal, For, onCleanup, onMount, Show, type JSX, type ParentProps } from "solid-js"
import { Portal } from "solid-js/web"

// Portals are siblings in the document. Only the uppermost layer should
// handle Escape or Tab, particularly for confirmations over Settings.
const layers: HTMLElement[] = []
const focusable = 'button:enabled, input:enabled:not([type="hidden"]), select:enabled, textarea:enabled, a[href], [tabindex="0"]'

function mountLayer(el: HTMLElement, close: () => void, anchor?: HTMLElement) {
  const previous = anchor ?? document.activeElement as HTMLElement | null
  layers.push(el)
  const controls = () => [...el.querySelectorAll<HTMLElement>(focusable)].filter(x => x.getClientRects().length)
  // Solid applies the menu position (and removes visibility:hidden) after
  // mount. Wait for that update before focusing or measuring controls.
  queueMicrotask(() => {
    if (layers.at(-1) !== el) return
    const preferred = el.querySelector<HTMLElement>("[autofocus], button.sel:enabled, [aria-current=page]")
    const initial = preferred?.getClientRects().length ? preferred : controls()[0] ?? el
    initial.focus({ preventScroll: true })
    if (anchor) initial.scrollIntoView({ block: "nearest" })
  })

  function key(e: KeyboardEvent) {
    if (layers.at(-1) !== el || e.isComposing || e.defaultPrevented) return
    if (e.key === "Escape") {
      e.preventDefault()
      e.stopPropagation()
      close()
      return
    }
    if (e.key === "Tab") {
      if (anchor) return close()
      const items = controls()
      const edge = e.shiftKey ? items[0] : items.at(-1)
      if (document.activeElement === edge || !items.includes(document.activeElement as HTMLElement)) {
        e.preventDefault()
        const target = e.shiftKey ? items.at(-1) : items[0]
        target?.focus()
      }
      return
    }
    if (!anchor || e.altKey || e.ctrlKey || e.metaKey || !el.contains(e.target as Node)) return
    if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) return
    if (e.target instanceof HTMLInputElement && (e.key === "Home" || e.key === "End")) return
    const items = controls()
    if (!items.length) return
    const i = items.indexOf(document.activeElement as HTMLElement)
    const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1
      : (i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length
    e.preventDefault()
    items[next].focus()
  }
  document.addEventListener("keydown", key, true)
  onCleanup(() => {
    document.removeEventListener("keydown", key, true)
    const top = layers.at(-1) === el
    layers.splice(layers.indexOf(el), 1)
    if (top && (el.contains(document.activeElement) || document.activeElement === document.body)) {
      previous?.focus({ preventScroll: true })
    }
  })
}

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
    mountLayer(el, props.onClose, props.anchor)
    const scrolled = (e: Event) => {
      if (e.target instanceof Element && e.target.contains(props.anchor)) props.onClose()
    }
    document.addEventListener("scroll", scrolled, true)
    const observer = new ResizeObserver(place)
    observer.observe(el)
    observer.observe(props.anchor)
    document.addEventListener("pointerdown", down, true)
    window.addEventListener("resize", place)
    onCleanup(() => {
      document.removeEventListener("pointerdown", down, true)
      document.removeEventListener("scroll", scrolled, true)
      observer.disconnect()
      window.removeEventListener("resize", place)
    })
  })
  return (
    <Portal>
      <div ref={el} class="menu" tabindex="-1" style={{ ...pos(), ...(props.width ? { width: `${props.width}px` } : {}) }} role="menu">
        {props.children}
      </div>
    </Portal>
  )
}

export function Modal(props: ParentProps<{ onClose: () => void; small?: boolean; label: string }>) {
  let el!: HTMLDivElement
  onMount(() => mountLayer(el, props.onClose))
  return (
    <Portal>
      <div class="modal-back" onPointerDown={(e) => e.target === e.currentTarget && props.onClose()}>
        <div ref={el} tabindex="-1" class={`modal ${props.small ? "small" : ""}`} role="dialog" aria-modal="true" aria-label={props.label}>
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
              <button class="btn" autofocus={c().danger} onClick={() => close(false)}>{c().cancel ?? "Cancel"}</button>
              <button class={`btn ${c().danger ? "danger" : "primary"}`} autofocus={!c().danger} onClick={() => close(true)}>
                {c().ok}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </Show>
  )
}

type Choice = { value: string; label: string; hint?: string }
const [choiceState, setChoiceState] = createSignal<{ title: string; body: string; options: Choice[]; resolve: (value?: string) => void }>()

/** One of a few, or undefined when it is closed without picking. */
export function choose(opts: { title: string; body: string; options: Choice[] }) {
  return new Promise<string | undefined>((resolve) => setChoiceState({ ...opts, resolve }))
}

export function ChoiceHost() {
  const close = (value?: string) => {
    choiceState()?.resolve(value)
    setChoiceState(undefined)
  }
  return (
    <Show when={choiceState()}>
      {(c) => (
        <Modal small label={c().title} onClose={() => close()}>
          <div class="modal-body">
            <h3>{c().title}</h3>
            <p class="lede">{c().body}</p>
            <div class="choices">
              <For each={c().options}>
                {(o, i) => (
                  <button class="menu-item" autofocus={i() === 0} onClick={() => close(o.value)}>
                    <span class="grow">{o.label}</span> <Show when={o.hint}><span class="r">{o.hint}</span></Show>
                  </button>
                )}
              </For>
            </div>
            <div class="row" style={{ "justify-content": "flex-end" }}>
              <button class="btn" onClick={() => close()}>Cancel</button>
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
