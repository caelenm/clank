// The side panel's Browser tab: a live view of the agent's headless Chromium (clank-browser in the
// server). The gateway talks to its DevTools port on the sandbox network, asks the active page for
// a screencast, and forwards the frames to the browser as server-sent events.
//
// The DevTools endpoint is in the agent's container, so everything from it is untrusted: only JPEG
// frames (base64, size-capped) and a clipped URL and title are passed on, and the UI shows the
// frames as images. Nothing goes the other way except screencast commands.
import dns from "node:dns/promises"
import http from "node:http"

const FRAME_MAX = 3 * 1024 * 1024
const B64 = /^[A-Za-z0-9+/]+={0,2}$/

/** The page to show: the first ordinary page DevTools lists (the most recently focused one). */
export function pickTarget(list) {
  return (Array.isArray(list) ? list : []).find((t) => t?.type === "page" && typeof t.webSocketDebuggerUrl === "string" && !String(t.url).startsWith("devtools://"))
}

/** A frame as the UI may show it, or undefined. */
export function cleanFrame(data) {
  return typeof data === "string" && data.length > 0 && data.length <= FRAME_MAX && B64.test(data) && data.startsWith("/9j/") ? data : undefined
}

const clip = (s, n) => String(s ?? "").slice(0, n)

export function createBrowserView({ host, port = 9222, log = console }) {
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

  /** Server-sent events until the client goes away: `page`, `frame`, and `idle` when no browser runs. */
  function stream(req, res) {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" })
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    let closed = false
    let ws
    let current // target id
    let lastFrame = 0
    let pending // a frame held back by the rate limit
    let seq = 0

    const cdp = (method, params = {}) => ws?.readyState === 1 && ws.send(JSON.stringify({ id: ++seq, method, params }))
    function disconnect() {
      try {
        ws?.close()
      } catch {}
      ws = undefined
      current = undefined
    }
    function forward(data, meta) {
      const frame = cleanFrame(data)
      if (!frame) return
      const now = Date.now()
      // At most about 8 frames a second; the newest one always gets through.
      if (now - lastFrame < 120) {
        if (!pending) setTimeout(() => pending && !closed && forward(pending.frame, pending.meta), 125 - (now - lastFrame))
        pending = { frame, meta }
        return
      }
      lastFrame = now
      pending = undefined
      send("frame", { data: frame, width: meta?.deviceWidth, height: meta?.deviceHeight })
    }
    function attach(target) {
      disconnect()
      current = target.id
      send("page", { url: clip(target.url, 2000), title: clip(target.title, 300) })
      ws = new WebSocket(target.webSocketDebuggerUrl)
      ws.onopen = () => {
        cdp("Page.enable")
        cdp("Page.startScreencast", { format: "jpeg", quality: 60, maxWidth: 1280, maxHeight: 900, everyNthFrame: 1 })
        cdp("Page.captureScreenshot", { format: "jpeg", quality: 60 })
      }
      ws.onmessage = (e) => {
        let msg
        try {
          msg = JSON.parse(String(e.data))
        } catch {
          return
        }
        if (msg.method === "Page.screencastFrame") {
          cdp("Page.screencastFrameAck", { sessionId: msg.params?.sessionId })
          forward(msg.params?.data, msg.params?.metadata)
        } else if (msg.result?.data) forward(msg.result.data)
        else if (msg.method === "Page.frameNavigated" && !msg.params?.frame?.parentId) send("page", { url: clip(msg.params.frame.url, 2000), title: "" })
      }
      ws.onclose = () => {
        if (current === target.id) current = undefined
      }
      ws.onerror = () => {}
    }

    async function look() {
      if (closed) return
      try {
        const ip = await address()
        const list = (await getJson(ip, "/json/list")).map((t) => ({ ...t, webSocketDebuggerUrl: typeof t.webSocketDebuggerUrl === "string" ? t.webSocketDebuggerUrl.replace(/^ws:\/\/[^/]+/, `ws://${ip}:${port}`) : undefined }))
        const target = pickTarget(list)
        if (!target) {
          disconnect()
          send("idle", { reason: "no page open" })
        } else if (target.id !== current) attach(target)
        else send("page", { url: clip(target.url, 2000), title: clip(target.title, 300) })
      } catch {
        disconnect()
        send("idle", { reason: "no browser running" })
      }
    }
    void look()
    const timer = setInterval(() => void look(), 2000)
    const beat = setInterval(() => res.write(": keepalive\n\n"), 15000)
    req.on("close", () => {
      closed = true
      clearInterval(timer)
      clearInterval(beat)
      disconnect()
    })
  }

  return { status, stream }
}
