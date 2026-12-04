// Auto mode: what `opencode --auto` does in the CLI, done here so it works with no browser open.
// Rules that say "deny" never produce a request, so replying "once" to every request of a session
// in Auto mode approves exactly what is not explicitly denied. A subagent follows its root session.
import fs from "node:fs"
import path from "node:path"
import http from "node:http"
import { UserError, writeFileAtomic } from "./settings.mjs"

const SESSION_RE = /^ses_\w{6,60}$/

/**
 * Which sessions are in Auto mode, kept here in the gateway's own state (/state/auto-mode.json).
 * Not in the session's metadata: the agent can reach its own opencode server and edit that, and
 * would then approve its own requests. The UI sets this when you pick Auto.
 */
export function createAutoModes({ stateDir, max = 500 }) {
  const file = path.join(stateDir, "auto-mode.json")
  let sessions = []
  try {
    sessions = (JSON.parse(fs.readFileSync(file, "utf8")).sessions ?? []).filter((id) => SESSION_RE.test(String(id)))
  } catch {}
  const save = () => writeFileAtomic(file, JSON.stringify({ sessions }, null, 2) + "\n", 0o600)
  return {
    has: (id) => sessions.includes(id),
    set(id, on) {
      if (!SESSION_RE.test(String(id))) throw new UserError("Not a session id")
      sessions = sessions.filter((x) => x !== id)
      if (on) sessions = [...sessions, id].slice(-max)
      save()
      return { sessionID: id, auto: Boolean(on) }
    },
  }
}

/**
 * Whether a model may run in Auto, from Settings → Model endpoints (a model's `modes`; none set
 * means every mode). `model` is the session's { providerID, id }, or undefined for the default.
 */
export function autoAllowedFor(endpoints, defaultModel, model) {
  let ref = model
  if (!ref?.providerID && defaultModel) {
    const e = endpoints.find((x) => String(defaultModel).startsWith(`${x.providerID}/`))
    if (e) ref = { providerID: e.providerID, id: String(defaultModel).slice(e.providerID.length + 1) }
  }
  if (!ref?.providerID) return true
  const modes = endpoints.find((e) => e.providerID === ref.providerID)?.models?.find((m) => m.id === ref.id)?.modes
  return !Array.isArray(modes) || !modes.length || modes.includes("auto")
}

export function createAutoApprover({ serverUrl, password, isAuto = () => false, autoAllowed = () => true, log = console }) {
  const base = new URL(serverUrl)
  const auth = "Basic " + Buffer.from(`opencode:${password}`).toString("base64")
  let stopped = false
  let req

  function json(method, pathname, body) {
    return new Promise((resolve, reject) => {
      const payload = body ? JSON.stringify(body) : undefined
      const r = http.request(
        new URL(pathname, base),
        { method, headers: { authorization: auth, "content-type": "application/json", ...(payload ? { "content-length": Buffer.byteLength(payload) } : {}) }, timeout: 15_000 },
        (res) => {
          let data = ""
          res.on("data", (c) => (data += c))
          res.on("end", () => (res.statusCode >= 400 ? reject(new Error(`${res.statusCode} ${data.slice(0, 200)}`)) : resolve(data ? JSON.parse(data) : undefined)))
        },
      )
      r.on("error", reject)
      r.on("timeout", () => r.destroy(new Error("timeout")))
      if (payload) r.write(payload)
      r.end()
    })
  }

  async function modeOf(sessionID) {
    let id = sessionID
    let asking // the model of the session that asked (a subagent can use its own)
    for (let i = 0; i < 20 && id; i++) {
      const info = await json("GET", `/api/session/${encodeURIComponent(id)}`)
      const s = info?.data ?? info
      if (i === 0) asking = s?.model
      // Chat sessions never auto-approve (their agent denies nearly everything anyway).
      if (s?.metadata?.clankSurface === "chat" || s?.agent === "chat" || s?.agent === "chat_offline") return undefined
      // Auto only when you chose it, as the gateway recorded; metadata alone is the agent's to edit.
      // A model Settings keeps out of Auto never gets it, whatever the session's mode.
      if (isAuto(id)) return autoAllowed(asking) ? "auto" : undefined
      if (s?.metadata?.clankMode && s.metadata.clankMode !== "auto") return s.metadata.clankMode
      id = s?.parentID
    }
    return undefined
  }

  async function onAsked(request) {
    try {
      if ((await modeOf(request.sessionID)) !== "auto") return
      await json("POST", `/api/session/${encodeURIComponent(request.sessionID)}/permission/${encodeURIComponent(request.id)}/reply`, { decision: "once" })
      log.info?.(`auto-approved ${request.action} for ${request.sessionID}`)
    } catch (error) {
      log.warn?.(`auto-approve failed for ${request.id}: ${error.message}`)
    }
  }

  async function sweep() {
    // Requests made while we were disconnected.
    try {
      const sessions = await json("GET", "/api/session/active")
      for (const id of Object.keys(sessions?.data ?? sessions ?? {})) {
        const list = await json("GET", `/api/session/${encodeURIComponent(id)}/permission`)
        for (const r of list?.data ?? list ?? []) await onAsked(r)
      }
    } catch {}
  }

  function connect() {
    if (stopped) return
    let buffer = ""
    req = http.get(new URL("/api/event?types=permission.asked", base), { headers: { authorization: auth, accept: "text/event-stream" } }, (res) => {
      if (res.statusCode !== 200) {
        res.resume()
        return setTimeout(connect, 3000)
      }
      void sweep()
      res.setEncoding("utf8")
      res.on("data", (chunk) => {
        buffer += chunk
        let i
        while ((i = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, i)
          buffer = buffer.slice(i + 2)
          const data = block
            .split("\n")
            .filter((l) => l.startsWith("data:"))
            .map((l) => l.slice(5).trimStart())
            .join("\n")
          if (!data) continue
          try {
            const event = JSON.parse(data)
            if (event.type === "permission.asked") void onAsked(event.data)
          } catch {}
        }
      })
      res.on("end", () => setTimeout(connect, 1000))
      res.on("error", () => setTimeout(connect, 3000))
    })
    req.on("error", () => setTimeout(connect, 3000))
  }

  return {
    modeOf,
    start: connect,
    stop() {
      stopped = true
      req?.destroy()
    },
  }
}
