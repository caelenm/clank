// Incognito sessions (the ghost at the top right): nothing of them is kept.
//
//   - They work in a folder in the server's RAM (/tmp/incognito/<id>, a tmpfs), never on disk.
//   - When you leave one (or close the tab), the session is deleted from opencode with its
//     messages and subagents, and its folder goes too. One left behind (a closed laptop) is
//     deleted once it has been idle for IDLE_MS, and at start.
//   - The agent can't save memories from one, and session search skips them.
//   - Usage keeps only what one cost, per day, as "Untitled": no title, folder or text.
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { UserError, writeFileAtomic } from "./settings.mjs"

export const INCOGNITO_ROOT = "/tmp/incognito"
export const IDLE_MS = 30 * 60_000
const ID_RE = /^[a-f0-9]{16}$/
const SESSION_RE = /^ses_\w{6,60}$/

/** Whether an opencode session (or the root it belongs to) is incognito. */
export const isIncognito = (s) => s?.metadata?.clankIncognito === true

/** The folder an incognito session works in, or undefined when `dir` isn't one. */
export function incognitoDir(dir) {
  const rel = path.posix.relative(INCOGNITO_ROOT, String(dir ?? ""))
  return ID_RE.test(rel) ? path.posix.join(INCOGNITO_ROOT, rel) : undefined
}

/**
 * @param stateDir  the gateway's own volume: the usage ledger (cost per day, nothing else)
 * @param request   (method, path, opts) => opencode server API
 * @param shell     (cwd, command) => runs in the server (where /tmp/incognito lives)
 */
export function createIncognito({ stateDir, request, shell, log = console, now = () => Date.now() }) {
  const ledgerFile = path.join(stateDir, "usage-incognito.json")
  /** Session ids known to be incognito, for refusing the agent's memories without a lookup. */
  const known = new Set()

  function ledger() {
    try {
      const rows = JSON.parse(fs.readFileSync(ledgerFile, "utf8"))
      return Array.isArray(rows) ? rows.filter((r) => r && typeof r.day === "string" && Number.isFinite(r.cost)) : []
    } catch {
      return []
    }
  }

  async function allSessions() {
    const sessions = []
    let cursor
    for (let i = 0; i < 50; i++) {
      const page = await request("GET", "/api/session", { query: { limit: 200, cursor } })
      sessions.push(...page.data)
      cursor = page.cursor?.next
      if (!cursor || page.data.length < 200) break
    }
    return sessions
  }

  /** Cost per day of one session's assistant messages. */
  async function costByDay(id) {
    const days = new Map()
    let next
    for (let i = 0; i < 100; i++) {
      const page = await request("GET", `/api/session/${id}/message`, {
        query: next ? { type: "assistant", limit: 200, cursor: next } : { type: "assistant", limit: 200, order: "asc" },
      })
      for (const m of page.data) {
        if (!m.cost) continue
        const day = new Date(m.time.completed ?? m.time.created).toISOString().slice(0, 10)
        days.set(day, (days.get(day) ?? 0) + m.cost)
      }
      next = page.cursor?.next
      if (!next || page.data.length < 200) break
    }
    return days
  }

  /** A fresh folder in the server's RAM for a new incognito session. */
  async function start() {
    const id = crypto.randomBytes(8).toString("hex")
    const dir = path.posix.join(INCOGNITO_ROOT, id)
    // A git repo, so Code's diff and changed-files views work in it; nothing here reaches the disk.
    const r = await shell("/workspace", `mkdir -p '${dir}' && cd '${dir}' && git init -q 2>/dev/null; printf ok`)
    if (r.exit !== 0) throw new UserError(`Could not make the incognito folder: ${r.output.slice(0, 200)}`, 502)
    return { directory: dir }
  }

  function register(sessionID) {
    if (!SESSION_RE.test(String(sessionID))) throw new UserError("Not a session id")
    known.add(sessionID)
  }

  /** Deletes an incognito session, its subagents and its folder, keeping only its cost in Usage. */
  async function end(sessionID, sessions) {
    if (!SESSION_RE.test(String(sessionID))) throw new UserError("Not a session id")
    let info
    try {
      info = (await request("GET", `/api/session/${sessionID}`)).data
    } catch {
      known.delete(sessionID)
      return { ended: false }
    }
    // Only ever an incognito session: this route can't delete anything else.
    if (!isIncognito(info)) throw new UserError("Not an incognito session", 403)
    const children = (sessions ?? (await allSessions())).filter((s) => s.parentID === sessionID)
    const days = new Map()
    for (const s of [info, ...children])
      for (const [day, cost] of await costByDay(s.id).catch(() => new Map())) days.set(day, (days.get(day) ?? 0) + cost)
    const rows = ledger()
    // The session counts once, on its first day; its cost on every day it ran.
    ;[...days].sort(([a], [b]) => (a < b ? -1 : 1)).forEach(([day, cost], i) => rows.push({ day, cost, sessions: i === 0 ? 1 : 0 }))
    // Days that cost nothing still count the session, on the day it started.
    if (!days.size) rows.push({ day: new Date(info.time?.created ?? now()).toISOString().slice(0, 10), cost: 0, sessions: 1 })
    writeFileAtomic(ledgerFile, JSON.stringify(merge(rows)) + "\n", 0o600)
    await request("DELETE", `/api/session/${sessionID}`).catch((e) => log.warn?.(`incognito: delete ${sessionID}: ${e.message}`))
    const dir = incognitoDir(info.location?.directory)
    if (dir) await shell("/workspace", `rm -rf '${dir}'`).catch(() => {})
    known.delete(sessionID)
    return { ended: true }
  }

  /** Ends incognito sessions idle for IDLE_MS (all of them with `all`), and folders no session uses. */
  async function sweep({ all = false } = {}) {
    const sessions = await allSessions()
    const live = sessions.filter((s) => !s.parentID && isIncognito(s))
    for (const s of live) known.add(s.id)
    let ended = 0
    for (const s of live) {
      if (!all && now() - (s.time?.updated ?? 0) < IDLE_MS) continue
      await end(s.id, sessions).catch((e) => log.warn?.(`incognito: ${s.id}: ${e.message}`))
      ended++
    }
    // Folders whose session is gone (the gateway restarted between start and the first message).
    const keep = new Set(live.filter((s) => all || now() - (s.time?.updated ?? 0) < IDLE_MS).map((s) => incognitoDir(s.location?.directory)).filter(Boolean))
    const r = await shell("/workspace", `ls -1 ${INCOGNITO_ROOT} 2>/dev/null || true`).catch(() => ({ output: "" }))
    for (const name of r.output.split("\n").map((x) => x.trim())) {
      const dir = incognitoDir(path.posix.join(INCOGNITO_ROOT, name))
      // A folder younger than IDLE_MS may belong to a session that is being created right now.
      if (dir && !keep.has(dir) && all) await shell("/workspace", `rm -rf '${dir}'`).catch(() => {})
    }
    return { ended }
  }

  return {
    start,
    register,
    end,
    sweep,
    /** For memories: the agent's `remember` is refused in these. */
    has: (sessionID) => known.has(sessionID),
    /** Usage rows, one per day, all "Untitled". */
    usage: () => merge(ledger()),
  }
}

/** One row per day. */
function merge(rows) {
  const byDay = new Map()
  for (const r of rows) {
    const cur = byDay.get(r.day) ?? { day: r.day, cost: 0, sessions: 0 }
    cur.cost += Number(r.cost) || 0
    cur.sessions += Number(r.sessions) || 0
    byDay.set(r.day, cur)
  }
  return [...byDay.values()].sort((a, b) => (a.day < b.day ? 1 : -1))
}
