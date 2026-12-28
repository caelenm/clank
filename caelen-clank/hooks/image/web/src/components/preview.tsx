// The side panel's Preview tab: the app you're building, running. It starts the project's dev
// server in the sandbox and shows it in the sandbox's own Chromium, as pictures that take your
// clicks and keys. The agent, with its App preview tool, sees and uses the same page.
//
// Everything about the page (pictures, titles, console lines) comes from the sandbox: it is shown
// as images and text here, never as markup.
import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, type JSX } from "solid-js"
import { app, errorText } from "../lib/state"
import { gateway, type Preview, type PreviewConfig } from "../lib/api"
import { pollVisible } from "../lib/poll"
import { enqueue, keyAction, modifiers, pagePoint, showsServer, type PreviewAction } from "../lib/preview"
import { redact } from "../lib/redact"
import { insertIntoComposer } from "../lib/skills"
import { Icon } from "./icons"
import { Menu } from "./ui"

type Frame = { data: string; width?: number; height?: number }
type Tab = { id: string; url: string; title: string }
type Line = { level: "error" | "warn" | "log"; text: string; source: string }
type SelectList = { x: number; y: number; width: number; height: number; index: number; options: { label: string; disabled: boolean }[] }
type Dialog = { type: string; message: string; value: string }
type Size = "fit" | "phone" | "tablet" | "desktop"
type Goal = { config?: PreviewConfig; command?: string; port?: number; skipInstall?: boolean; asked: string[] }

const MAC = /Mac|iPhone|iPad/.test(navigator.platform)
const SIZES: { id: Size; label: string; width?: number; height?: number; mobile?: boolean }[] = [
  { id: "fit", label: "Fit the panel" },
  { id: "phone", label: "Phone · 375 × 812", width: 375, height: 812, mobile: true },
  { id: "tablet", label: "Tablet · 768 × 1024", width: 768, height: 1024, mobile: true },
  { id: "desktop", label: "Desktop · 1280 × 800", width: 1280, height: 800 },
]
// One character for a phone's Backspace to remove: with an empty field it sends nothing.
const GUARD = "\u200b"

/** The live page: the picture, what the page says, and `act` to use it. */
function useBrowser(active: () => boolean) {
  const [frame, setFrame] = createSignal<Frame>()
  const [page, setPage] = createSignal<Tab | undefined>(undefined, { equals: (a, b) => a?.id === b?.id && a?.url === b?.url && a?.title === b?.title })
  const pageID = createMemo(() => page()?.id)
  const [tabs, setTabs] = createSignal<Tab[]>([])
  const [idle, setIdle] = createSignal<string>()
  const [lines, setLines] = createSignal<Line[]>([])
  const [select, setSelect] = createSignal<SelectList>()
  const [dialog, setDialog] = createSignal<Dialog>()
  const [view, setView] = createSignal<string>()
  let queue: PreviewAction[] = []
  let busy = false

  async function flush() {
    if (busy) return
    busy = true
    try {
      while (queue.length && view()) {
        const events = queue
        queue = []
        await gateway.browserInput(view()!, events).catch((e) => {
          // The view reconnects by itself; what was meant for the old one is dropped.
          if (e.status !== 409 || /didn't load/.test(e.message)) app.toast(errorText(e), true)
        })
      }
    } finally {
      busy = false
    }
  }
  /** Sends an action after those before it; the answer to a dialog goes ahead of them. */
  const act = (a: PreviewAction) => {
    if (!view()) return
    if (a.t === "dialog") return void gateway.browserInput(view()!, [a]).catch((e) => app.toast(errorText(e), true))
    queue = enqueue(queue, a)
    void flush()
  }
  const ask = (a: PreviewAction) => (view() ? gateway.browserInput(view()!, [a]) : Promise.resolve({} as { text?: string; image?: string }))

  createEffect(() => {
    if (!active()) return
    const es = new EventSource("/clank/api/browser/stream")
    const listen = (name: string, fn: (d: any) => void) => es.addEventListener(name, (e) => fn(JSON.parse((e as MessageEvent).data)))
    listen("view", (d) => {
      queue = []
      setLines([])
      setSelect(undefined)
      setDialog(undefined)
      setView(d.id)
    })
    listen("frame", (d) => {
      if (typeof d.data === "string" && d.data.startsWith("/9j/")) setFrame(d)
      setIdle(undefined)
    })
    listen("tabs", setTabs)
    listen("page", (d) => {
      if (d.id !== page()?.id) setLines([]), setSelect(undefined), setDialog(undefined)
      // A navigation announces itself before its title is known.
      setPage({ ...d, title: d.title || (d.url === page()?.url ? page()!.title : "") })
    })
    listen("navigated", () => (setLines([]), setSelect(undefined)))
    listen("console", (l) => setLines([...lines().slice(-299), l]))
    listen("select", setSelect)
    listen("dialog", (d) => setDialog(d ?? undefined))
    listen("idle", (d) => {
      setIdle(d.reason)
      setFrame(undefined)
      setPage(undefined)
    })
    onCleanup(() => {
      es.close()
      setView(undefined)
      setFrame(undefined)
    })
  })
  return { frame, page, pageID, tabs, idle, lines, setLines, select, setSelect, dialog, view, act, ask }
}

type Browser = ReturnType<typeof useBrowser>

/** The picture of the page. A hidden text field on top takes the keys, so phones show their keyboard and IMEs work. */
function Screen(props: { browser: Browser; onUse: () => void; onSize: (w: number, h: number) => void }) {
  let box!: HTMLDivElement
  let img: HTMLImageElement | undefined
  let field!: HTMLTextAreaElement
  const [room, setRoom] = createSignal({ width: 0, height: 0 })
  onMount(() => {
    field.value = GUARD
    const seen = new ResizeObserver(() => {
      const next = { width: Math.floor(box.clientWidth), height: Math.floor(box.clientHeight) }
      setRoom(next)
      if (next.width && next.height) props.onSize(next.width, next.height)
    })
    seen.observe(box)
    onCleanup(() => seen.disconnect())
  })
  const size = () => ({ width: props.browser.frame()?.width || 1280, height: props.browser.frame()?.height || 800 })
  const scale = () => Math.min(1, room().width / size().width || 1, room().height / size().height || 1)
  const at = (e: MouseEvent) => pagePoint(e, img!.getBoundingClientRect(), size())
  const button = (n: number) => (["left", "middle", "right"] as const)[n] ?? "none"
  let clicks = { n: 0, time: 0, x: 0, y: 0 }

  function down(e: PointerEvent) {
    if (!img) return
    e.preventDefault()
    props.onUse()
    field.focus({ preventScroll: true })
    img.setPointerCapture(e.pointerId)
    const p = at(e)
    const again = e.timeStamp - clicks.time < 450 && Math.abs(p.x - clicks.x) < 5 && Math.abs(p.y - clicks.y) < 5
    clicks = { n: again ? Math.min(3, clicks.n + 1) : 1, time: e.timeStamp, ...p }
    props.browser.act({ t: "mouse", type: "move", ...p, buttons: 0, mods: modifiers(e, MAC) })
    props.browser.act({ t: "mouse", type: "down", ...p, button: button(e.button), buttons: e.buttons, clicks: clicks.n, mods: modifiers(e, MAC) })
  }
  const up = (e: PointerEvent) => img?.hasPointerCapture(e.pointerId) && props.browser.act({ t: "mouse", type: "up", ...at(e), button: button(e.button), buttons: e.buttons, clicks: clicks.n, mods: modifiers(e, MAC) })
  const move = (e: PointerEvent) => props.browser.act({ t: "mouse", type: "move", ...at(e), button: e.buttons & 1 ? "left" : e.buttons & 2 ? "right" : "none", buttons: e.buttons, mods: modifiers(e, MAC) })
  function wheel(e: WheelEvent) {
    e.preventDefault()
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? size().height : 1
    props.browser.act({ t: "wheel", ...at(e), dx: e.deltaX * unit, dy: e.deltaY * unit })
  }

  function onKey(type: "down" | "up", e: KeyboardEvent) {
    // Shift+Escape hands the keyboard back to clank; everything else here is the page's.
    if (e.key === "Escape" && e.shiftKey) return type === "down" && field.blur()
    e.stopPropagation()
    if (type === "down" && (e.key === "F5" || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "r"))) {
      e.preventDefault()
      return props.browser.act({ t: "reload", hard: e.shiftKey })
    }
    const a = e.isComposing ? undefined : keyAction(type, e, MAC)
    if (!a || a.t !== "key") return
    e.preventDefault()
    if (type === "down" && a.mods & 2 && ["c", "x"].includes(e.key.toLowerCase())) void copy()
    props.browser.act(a)
  }
  async function copy() {
    const { text } = await props.browser.ask({ t: "copy" }).catch(() => ({ text: "" }))
    if (!text) return
    if (!navigator.clipboard) return app.toast("Copying from the preview needs clank opened over HTTPS or localhost", true)
    await navigator.clipboard.writeText(text).catch(() => app.toast("The browser didn't allow copying", true))
  }
  /** What a phone's keyboard, an IME or a paste put in the hidden field. */
  function typed() {
    const text = field.value.replaceAll(GUARD, "")
    if (text) props.browser.act({ t: "text", text })
    else if (!field.value) for (const type of ["down", "up"] as const) props.browser.act({ t: "key", type, key: "Backspace", code: "Backspace", keyCode: 8, mods: 0 })
    field.value = GUARD
    field.setSelectionRange(1, 1)
  }

  return (
    <div class="pv-screen" ref={box}>
      <textarea
        ref={field}
        class="pv-keys"
        aria-label="The page. Type to use it; Shift+Escape returns the keyboard to clank."
        autocapitalize="off"
        autocomplete="off"
        spellcheck={false}
        onKeyDown={(e) => onKey("down", e)}
        onKeyUp={(e) => onKey("up", e)}
        onInput={(e) => !e.isComposing && typed()}
        onCompositionEnd={() => typed()}
      />
      <Show when={props.browser.frame()}>
        {(f) => (
          <div class="pv-picture" style={{ width: `${size().width * scale()}px`, height: `${size().height * scale()}px` }}>
            <img
              ref={(el) => {
                img = el
                el.addEventListener("wheel", wheel, { passive: false })
              }}
              src={`data:image/jpeg;base64,${f().data}`}
              alt={`The page: ${props.browser.page()?.title || props.browser.page()?.url || ""}`}
              draggable={false}
              onPointerDown={down}
              onPointerUp={up}
              onPointerCancel={up}
              onPointerMove={move}
              onContextMenu={(e) => e.preventDefault()}
            />
            <Show when={props.browser.select()}>
              {(s) => <SelectOptions list={s()} scale={scale()} page={size()} onPick={(index) => (props.browser.setSelect(undefined), props.browser.act({ t: "pick", index }), field.focus({ preventScroll: true }))} />}
            </Show>
          </div>
        )}
      </Show>
      <Show when={props.browser.dialog()}>{(d) => <PageDialog dialog={d()} onAnswer={(accept, text) => props.browser.act({ t: "dialog", accept, text })} />}</Show>
    </div>
  )
}

/** The options of a <select> on the page: a headless browser doesn't draw them. */
function SelectOptions(props: { list: SelectList; scale: number; page: { width: number; height: number }; onPick: (index?: number) => void }) {
  let el!: HTMLDivElement
  onMount(() => {
    const current = el.children[props.list.index] as HTMLElement | undefined
    current?.scrollIntoView({ block: "nearest" })
    current?.focus()
    const outside = (e: PointerEvent) => !el.contains(e.target as Node) && (e.stopPropagation(), props.onPick())
    document.addEventListener("pointerdown", outside, true)
    onCleanup(() => document.removeEventListener("pointerdown", outside, true))
  })
  const below = () => props.list.y + props.list.height / 2 < props.page.height / 2
  function key(e: KeyboardEvent) {
    e.stopPropagation()
    if (e.key === "Escape") return props.onPick()
    const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0
    if (!step) return
    e.preventDefault()
    const all = [...el.querySelectorAll<HTMLElement>("button:not(:disabled)")]
    all[Math.min(all.length - 1, Math.max(0, all.indexOf(document.activeElement as HTMLElement) + step))]?.focus()
  }
  const place = (): JSX.CSSProperties => ({
    left: `${Math.max(0, props.list.x) * props.scale}px`,
    "min-width": `${props.list.width * props.scale}px`,
    ...(below()
      ? { top: `${(props.list.y + props.list.height) * props.scale}px`, "max-height": `${Math.max(80, (props.page.height - props.list.y - props.list.height) * props.scale)}px` }
      : { bottom: `${(props.page.height - props.list.y) * props.scale}px`, "max-height": `${Math.max(80, props.list.y * props.scale)}px` }),
  })
  return (
    <div class="pv-select" ref={el} role="listbox" style={place()} onKeyDown={key}>
      <For each={props.list.options}>
        {(o, i) => (
          <button role="option" aria-selected={i() === props.list.index} disabled={o.disabled} onClick={() => props.onPick(i())}>{o.label || "\u00a0"}</button>
        )}
      </For>
    </div>
  )
}

/** The page's own alert, confirm, prompt or "leave this page?", which holds it until answered. */
function PageDialog(props: { dialog: Dialog; onAnswer: (accept: boolean, text?: string) => void }) {
  const [text, setText] = createSignal(props.dialog.value)
  return (
    <form class="pv-dialog" role="alertdialog" aria-label="The page asks" onSubmit={(e) => (e.preventDefault(), props.onAnswer(true, text()))}>
      <span class="muted">{props.dialog.type === "beforeunload" ? "The page asks before leaving" : "The page says"}</span>
      <div class="pv-dialog-text">{props.dialog.type === "beforeunload" ? "Changes you made may not be saved." : props.dialog.message}</div>
      <Show when={props.dialog.type === "prompt"}>
        <input class="input" value={text()} onInput={(e) => setText(e.currentTarget.value)} autofocus />
      </Show>
      <div class="row" style={{ "justify-content": "flex-end" }}>
        <Show when={props.dialog.type !== "alert"}>
          <button type="button" class="btn small" onClick={() => props.onAnswer(false)}>{props.dialog.type === "beforeunload" ? "Stay" : "Cancel"}</button>
        </Show>
        <button class="btn small primary" autofocus={props.dialog.type !== "prompt"}>{props.dialog.type === "beforeunload" ? "Leave" : "OK"}</button>
      </div>
    </form>
  )
}

/** What the page logged and what its server printed, under the page. */
function Drawer(props: { browser: Browser; server?: { id: string; name: string }; onClose: () => void }) {
  const [tab, setTab] = createSignal<"console" | "server">(props.browser.frame() ? "console" : "server")
  const [log, setLog] = createSignal("")
  let el!: HTMLDivElement
  const load = () => props.server && tab() === "server" && gateway.previewLogs(props.server.id).then((r) => setLog(redact(r.log)), () => {})
  onMount(() => onCleanup(pollVisible(() => void load(), 1500)))
  createEffect(on([tab, () => props.server?.id], () => void load()))
  createEffect(on([log, props.browser.lines, tab], () => queueMicrotask(() => el && (el.scrollTop = el.scrollHeight))))
  const text = () => (tab() === "server" ? log().trim().split("\n").slice(-60).join("\n") : redact(props.browser.lines().slice(-60).map((l) => `${l.level}: ${l.text}${l.source ? ` (${l.source})` : ""}`).join("\n")))
  const share = () => {
    const what = tab() === "server" ? `The dev server "${props.server?.name}" printed` : `The browser console of ${props.browser.page()?.url ?? "the app preview"} shows`
    insertIntoComposer(`${what}:\n\`\`\`\n${text().replaceAll("```", "'''")}\n\`\`\`\n`, { append: true })
  }
  return (
    <div class="pv-drawer">
      <div class="pv-drawer-head">
        <div class="seg small" role="tablist">
          <button role="tab" aria-selected={tab() === "console"} class={tab() === "console" ? "on" : ""} onClick={() => setTab("console")}>Console</button>
          <Show when={props.server}>
            <button role="tab" aria-selected={tab() === "server"} class={tab() === "server" ? "on" : ""} onClick={() => setTab("server")}>Server output</button>
          </Show>
        </div>
        <span class="spacer" />
        <button class="btn small" disabled={!text()} onClick={share} title="Put this in the message box">Add to chat</button>
        <button class="icon-btn tiny" title="Close" onClick={props.onClose}><Icon name="x" size={13} /></button>
      </div>
      <div class="pv-lines" ref={el}>
        <Show when={tab() === "console"} fallback={<pre>{log() || "Nothing printed yet."}</pre>}>
          <For each={props.browser.lines()} fallback={<span class="muted">Nothing logged.</span>}>
            {(l) => (
              <div class={`pv-line ${l.level}`}>
                <span>{redact(l.text)}</span>
                <Show when={l.source}><span class="muted"> {l.source}</span></Show>
              </div>
            )}
          </For>
        </Show>
      </div>
    </div>
  )
}

export function PreviewTab(props: { dir?: string; active: boolean; agentUsed: boolean; onUse: () => void }) {
  const browser = useBrowser(() => props.active)
  const [info, setInfo] = createSignal<Preview>()
  const [error, setError] = createSignal<string>()
  const [goal, setGoal] = createSignal<Goal>()
  const [chosen, setChosen] = createSignal<string>() // a tab picked by hand
  const [home, setHome] = createSignal(false) // the start page, over a page that is open
  const [size, setSize] = createSignal<Size>()
  const [room, setRoom] = createSignal({ width: 0, height: 0 })
  const [dark, setDark] = createSignal<boolean>()
  const [drawer, setDrawer] = createSignal(false)
  const [address, setAddress] = createSignal<string>()
  const [sizeAnchor, setSizeAnchor] = createSignal<HTMLElement>()

  // ---- the project's servers
  let loading = false
  async function load() {
    if (!props.dir || !props.active || loading) return
    loading = true
    try {
      const next = await gateway.preview(props.dir)
      if (next.dir !== props.dir) return
      setInfo(next)
      setError(undefined)
      await step(next)
    } catch (e) {
      setError((e as Error)?.name === "TimeoutError" ? "The server didn't answer in 20 seconds" : errorText(e))
    } finally {
      loading = false
    }
  }
  const mine = createMemo(() => (info()?.servers ?? []).filter((s) => s.here))
  const live = () => mine().filter((s) => s.status !== "exited")
  const waiting = () => Boolean(goal()) || info()?.job?.status === "running" || mine().some((s) => s.status === "starting")
  createEffect(
    on([() => props.dir, () => props.active], ([dir], before) => {
      if (before && before[0] !== dir) setInfo(undefined), setGoal(undefined), setChosen(undefined), setHome(false), setSize(undefined)
      void load()
    }),
  )
  createEffect(on(waiting, (w) => onCleanup(pollVisible(() => void load(), w ? 1200 : 6000))))

  /** Takes the next step towards a running server: the browser, the project's dependencies, the server, the page. */
  async function step(now: Preview) {
    const g = goal()
    if (!g || now.job?.status === "running") return
    const once = (what: string) => {
      if (g.asked.includes(what)) throw new Error(now.job?.status === "failed" ? `${now.job.id}: ${now.job.error}` : `Setting up ${what} didn't work. See Settings → Packs.`)
      g.asked.push(what)
    }
    try {
      const config = g.config && now.configs.find((c) => c.name === g.config!.name)
      const running = g.asked.find((a) => a.startsWith("server:"))?.slice(7)
      if (running) {
        const s = now.servers.find((x) => x.id === running)
        if (s?.status === "starting") return
        setGoal(undefined)
        if (s?.status !== "ready" || !s.url) return void setDrawer(true)
        return await openPage(s.url)
      }
      const needs = config?.needs ?? []
      if (!now.browser.installed || needs.length) return once("the browser"), void (await gateway.previewSetup(needs))
      if (config?.install && !g.skipInstall) return once("the project's dependencies"), void (await gateway.previewInstall(now.dir, config.name))
      const { server } = await gateway.previewStart(g.command ? { dir: now.dir, command: g.command, port: g.port } : { dir: now.dir, name: g.config!.name })
      g.asked.push(`server:${server.id}`)
      setInfo({ ...now, servers: [...now.servers.filter((s) => s.id !== server.id), { ...server, here: true }] })
    } catch (e) {
      setGoal(undefined)
      app.toast(errorText(e), true)
    }
  }
  function begin(g: Omit<Goal, "asked">) {
    props.onUse()
    setGoal({ ...g, asked: [] })
    void load()
  }
  async function openPage(url: string) {
    try {
      const { target } = await gateway.browserOpen(url)
      setChosen(target)
      setHome(false)
    } catch (e) {
      app.toast(errorText(e), true)
    }
  }
  async function stopServer(id: string) {
    try {
      await gateway.previewStop(id)
      // Waiting for this one to start is over too.
      if (goal()?.asked.includes(`server:${id}`)) setGoal(undefined)
      setInfo((i) => i && { ...i, servers: i.servers.filter((s) => s.id !== id) })
    } catch (e) {
      app.toast(errorText(e), true)
    }
    // Also after a failure: the list may be what was wrong.
    await load()
  }

  // ---- which page shows, and at what size
  const ports = () => live().flatMap((s) => s.ports)
  const wanted = createMemo(() => {
    const tabs = browser.tabs()
    return tabs.find((t) => t.id === chosen())?.id ?? tabs.find((t) => showsServer(t.url, ports()))?.id
  })
  createEffect(on([wanted, browser.view], ([id]) => id && id !== browser.pageID() && browser.act({ t: "tab", target: id })))
  // The browser is shared: another session's page shows only when picked, or when this one's agent opened it.
  const showing = () => !home() && Boolean(browser.page()) && (Boolean(wanted()) || props.agentUsed)
  const effective = createMemo(() => size() ?? (showsServer(browser.page()?.url ?? "", ports()) ? "fit" : undefined))
  let sizer: ReturnType<typeof setTimeout> | undefined
  createEffect(
    on([effective, room, browser.view, browser.pageID], ([id, r, view]) => {
      clearTimeout(sizer)
      if (!view || !id || !r.width) return
      const s = SIZES.find((x) => x.id === id)!
      const dpr = Math.min(2, window.devicePixelRatio || 1)
      sizer = setTimeout(() => browser.act({ t: "viewport", width: s.width ?? Math.max(320, r.width), height: s.height ?? Math.max(240, r.height), dpr, mobile: s.mobile ?? false }), 150)
    }),
  )
  onCleanup(() => clearTimeout(sizer))
  createEffect(on([dark, browser.view], ([d, view]) => view && d !== undefined && browser.act({ t: "scheme", value: d ? "dark" : "light" })))

  const errors = () => browser.lines().filter((l) => l.level === "error").length
  const server = () => live().find((s) => showsServer(browser.page()?.url ?? "", s.ports)) ?? mine().at(-1)
  async function screenshot() {
    try {
      const { image } = await browser.ask({ t: "screenshot" })
      if (!image) return
      const bytes = Uint8Array.from(atob(image), (c) => c.charCodeAt(0))
      insertIntoComposer("", { append: true, files: [new File([bytes], "preview.jpg", { type: "image/jpeg" })] })
    } catch (e) {
      app.toast(errorText(e), true)
    }
  }

  return (
    <div class="pv">
      <Show when={browser.tabs().length > 1 || home()}>
        <div class="pv-tabs" role="tablist" aria-label="Pages">
          <button role="tab" aria-selected={!showing()} class={`pv-tab ${showing() ? "" : "on"}`} title="Servers" onClick={() => setHome(true)}><Icon name="play" size={12} /></button>
          <For each={browser.tabs()}>
            {(t) => (
              <div class={`pv-tab ${showing() && browser.page()?.id === t.id ? "on" : ""}`}>
                <button role="tab" class="grow" aria-selected={showing() && browser.page()?.id === t.id} title={t.url} onClick={() => (setChosen(t.id), setHome(false), browser.act({ t: "tab", target: t.id }))}>{t.title || t.url}</button>
                <button class="icon-btn tiny" title="Close this page" onClick={() => void gateway.browserClose(t.id).catch((e) => app.toast(errorText(e), true))}><Icon name="x" size={11} /></button>
              </div>
            )}
          </For>
        </div>
      </Show>
      <div class="pv-body" style={showing() ? {} : { display: "none" }}>
        <div class="pv-bar">
          <Show when={browser.tabs().length <= 1}>
            <button class="icon-btn" title="Servers" onClick={() => setHome(true)}><Icon name="play" size={14} /></button>
          </Show>
          <button class="icon-btn" title="Back" onClick={() => browser.act({ t: "back" })}><Icon name="arrowLeft" size={15} /></button>
          <button class="icon-btn" title="Forward" onClick={() => browser.act({ t: "forward" })}><Icon name="arrowRight" size={15} /></button>
          <button class="icon-btn" title="Reload (Shift: without the cache)" onClick={(e) => browser.act({ t: "reload", hard: e.shiftKey })}><Icon name="refresh" size={15} /></button>
          <form class="grow" onSubmit={(e) => (e.preventDefault(), browser.act({ t: "goto", url: address() ?? "" }), (document.activeElement as HTMLElement | null)?.blur())}>
            <input class="pv-address mono" aria-label="Address" value={address() ?? browser.page()?.url ?? ""} onFocus={(e) => (setAddress(e.currentTarget.value), e.currentTarget.select())} onInput={(e) => setAddress(e.currentTarget.value)} onBlur={() => setAddress(undefined)} onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), e.currentTarget.blur())} spellcheck={false} />
          </form>
          <button class={`icon-btn ${size() && size() !== "fit" ? "on" : ""}`} title="Screen size and colours" onClick={(e) => setSizeAnchor(sizeAnchor() ? undefined : e.currentTarget)}><Icon name={size() === "phone" ? "phone" : "monitor"} size={15} /></button>
          <button class="icon-btn" title="Add a screenshot to the chat" onClick={() => void screenshot()}><Icon name="image" size={15} /></button>
          <button class={`icon-btn pv-console ${drawer() ? "on" : ""}`} title="Console and server output" aria-pressed={drawer()} onClick={() => setDrawer(!drawer())}>
            <Icon name="terminal" size={15} />
            <Show when={errors()}><span class="pv-count">{errors()}</span></Show>
          </button>
        </div>
        <Show when={sizeAnchor()}>
          {(a) => (
            <Menu anchor={a()} align="right" width={220} onClose={() => setSizeAnchor(undefined)}>
              <For each={SIZES}>{(s) => <button class="menu-item" role="menuitemradio" aria-checked={effective() === s.id} onClick={() => (setSize(s.id), setSizeAnchor(undefined))}><span class="grow">{s.label}</span><Show when={effective() === s.id}><Icon name="check" size={14} /></Show></button>}</For>
              <div class="menu-sep" />
              <button class="menu-item" role="menuitemcheckbox" aria-checked={dark() === true} onClick={() => (setDark(!dark()), setSizeAnchor(undefined))}><span class="grow">Dark colour scheme</span><Show when={dark()}><Icon name="check" size={14} /></Show></button>
            </Menu>
          )}
        </Show>
        <Screen browser={browser} onUse={props.onUse} onSize={(width, height) => setRoom({ width, height })} />
      </div>
      <Show when={!showing()}>
        <Start
          info={info()}
          error={error()}
          goal={goal()}
          noProject={!props.dir}
          pages={browser.tabs()}
          onBegin={begin}
          onCancel={() => setGoal(undefined)}
          onOpen={(url) => void openPage(url)}
          onStop={(id) => void stopServer(id)}
          onLogs={() => setDrawer(true)}
          onPage={(id) => (setChosen(id), setHome(false), browser.act({ t: "tab", target: id }))}
          onAgentTool={async () => {
            try {
              await gateway.addMcp({ catalog: "preview" })
              app.toast("The agent can use the preview from its next message on")
              void load()
            } catch (e) {
              app.toast(errorText(e), true)
            }
          }}
        />
      </Show>
      <Show when={drawer()}><Drawer browser={browser} server={server()} onClose={() => setDrawer(false)} /></Show>
    </div>
  )
}

/** What can be started, what is running, and what it still needs. */
function Start(props: {
  info?: Preview
  error?: string
  goal?: Goal
  noProject: boolean
  pages: Tab[]
  onBegin: (g: Omit<Goal, "asked">) => void
  onCancel: () => void
  onOpen: (url: string) => void
  onStop: (id: string) => void
  onLogs: () => void
  onPage: (id: string) => void
  onAgentTool: () => void
}) {
  const [custom, setCustom] = createSignal(false)
  const [command, setCommand] = createSignal("")
  const [port, setPort] = createSignal("")
  const mine = () => (props.info?.servers ?? []).filter((s) => s.here)
  const others = () => (props.info?.servers ?? []).filter((s) => !s.here && s.status !== "exited")
  const active = (name: string) => mine().some((s) => s.name === name && s.status !== "exited")
  const first = (c: PreviewConfig) => [props.info?.browser.installed ? "" : `Chromium (${props.info?.browser.size})`, c.needs.length ? c.needs.join(", ") : "", c.install ? `the project's dependencies (${c.install})` : ""].filter(Boolean)
  const doing = () => {
    if (!props.goal) return undefined
    if (props.info?.job?.status === "running") return props.info.job.action === "prepare" ? "Installing the project's dependencies…" : "Installing what the preview needs…"
    return "Starting…"
  }
  return (
    <div class="pv-start">
      <Show when={!props.noProject} fallback={<div class="ap-empty"><b>No project here</b><span>Open a session in a repository to preview its app.</span></div>}>
        <Show when={props.info} fallback={<div class="ap-empty"><Show when={props.error} fallback={<span class="spinner" />}><b>The preview isn't available</b><span>{props.error}</span></Show></div>}>
          {(info) => (
            <>
              <h4>Preview your app</h4>
              <p class="muted">Runs the project's dev server in the sandbox and shows it here, live. Click and type in it like in any browser.</p>
              <Show when={props.error}><div class="notice warn">This may be out of date: {props.error}</div></Show>
              <Show when={info().warning}>{(w) => <div class="notice warn">{w()}</div>}</Show>
              <Show when={doing()}>
                {(d) => (
                  <div class="notice">
                    <div class="row"><span class="spinner" /> <b class="grow">{d()}</b><button class="linkish" onClick={props.onCancel}>Cancel</button></div>
                    <Show when={info().job?.status === "running" && info().job!.log.length}><pre class="tool-pre pack-log">{redact(info().job!.log.join("\n"))}</pre></Show>
                  </div>
                )}
              </Show>
              <For each={mine()}>
                {(s) => (
                  <div class="card pv-server">
                    <span class={`pv-dot ${s.status}`} />
                    <div class="grow">
                      <b>{s.name}</b> <span class="muted">{s.status === "ready" ? `on port ${s.port}` : s.status === "starting" ? "starting…" : `stopped${s.exit === null ? "" : ` (exit ${s.exit})`}`}</span>
                      <div class="muted mono">{s.command}</div>
                      <Show when={s.ports.length > 1}>
                        <div class="row pv-ports">Also on <For each={s.ports.filter((p) => p !== s.port)}>{(p) => <button class="linkish" onClick={() => props.onOpen(`http://localhost:${p}/`)}>{p}</button>}</For></div>
                      </Show>
                    </div>
                    <Show when={s.url}><button class="btn small primary" onClick={() => props.onOpen(s.url!)}>Open</button></Show>
                    <button class="btn small" onClick={props.onLogs}>Output</button>
                    <button class="btn small" onClick={() => props.onStop(s.id)}>{s.status === "exited" ? "Clear" : "Stop"}</button>
                  </div>
                )}
              </For>
              <For each={info().configs.filter((c) => !active(c.name))}>
                {(c) => (
                  <div class="card pv-server">
                    <div class="grow">
                      <b>{c.name}</b> <span class="muted">from {c.source}</span>
                      <div class="muted mono">{c.command}</div>
                      <Show when={first(c).length}><div class="muted">First installs {first(c).join(", then ")}.</div></Show>
                    </div>
                    <Show when={c.install}><button class="linkish" disabled={Boolean(props.goal)} onClick={() => props.onBegin({ config: c, skipInstall: true })}>Skip dependencies</button></Show>
                    <button class="btn small primary" disabled={Boolean(props.goal)} onClick={() => props.onBegin({ config: c })}><Icon name="play" size={12} /> {first(c).length ? "Install and start" : "Start"}</button>
                  </div>
                )}
              </For>
              <Show when={!info().configs.length && !mine().length}>
                <p class="muted">Nothing to start was found in this folder. Type the command that starts your app, or add it to <span class="mono">.claude/launch.json</span>.</p>
              </Show>
              <Show when={custom() || (!info().configs.length && !mine().length)} fallback={<button class="linkish" onClick={() => setCustom(true)}>Another command…</button>}>
                <form class="pv-custom" onSubmit={(e) => (e.preventDefault(), command().trim() && props.onBegin({ command: command().trim(), port: Number(port()) || undefined }))}>
                  <input class="input mono" placeholder="npm run dev" aria-label="Command" value={command()} onInput={(e) => setCommand(e.currentTarget.value)} />
                  <input class="input mono pv-port" placeholder="Port" aria-label="Port (optional)" inputmode="numeric" pattern="\d{1,5}" value={port()} onInput={(e) => setPort(e.currentTarget.value)} />
                  <button class="btn primary" disabled={!command().trim() || Boolean(props.goal)}>Start</button>
                </form>
              </Show>
              <Show when={props.pages.length}>
                <p class="muted pv-more">Open in the browser: <For each={props.pages}>{(p) => <button class="linkish" title={p.url} onClick={() => props.onPage(p.id)}>{p.title || p.url}</button>}</For></p>
              </Show>
              <Show when={others().length}>
                <p class="muted pv-more">Running for other sessions: <For each={others()}>{(s) => <span>{s.name} ({s.dir.split("/").at(-1)}) <button class="linkish" onClick={() => props.onStop(s.id)}>Stop</button></span>}</For></p>
              </Show>
              <Show when={!info().agentTool && info().browser.installed}>
                <p class="muted pv-more">The agent can't see this page yet. <button class="linkish" onClick={props.onAgentTool}>Let the agent use the preview</button></p>
              </Show>
            </>
          )}
        </Show>
      </Show>
    </div>
  )
}
