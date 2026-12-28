// The agent's container allows so many processes; at the limit no command can start, in any chat.
// server/clank-procs.mjs counts them there and ends what chats left running. This decides which chats:
// one that is gone, or one that has done nothing for IDLE_MS. The Container card in Settings →
// Internet & sandbox shows the count and clears the rest at once.
//
// The two talk through files in <config>/state/procs, which the agent can write too. So what is read
// here is only counts and names, clipped; and a request can only end leftovers, which are the agent's.
import fs from "node:fs"
import path from "node:path"
import { writeFileAtomic } from "./settings.mjs"

export const IDLE_MS = 30 * 60_000
/** Older than this, the watcher isn't running (an older server image, a restart). */
const STALE_MS = 60_000
/** From this share on the page warns. */
export const NEARLY = 0.85
const SESSION_RE = /^ses_\w{6,80}$/
const count = (v) => (Number.isInteger(v) && v >= 0 && v < 1e7 ? v : undefined)

export function createProcs({ dir, request, log = console, now = Date.now }) {
  const file = path.join(dir, "status.json")

  function status() {
    let raw
    try {
      const stat = fs.lstatSync(file)
      if (stat.isFile() && stat.size < 256 * 1024) raw = JSON.parse(fs.readFileSync(file, "utf8"))
    } catch {}
    const used = count(raw?.used)
    const max = count(raw?.max)
    if (used === undefined || !(Math.abs(now() - raw.at) < STALE_MS)) return { known: false, leftovers: [] }
    const leftovers = (Array.isArray(raw.leftovers) ? raw.leftovers : [])
      .filter((l) => SESSION_RE.test(String(l?.session)))
      .slice(0, 200)
      .map((l) => ({
        session: l.session,
        processes: count(l.processes) ?? 0,
        threads: count(l.threads) ?? 0,
        names: (Array.isArray(l.names) ? l.names : []).slice(0, 4).map((n) => String(n).slice(0, 40)),
      }))
    return { known: true, used, ...(max ? { max, nearly: used / max >= NEARLY } : {}), leftovers }
  }

  const ask = (sessions) => {
    if (!sessions.length) return
    fs.mkdirSync(dir, { recursive: true })
    writeFileAtomic(path.join(dir, "clean.json"), JSON.stringify({ sessions }) + "\n", 0o644)
  }

  /** A chat with its parents (a subagent's commands carry the subagent's id): is it gone, busy, and since when idle? */
  async function look(id, active) {
    let busy = false
    let updated = 0
    for (let at = id, i = 0; at && i < 10; i++) {
      let info
      try {
        info = (await request("GET", `/api/session/${at}`)).data
      } catch (e) {
        // Only "there is no such chat" means gone. A server that can't answer says nothing about it.
        if (e.upstream === 404) return { gone: true, busy, updated }
        throw e
      }
      busy ||= Boolean(active[at])
      updated = Math.max(updated, info?.time?.updated ?? 0)
      at = info?.parentID
    }
    return { gone: false, busy, updated }
  }

  /** Ends the leftovers of chats that are gone or idle; with `all`, of every chat that isn't running now. */
  async function sweep({ all = false } = {}) {
    const { leftovers } = status()
    if (!leftovers.length) return { cleared: 0 }
    const active = (await request("GET", "/api/session/active"))?.data ?? {}
    const sessions = []
    for (const { session } of leftovers) {
      const s = await look(session, active).catch((e) => (log.warn?.(`procs: ${session}: ${e.message}`), undefined))
      if (s && (s.gone || (!s.busy && (all || now() - s.updated > IDLE_MS)))) sessions.push(session)
    }
    ask(sessions)
    return { cleared: leftovers.filter((l) => sessions.includes(l.session)).reduce((n, l) => n + l.processes, 0) }
  }

  return { status, sweep }
}
