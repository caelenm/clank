#!/usr/bin/env node
// clank-procs: watches how many of the container's processes are in use, and ends what a chat left
// running. The container allows so many processes and threads (pids_limit); at the limit no command
// can start, in any chat.
//
//   clank-procs watch    started once, by the entrypoint, before opencode
//   clank-procs status   what `watch` sees now
//
// `watch` writes <dir>/status.json, and ends the leftovers of the chats that <dir>/clean.json names,
// which the gateway writes (gateway/procs.mjs) when a chat is gone, or idle for a while. It runs all
// the time because at the limit nothing that has to be started first could help.
//
// A leftover has the chat's id in its environment (opencode gives it to every command) and no way up
// to opencode any more: the command that started it has ended. What opencode still manages (a command
// that runs, one in the background, a terminal, MCP servers) is below it and never a leftover. The
// Preview tab's servers, the shared browser and the display drop the id when they start.
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const DIR = process.env.CLANK_PROCS_DIR ?? "/config/state/procs"
const CGROUP = "/sys/fs/cgroup"
const EVERY = 5_000
/** Written again at least this often, so the gateway can tell a stopped watcher from a quiet one. */
const FRESH = 20_000
const GRACE = 3_000
const SESSION_RE = /^ses_\w{6,80}$/

const read = (file) => {
  try {
    return fs.readFileSync(file, "utf8")
  } catch {
    return undefined
  }
}

/** Every process: { pid, ppid, threads, name, session }. */
export function processes(root = "/proc") {
  const out = []
  for (const entry of fs.readdirSync(root)) {
    if (!/^\d+$/.test(entry)) continue
    // The name is in brackets and may hold spaces and brackets itself.
    const stat = /^\d+ \(([\s\S]*)\) (.*)$/m.exec(read(`${root}/${entry}/stat`) ?? "")
    if (!stat) continue
    const f = stat[2].split(" ")
    if (f[0] === "Z") continue // ended already; its parent hasn't noticed
    const session = /(?:^|\0)OPENCODE_SESSION_ID=([^\0]*)/.exec(read(`${root}/${entry}/environ`) ?? "")?.[1]
    out.push({ pid: Number(entry), ppid: Number(f[1]), threads: Number(f[17]), name: stat[1], ...(session && SESSION_RE.test(session) ? { session } : {}) })
  }
  return out
}

/** The leftovers, as Map(session → processes). `main` is opencode; without it nothing is one. */
export function leftovers(all, main) {
  const found = new Map()
  const byPid = new Map(all.map((p) => [p.pid, p]))
  if (!byPid.has(main)) return found
  for (const p of all) {
    let session
    let managed = false
    const seen = new Set()
    for (let at = p; at && !seen.has(at.pid); at = byPid.get(at.ppid)) {
      seen.add(at.pid)
      if (at.pid === main) managed = true
      // A child that dropped its environment (a browser's helpers) goes with the nearest parent that has one.
      session ??= at.session
    }
    if (managed || !session) continue
    if (!found.has(session)) found.set(session, [])
    found.get(session).push(p)
  }
  return found
}

function snapshot(main) {
  const number = (file) => Number(read(`${CGROUP}/${file}`)?.trim()) || undefined
  const left = [...leftovers(processes(), main)].map(([session, list]) => ({
    session,
    processes: list.length,
    threads: list.reduce((n, p) => n + p.threads, 0),
    names: [...new Set(list.map((p) => p.name))].slice(0, 4),
  }))
  return { used: number("pids.current"), max: number("pids.max"), leftovers: left.sort((a, b) => b.threads - a.threads) }
}

const kill = (p, signal) => {
  try {
    process.kill(p.pid, signal)
  } catch {}
}

/** Ends the leftovers of these sessions: asked first, then made to. Returns how many there were. */
export async function clean(sessions, main, { grace = GRACE, list = processes, end = kill } = {}) {
  const wanted = new Set(sessions)
  const pick = () => [...leftovers(list(), main)].flatMap(([session, found]) => (wanted.has(session) ? found : []))
  const first = pick()
  for (const p of first) end(p, "SIGTERM")
  if (!first.length) return 0
  await new Promise((r) => setTimeout(r, grace))
  // Looked up again: what is still a leftover now, whatever has got its number meanwhile.
  for (const p of pick()) end(p, "SIGKILL")
  return first.length
}

function write(file, value) {
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value) + "\n")
  fs.renameSync(tmp, file)
}

async function watch() {
  // The entrypoint starts this and then becomes opencode.
  const main = process.ppid
  fs.mkdirSync(DIR, { recursive: true })
  const request = path.join(DIR, "clean.json")
  let last = ""
  let written = 0
  for (;;) {
    // Without opencode there is nothing to watch for: the container is stopping.
    if (process.ppid !== main) return
    try {
      const asked = read(request)
      if (asked !== undefined) {
        fs.rmSync(request, { force: true })
        const { sessions } = JSON.parse(asked)
        if (Array.isArray(sessions)) await clean(sessions.filter((s) => SESSION_RE.test(String(s))).slice(0, 1000), main)
      }
      const now = snapshot(main)
      const text = JSON.stringify(now)
      if (text !== last || Date.now() - written > FRESH) {
        write(path.join(DIR, "status.json"), { at: Date.now(), ...now })
        last = text
        written = Date.now()
      }
    } catch (e) {
      console.error(`clank-procs: ${e.message}`)
    }
    await new Promise((r) => setTimeout(r, EVERY))
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "watch") await watch()
  else console.log(read(path.join(DIR, "status.json"))?.trim() ?? "{}")
}
