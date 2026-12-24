// The side panel's Preview tab: a live view of the shared headless Chromium (clank-browser in the
// server), and your clicks and keys back to it. The gateway talks to its DevTools port on the
// sandbox network, asks one tab for a screencast, and forwards the frames as server-sent events.
//
// The DevTools endpoint is in the agent's container, so everything from it is untrusted: only JPEG
// frames (base64, size-capped) and clipped text (URLs, titles, console lines, a select's options)
// are passed on, and the UI shows them as images and text, never as a page of its own. What goes
// the other way is a fixed set of actions (`act` below), checked here: never a DevTools command
// from the client. The browser stays in the sandbox, so pages reach only what the agent can.
import { randomUUID } from "node:crypto"
import dns from "node:dns/promises"
import http from "node:http"
import { redact } from "./redact.mjs"
import { UserError } from "./settings.mjs"

const FRAME_MAX = 6 * 1024 * 1024
const FRAME_MS = 60
const B64 = /^[A-Za-z0-9+/]+={0,2}$/
const TARGET_RE = /^[A-Za-z0-9-]{1,64}$/

const isPage = (t) => t?.type === "page" && typeof t.webSocketDebuggerUrl === "string" && !String(t.url).startsWith("devtools://")
/** The page to show: the wanted one, or the first ordinary page DevTools lists (the most recently focused). */
export function pickTarget(list, wanted) {
  const pages = (Array.isArray(list) ? list : []).filter(isPage)
  return pages.find((t) => wanted && t.id === wanted) ?? pages[0]
}

/** A frame as the UI may show it, or undefined. */
export function cleanFrame(data) {
  return typeof data === "string" && data.length > 0 && data.length <= FRAME_MAX && B64.test(data) && data.startsWith("/9j/") ? data : undefined
}

const clip = (s, n) => String(s ?? "").slice(0, n)

/**
 * What was typed in the address bar as a URL: "5173" and "localhost:5173/x" are the project's own
 * server, "/x" is a path on the page's site, anything else a web address. Only http and https.
 */
export function addressUrl(text, current) {
  const t = String(text ?? "").trim()
  if (!t || t.length > 4000) throw new UserError("Type an address, a port or a path")
  let url
  try {
    if (/^:?\d{2,5}(\/|$)/.test(t)) url = new URL(`http://localhost:${t.replace(/^:/, "")}`)
    else if (t.startsWith("/") && !t.startsWith("//")) url = new URL(t, current)
    else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) url = new URL(t)
    else if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?([/?#]|$)/i.test(t)) url = new URL(`http://${t}`)
    else if (/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(t)) url = new URL(t)
    else url = new URL(`https://${t}`)
  } catch {
    throw new UserError("That isn't an address")
  }
  if (!["http:", "https:"].includes(url.protocol)) throw new UserError("Only http and https pages can be opened")
  return url.href
}

const num = (v, min, max) => {
  const n = Number(v)
  if (typeof v !== "number" || !Number.isFinite(n)) throw new UserError("Bad event")
  return Math.min(max, Math.max(min, n))
}
const str = (v, max) => {
  if (typeof v !== "string" || v.length > max) throw new UserError("Bad event")
  return v
}
const BUTTONS = ["none", "left", "middle", "right", "back", "forward"]
const MOUSE = { down: "mousePressed", up: "mouseReleased", move: "mouseMoved" }

/** A pointer, wheel or key event from the UI as a DevTools command, or undefined for any other. */
export function inputCommand(e) {
  const modifiers = e?.mods === undefined ? 0 : Math.trunc(num(e.mods, 0, 15))
  if (e?.t === "mouse") {
    if (!Object.hasOwn(MOUSE, e.type) || !BUTTONS.includes(e.button ?? "none")) throw new UserError("Bad event")
    return ["Input.dispatchMouseEvent", { type: MOUSE[e.type], x: num(e.x, 0, 10000), y: num(e.y, 0, 10000), button: e.button ?? "none", buttons: Math.trunc(num(e.buttons ?? 0, 0, 31)), clickCount: Math.trunc(num(e.clicks ?? 0, 0, 3)), modifiers }]
  }
  if (e?.t === "wheel") return ["Input.dispatchMouseEvent", { type: "mouseWheel", x: num(e.x, 0, 10000), y: num(e.y, 0, 10000), deltaX: num(e.dx, -5000, 5000), deltaY: num(e.dy, -5000, 5000), modifiers }]
  if (e?.t === "key") {
    if (e.type !== "down" && e.type !== "up") throw new UserError("Bad event")
    const code = Math.trunc(num(e.keyCode ?? 0, 0, 255))
    const text = e.type === "down" && e.text ? { text: str(e.text, 8) } : {}
    return ["Input.dispatchKeyEvent", { type: e.type === "up" ? "keyUp" : text.text ? "keyDown" : "rawKeyDown", key: str(e.key, 40), code: str(e.code ?? "", 40), windowsVirtualKeyCode: code, nativeVirtualKeyCode: code, modifiers, ...text }]
  }
  if (e?.t === "text") return ["Input.insertText", { text: str(e.text, 100_000) }]
  return undefined
}

/** The size the page is laid out at: `{ width, height, dpr, mobile }`, or undefined for the browser's own. */
export function viewportOf(e) {
  if (e.width === undefined) return undefined
  return { width: Math.round(num(e.width, 200, 3840)), height: Math.round(num(e.height, 200, 3840)), dpr: num(e.dpr ?? 1, 1, 2), mobile: Boolean(e.mobile) }
}

// A headless Chromium draws no drop-down for <select>, so a press on one is answered with its options.
const SELECT_AT = (x, y) => `(() => {
  let el = document.elementFromPoint(${x}, ${y})
  while (el?.shadowRoot) { const inner = el.shadowRoot.elementFromPoint(${x}, ${y}); if (!inner || inner === el) break; el = inner }
  el = el?.closest?.("select")
  return el && !el.multiple && el.size < 2 && !el.disabled ? el : null
})()`
const SELECT_READ = `function () {
  const r = this.getBoundingClientRect()
  return { x: r.x, y: r.y, width: r.width, height: r.height, index: this.selectedIndex,
    options: [...this.options].slice(0, 500).map((o) => ({ label: (o.label || o.text).slice(0, 200), disabled: o.disabled || !!o.closest("optgroup")?.disabled })) }
}`
const SELECT_PICK = `function (i) {
  this.focus()
  if (this.selectedIndex === i) return
  this.selectedIndex = i
  this.dispatchEvent(new Event("input", { bubbles: true, composed: true }))
  this.dispatchEvent(new Event("change", { bubbles: true }))
}`
const SELECTION = `(() => {
  const a = document.activeElement
  if (a && a.type !== "password" && typeof a.selectionStart === "number" && a.selectionEnd > a.selectionStart) return a.value.slice(a.selectionStart, a.selectionEnd)
  return String(getSelection() ?? "")
})()`

const LEVELS = { error: "error", assert: "error", warning: "warn", warn: "warn" }
const argText = (a) => {
  if (a?.type === "string") return a.value
  if (a?.preview && a.subtype !== "error") {
    const parts = a.preview.properties?.map((p) => (a.subtype === "array" ? p.value : `${p.name}: ${p.value}`)).join(", ") + (a.preview.overflow ? ", …" : "")
    return a.subtype === "array" ? `[${parts}]` : `{${parts}}`
  }
  return a?.description ?? (a && "value" in a ? String(a.value) : (a?.unserializableValue ?? a?.type ?? ""))
}

/** A DevTools event as a line for the UI's console, or undefined when it isn't one. */
export function consoleLine({ method, params }) {
  const line = (level, text, url, at) => ({ level, text: clip(redact(text), 4000), source: url ? `${clip(url, 300)}${at === undefined ? "" : `:${at + 1}`}` : "" })
  if (method === "Runtime.consoleAPICalled") {
    if (["clear", "endGroup", "profile", "profileEnd"].includes(params?.type)) return undefined
    const at = params?.stackTrace?.callFrames?.[0]
    return line(LEVELS[params?.type] ?? "log", (params?.args ?? []).slice(0, 20).map(argText).join(" "), at?.url, at?.lineNumber)
  }
  if (method === "Runtime.exceptionThrown") {
    const d = params?.exceptionDetails
    return line("error", d?.exception?.description ?? d?.text ?? "Uncaught error", d?.url, d?.lineNumber)
  }
  // Requests that failed, blocked scripts and the like; console calls come through Runtime.
  if (method === "Log.entryAdded" && ["error", "warning"].includes(params?.entry?.level)) return line(LEVELS[params.entry.level], params.entry.text, params.entry.url, params.entry.lineNumber)
  return undefined
}

export function createBrowserView({ host, port = 9222, log = console }) {
  const views = new Map() // id → what POST /browser/input acts on

  async function address() {
    // DevTools only answers Host headers that are an IP or localhost, so connect by address.
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return host
    return (await dns.lookup(host, { family: 4 })).address
  }

  function getJson(ip, pathname) {
    return new Promise((resolve, reject) => {
      const req = http.get({ host: ip, port, path: pathname, timeout: 2000 }, (res) => {
        let data = ""
        res.setEncoding("utf8")
        res.on("data", (c) => {
          data += c
          if (data.length > 1_000_000) req.destroy(new Error("too large"))
        })
        res.on("end", () => {
          try {
            resolve(JSON.parse(data))
          } catch (e) {
            reject(e)
          }
        })
      })
      req.on("timeout", () => req.destroy(new Error("timed out")))
      req.on("error", reject)
    })
  }

  async function status() {
    try {
      const ip = await address()
      const target = pickTarget(await getJson(ip, "/json/list"))
      return { running: true, page: target ? { url: clip(target.url, 2000), title: clip(target.title, 300) } : undefined }
    } catch {
      return { running: false }
    }
  }

  async function close(target) {
    if (!TARGET_RE.test(String(target))) throw new UserError("No such tab")
    // Chromium answers in plain text here, so a parse error is a yes.
    await getJson(await address(), `/json/close/${target}`).catch((e) => {
      if (!(e instanceof SyntaxError)) throw new UserError("No browser is running", 409)
    })
    return { closed: target }
  }

  /**
   * Server-sent events until the client goes away: `view` (the id its input goes to), `tabs`,
   * `page`, `frame`, `console`, `select`, `dialog`, and `idle` when no browser runs.
   */
  function stream(req, res, { target: wanted } = {}) {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" })
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    const id = randomUUID()
    let closed = false
    let ws
    let current // target id
    let url // of the page shown
    let lastFrame = 0
    let pending // the newest frame, held back by the rate limit or a slow connection
    let timer
    let seq = 0
    let calls = new Map() // id → resolve, for commands whose answer matters
    let viewport // set by the client; kept when another tab is shown
    let size // the page's own size, for screenshots (a screencast frame carries its own)
    let scheme
    let dialog = false
    let late = false // the size or colours changed while a dialog held the page
    let select // the <select> whose options the client is showing, as a DevTools object
    let swallow = false // the release that belongs to a press that opened one
    let tabs = ""

    const cdp = (method, params = {}) => ws?.readyState === 1 && ws.send(JSON.stringify({ id: ++seq, method, params }))
    const ask = (method, params = {}) =>
      new Promise((resolve) => {
        if (ws?.readyState !== 1) return resolve(undefined)
        cdp(method, params)
        const n = seq
        const t = setTimeout(() => (calls.delete(n), resolve(undefined)), 3000)
        calls.set(n, (r) => (clearTimeout(t), calls.delete(n), resolve(r)))
      })
    function disconnect() {
      const old = ws
      ws = undefined
      current = undefined
      dialog = false
      late = false
      select = undefined
      for (const done of [...calls.values()]) done(undefined)
      try {
        old?.close()
      } catch {}
    }
    function flush() {
      clearTimeout(timer)
      timer = undefined
      if (closed || !pending) return
      const wait = lastFrame + FRAME_MS - Date.now()
      // A connection slower than the page gets fewer frames, not a growing queue; the newest always arrives.
      if (res.writableNeedDrain) return void res.once("drain", flush)
      if (wait > 0) return void (timer = setTimeout(flush, wait))
      lastFrame = Date.now()
      send("frame", pending)
      pending = undefined
    }
    function forward(data, meta) {
      const frame = cleanFrame(data)
      if (!frame) return
      pending = { data: frame, width: meta?.deviceWidth ?? viewport?.width ?? size?.width, height: meta?.deviceHeight ?? viewport?.height ?? size?.height }
      if (!timer) flush()
    }
    async function emulate() {
      if (viewport) {
        await ask("Emulation.setDeviceMetricsOverride", { width: viewport.width, height: viewport.height, deviceScaleFactor: viewport.dpr, mobile: viewport.mobile })
      } else await ask("Emulation.clearDeviceMetricsOverride")
      cdp("Emulation.setTouchEmulationEnabled", { enabled: Boolean(viewport?.mobile) })
      cdp("Emulation.setEmitTouchEventsForMouse", { enabled: Boolean(viewport?.mobile), configuration: viewport?.mobile ? "mobile" : "desktop" })
      cdp("Emulation.setEmulatedMedia", { features: scheme ? [{ name: "prefers-color-scheme", value: scheme }] : [] })
    }
    async function cast() {
      const { width = 1280, height = 900, dpr = 1 } = viewport ?? {}
      cdp("Page.stopScreencast")
      cdp("Page.startScreencast", { format: "jpeg", quality: 75, maxWidth: Math.min(2560, Math.round(width * dpr)), maxHeight: Math.min(2560, Math.round(height * dpr)), everyNthFrame: 1 })
      if (!viewport) {
        const v = (await ask("Page.getLayoutMetrics"))?.cssLayoutViewport
        size = v && { width: v.clientWidth, height: v.clientHeight }
      }
      forward((await ask("Page.captureScreenshot", { format: "jpeg", quality: 75 }))?.data)
    }
    const page = (target) => {
      url = String(target.url ?? "")
      send("page", { id: current, url: clip(url, 2000), title: clip(target.title, 300) })
    }
    function attach(target) {
      disconnect()
      current = target.id
      page(target)
      const mine = (ws = new WebSocket(target.webSocketDebuggerUrl))
      ws.onopen = async () => {
        if (ws !== mine) return
        cdp("Page.enable")
        cdp("Runtime.enable")
        cdp("Log.enable")
        if (viewport || scheme) await emulate()
        await cast()
      }
      ws.onmessage = (e) => {
        if (ws !== mine) return
        let msg
        try {
          msg = JSON.parse(String(e.data))
        } catch {
          return
        }
        if (msg.id) return calls.get(msg.id)?.(msg.error ? undefined : msg.result)
        if (msg.method === "Page.screencastFrame") {
          cdp("Page.screencastFrameAck", { sessionId: msg.params?.sessionId })
          forward(msg.params?.data, msg.params?.metadata)
        } else if (msg.method === "Page.frameNavigated" && !msg.params?.frame?.parentId) {
          select = undefined
          send("navigated", {})
          page({ url: msg.params.frame.url })
        } else if (msg.method === "Page.navigatedWithinDocument" && typeof msg.params?.url === "string" && url && msg.params.url.split("#")[0] !== url.split("#")[0]) page({ url: msg.params.url })
        else if (msg.method === "Page.javascriptDialogOpening") {
          dialog = true
          send("dialog", { type: clip(msg.params?.type, 20), message: clip(msg.params?.message, 2000), value: clip(msg.params?.defaultPrompt, 2000) })
        } else if (msg.method === "Page.javascriptDialogClosed") {
          dialog = false
          send("dialog", null)
          if (late) (late = false), void emulate().then(cast)
        } else if (!res.writableNeedDrain) {
          const line = consoleLine(msg)
          if (line) send("console", line)
        }
      }
      ws.onclose = () => {
        if (ws === mine) disconnect()
      }
      ws.onerror = () => {}
    }

    async function look() {
      if (closed) return
      try {
        const ip = await address()
        const list = (await getJson(ip, "/json/list")).map((t) => ({ ...t, webSocketDebuggerUrl: typeof t.webSocketDebuggerUrl === "string" ? t.webSocketDebuggerUrl.replace(/^ws:\/\/[^/]+/, `ws://${ip}:${port}`) : undefined }))
        if (closed) return
        const next = list.filter(isPage).slice(0, 20).map((t) => ({ id: clip(t.id, 64), url: clip(t.url, 2000), title: clip(t.title, 300) }))
        if (JSON.stringify(next) !== tabs) send("tabs", next), (tabs = JSON.stringify(next))
        const target = pickTarget(list, wanted)
        if (!target) {
          disconnect()
          send("idle", { reason: "no page open" })
        } else if (target.id !== current) attach(target)
        else page(target)
      } catch {
        disconnect()
        if (tabs) send("tabs", []), (tabs = "")
        if (!closed) send("idle", { reason: "no browser running" })
      }
    }

    async function pressedSelect(e) {
      const found = (await ask("Runtime.evaluate", { expression: SELECT_AT(num(e.x, 0, 10000), num(e.y, 0, 10000)) }))?.result
      if (found?.subtype !== "node" || !found.objectId) return false
      const v = (await ask("Runtime.callFunctionOn", { objectId: found.objectId, functionDeclaration: SELECT_READ, returnByValue: true }))?.result?.value
      if (!Array.isArray(v?.options)) return false
      select = found.objectId
      const n = (x) => (Number.isFinite(x) ? x : 0)
      send("select", { x: n(v.x), y: n(v.y), width: n(v.width), height: n(v.height), index: n(v.index), options: v.options.slice(0, 500).map((o) => ({ label: clip(o?.label, 200), disabled: Boolean(o?.disabled) })) })
      return true
    }

    async function act(e) {
      if (e?.t === "tab") {
        if (!TARGET_RE.test(String(e.target))) throw new UserError("No such tab")
        wanted = e.target
        return look()
      }
      if (e?.t === "viewport") {
        const next = viewportOf(e)
        if (JSON.stringify(next) === JSON.stringify(viewport)) return
        viewport = next
        if (dialog) return void (late = true)
        await emulate()
        return cast()
      }
      if (e?.t === "scheme") {
        scheme = ["light", "dark"].includes(e.value) ? e.value : undefined
        if (dialog) return void (late = true)
        return emulate()
      }
      if (ws?.readyState !== 1) throw new UserError("No page is open", 409)
      if (e?.t === "dialog") {
        cdp("Page.handleJavaScriptDialog", { accept: Boolean(e.accept), ...(e.accept && typeof e.text === "string" ? { promptText: str(e.text, 2000) } : {}) })
        return
      }
      // Until it is answered, a dialog holds the page and everything asked of it.
      if (dialog) return
      if (e?.t === "goto") {
        const r = await ask("Page.navigate", { url: addressUrl(e.url, url) })
        if (r?.errorText) throw new UserError(`The page didn't load: ${clip(r.errorText, 200)}`, 409)
        return
      }
      if (e?.t === "reload") return void cdp("Page.reload", { ignoreCache: Boolean(e.hard) })
      if (e?.t === "back" || e?.t === "forward") {
        const h = await ask("Page.getNavigationHistory")
        const entry = h?.entries?.[h.currentIndex + (e.t === "back" ? -1 : 1)]
        if (entry) cdp("Page.navigateToHistoryEntry", { entryId: entry.id })
        return
      }
      if (e?.t === "copy") return { text: clip((await ask("Runtime.evaluate", { expression: SELECTION, returnByValue: true }))?.result?.value, 200_000) }
      if (e?.t === "screenshot") return { image: cleanFrame((await ask("Page.captureScreenshot", { format: "jpeg", quality: 85 }))?.data) }
      if (e?.t === "pick") {
        const objectId = select
        select = undefined
        if (objectId && Number.isInteger(e.index)) await ask("Runtime.callFunctionOn", { objectId, functionDeclaration: SELECT_PICK, arguments: [{ value: e.index }] })
        return
      }
      const command = inputCommand(e)
      if (!command) throw new UserError("Unknown action")
      if (e.t === "mouse" && e.type === "down" && e.button === "left" && (await pressedSelect(e))) return void (swallow = true)
      if (e.t === "mouse" && e.type === "up" && swallow) return void (swallow = false)
      cdp(...command)
    }

    send("view", { id })
    let queue = Promise.resolve()
    views.set(id, (events) => {
      // The answer to a dialog is what everything else waits for, so it doesn't wait in line itself.
      if (events.every((e) => e?.t === "dialog")) return Promise.all(events.map(act)).then(() => undefined)
      // One at a time and in order: a press must not overtake the move before it.
      const run = queue.then(async () => {
        let result
        for (const e of events) result = (await act(e)) ?? result
        return result
      })
      queue = run.catch(() => {})
      return run
    })
    void look()
    const poll = setInterval(() => void look(), 2000)
    const beat = setInterval(() => res.write(": keepalive\n\n"), 15000)
    req.on("close", () => {
      closed = true
      views.delete(id)
      clearInterval(poll)
      clearInterval(beat)
      clearTimeout(timer)
      disconnect()
    })
  }

  /** Runs the client's actions on the view it is watching. */
  async function input({ view, events } = {}) {
    const run = views.get(String(view))
    if (!run) throw new UserError("That view is closed", 409)
    if (!Array.isArray(events) || events.length > 200) throw new UserError("Bad events")
    return (await run(events)) ?? {}
  }

  return { status, stream, input, close }
}
