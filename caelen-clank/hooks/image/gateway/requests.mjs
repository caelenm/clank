// Requests from the agent. clank's MCP server (in the agent's container) can't reach the gateway,
// so its pack_request and egress_request tools write a small JSON file into
// /config/state/requests/. The gateway picks it up, checks it, and shows it as a card (Allow /
// Deny) in the session that asked. Nothing is installed or opened without that click. The answer
// is written next to the request (<id>.answer.json), where the tool is waiting for it.
//
// The folder is writable by the agent, so a request file is treated as untrusted input: only
// known types, a known pack id or a valid public host name, a short reason; anything else is
// deleted unread.
import fs from "node:fs"
import path from "node:path"
import { writeFileAtomic } from "./settings.mjs"

const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/
const ID_RE = /^[a-z0-9-]{8,64}$/
const MAX = 20

export function parseRequest(text, { packs }) {
  let r
  try {
    r = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!r || typeof r !== "object" || !ID_RE.test(String(r.id))) return undefined
  const reason = typeof r.reason === "string" ? r.reason.replace(/\s+/g, " ").trim().slice(0, 300) : ""
  const sessionID = typeof r.sessionID === "string" && /^ses_[\w]{6,60}$/.test(r.sessionID) ? r.sessionID : undefined
  const base = { id: r.id, reason, sessionID, time: Number(r.time) || Date.now() }
  if (r.type === "pack" && typeof r.pack === "string" && packs.has(r.pack)) return { ...base, type: "pack", pack: r.pack }
  if (r.type === "egress" && typeof r.host === "string") {
    const host = r.host.trim().toLowerCase().replace(/\.$/, "")
    if (!HOST_RE.test(host) || /(^|\.)(local|internal|lan|home|localhost)$/.test(host) || /^\d+(\.\d+){3}$/.test(host)) return undefined
    return { ...base, type: "egress", host }
  }
  return undefined
}

export function createRequests({ dir, packs, settings, log = console, poll = 1000 }) {
  const pending = new Map()
  fs.mkdirSync(dir, { recursive: true })

  function answer(id, result) {
    writeFileAtomic(path.join(dir, `${id}.answer.json`), JSON.stringify(result) + "\n", 0o644)
    fs.rmSync(path.join(dir, `${id}.json`), { force: true })
    pending.delete(id)
  }

  function scan() {
    let names = []
    try {
      names = fs.readdirSync(dir)
    } catch {
      return
    }
    for (const name of names) {
      const file = path.join(dir, name)
      if (name.endsWith(".answer.json")) {
        // Answers the tool never read (it gave up waiting) go after ten minutes.
        try {
          if (Date.now() - fs.statSync(file).mtimeMs > 600_000) fs.rmSync(file, { force: true })
        } catch {}
        continue
      }
      if (!name.endsWith(".json") || pending.has(name.slice(0, -5))) continue
      let text = ""
      try {
        const stat = fs.lstatSync(file)
        if (stat.isFile() && stat.size < 4096) text = fs.readFileSync(file, "utf8")
      } catch {}
      const r = parseRequest(text, { packs: packs.catalog })
      if (!r || pending.size >= MAX) {
        fs.rmSync(file, { force: true })
        if (r) answer(r.id, { decision: "denied", message: "Too many requests are waiting for the user." })
        continue
      }
      pending.set(r.id, r)
      log.info?.(`agent asks: ${r.type} ${r.pack ?? r.host}`)
    }
  }

  const timer = setInterval(scan, poll)
  timer.unref?.()
  scan()

  return {
    scan,
    stop: () => clearInterval(timer),
    list: () => [...pending.values()].sort((a, b) => a.time - b.time),
    async decide(id, decision) {
      const r = pending.get(id)
      if (!r) return undefined
      if (decision !== "allow") {
        answer(id, { decision: "denied", message: "The user said no." })
        return { ...r, decision: "denied" }
      }
      if (r.type === "egress") {
        settings.addAllowedHost(r.host)
        answer(id, { decision: "allowed", message: `${r.host} is now reachable (ports 80 and 443).` })
      } else {
        try {
          packs.install(r.pack)
          answer(id, { decision: "allowed", message: `The user approved it: ${r.pack} is installing now. Check with env_status, or run clank-pack list, in a minute or two.` })
        } catch (e) {
          answer(id, { decision: "failed", message: e.message })
        }
      }
      return { ...r, decision: "allowed" }
    },
  }
}
