// What chats leave running, and which of it is ended (server/clank-procs.mjs, gateway/procs.mjs).
//   node --test apps/clank/tests/procs.test.mjs
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { clean, leftovers, processes } from "../server/clank-procs.mjs"
import { createProcs, IDLE_MS } from "../gateway/procs.mjs"

const A = "ses_aaaaaaaa"
const B = "ses_bbbbbbbb"
const p = (pid, ppid, name, session) => ({ pid, ppid, name, threads: 2, ...(session && { session }) })
/** 1 is tini, 7 opencode. */
const tree = () => [
  p(1, 0, "tini"),
  p(7, 1, "bun"),
  p(8, 7, "node"), // an MCP server
  p(20, 7, "bash", A), // a command that runs, or one opencode keeps in the background
  p(21, 20, "npm", A),
  p(30, 1, "chrome", A), // its command ended
  p(31, 30, "chrome"), // a helper that dropped its environment
  p(40, 1, "node", B),
  p(50, 1, "node"), // a Preview server, the shared browser: no chat's id
  p(51, 50, "python3"),
]
const pids = (map) => Object.fromEntries([...map].map(([s, list]) => [s, list.map((x) => x.pid)]))

test("a leftover has a chat's id and no way up to opencode", () => {
  assert.deepEqual(pids(leftovers(tree(), 7)), { [A]: [30, 31], [B]: [40] })
})

test("without opencode there are none: nothing could be told apart", () => {
  assert.equal(leftovers(tree(), 99).size, 0)
  assert.equal(leftovers([p(5, 6, "a", A), p(6, 5, "b", A)], 7).size, 0)
})

test("a loop of parents ends", () => {
  assert.deepEqual(pids(leftovers([p(7, 1, "bun"), p(5, 6, "a", A), p(6, 5, "b", A)], 7)), { [A]: [5, 6] })
})

test("ends only the chats asked for: first politely, then for good", async () => {
  let now = tree()
  const sent = []
  const end = (x, signal) => {
    sent.push([x.pid, signal])
    if (signal === "SIGKILL" || x.pid === 31) now = now.filter((y) => y.pid !== x.pid)
  }
  assert.equal(await clean([A], 7, { grace: 1, list: () => now, end }), 2)
  assert.deepEqual(sent, [[30, "SIGTERM"], [31, "SIGTERM"], [30, "SIGKILL"]])
  assert.deepEqual(now.map((x) => x.pid), [1, 7, 8, 20, 21, 40, 50, 51])
  assert.equal(await clean(["ses_nobody00"], 7, { grace: 1, list: () => now, end: () => assert.fail() }), 0)
})

test("reads /proc: names with spaces and brackets, threads, the chat's id; not what has ended", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clank-proc-"))
  const add = (pid, stat, environ = "") => (fs.mkdirSync(`${root}/${pid}`), fs.writeFileSync(`${root}/${pid}/stat`, stat), fs.writeFileSync(`${root}/${pid}/environ`, environ))
  const rest = "7 9 9 0 -1 4194304 1 0 0 0 5 5 0 0 20 0 22 0 12345 1 1"
  add(9, `9 (a (b) c) S ${rest}\n`, `PATH=/bin\0OPENCODE_SESSION_ID=${A}\0X=1\0`)
  add(10, `10 (sh) Z ${rest}\n`)
  add(11, `11 (sh) S ${rest}\n`, "NOT_OPENCODE_SESSION_ID=ses_zzzzzzzz\0OPENCODE_SESSION_ID=../x\0")
  fs.mkdirSync(`${root}/self`)
  assert.deepEqual(processes(root).sort((a, b) => a.pid - b.pid), [
    { pid: 9, ppid: 7, threads: 22, name: "a (b) c", session: A },
    { pid: 11, ppid: 7, threads: 22, name: "sh" },
  ])
})

// ---- which chats, decided in the gateway

const NOW = 1_800_000_000_000
function gateway({ sessions = {}, active = {}, status, fail } = {}) {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "clank-procs-")), "procs")
  fs.mkdirSync(dir)
  const l = (session) => ({ session, processes: 2, threads: 30, names: ["chrome"] })
  fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify(status ?? { at: NOW, used: 400, max: 512, leftovers: [l(A), l(B)] }))
  const request = async (method, at) => {
    if (at.endsWith("/active")) return { data: active }
    const id = at.split("/").at(-1)
    if (fail?.includes(id)) throw Object.assign(new Error("busy"), { upstream: 503 })
    if (!sessions[id]) throw Object.assign(new Error("no such session"), { upstream: 404 })
    return { data: { id, ...sessions[id] } }
  }
  const procs = createProcs({ dir, request, log: {}, now: () => NOW })
  const asked = () => (fs.existsSync(path.join(dir, "clean.json")) ? JSON.parse(fs.readFileSync(path.join(dir, "clean.json"), "utf8")).sessions : [])
  return { procs, asked, dir }
}
const at = (ago, over) => ({ time: { updated: NOW - ago }, ...over })

test("a chat that is gone is cleared; one that is there and recent isn't", async () => {
  const g = gateway({ sessions: { [B]: at(60_000) } })
  assert.deepEqual(await g.procs.sweep(), { cleared: 2 })
  assert.deepEqual(g.asked(), [A])
})

test("an idle chat is cleared, a busy one never, however long its step takes", async () => {
  const g = gateway({ sessions: { [A]: at(IDLE_MS + 1), [B]: at(IDLE_MS * 9) }, active: { [B]: {} } })
  await g.procs.sweep()
  assert.deepEqual(g.asked(), [A])
})

test("a subagent's leftovers follow the chat it works for", async () => {
  const sessions = { [A]: at(IDLE_MS * 2, { parentID: "ses_parent01" }), [B]: at(IDLE_MS * 2, { parentID: "ses_parent02" }), ses_parent01: at(IDLE_MS * 2), ses_parent02: at(1000) }
  const g = gateway({ sessions, active: {} })
  await g.procs.sweep()
  assert.deepEqual(g.asked(), [A])
  const busy = gateway({ sessions, active: { ses_parent01: {} } })
  await busy.procs.sweep({ all: true })
  assert.deepEqual(busy.asked(), [B])
})

test("Clear leftovers takes recent chats too, but not one that is working", async () => {
  const g = gateway({ sessions: { [A]: at(1000), [B]: at(1000) }, active: { [B]: {} } })
  assert.deepEqual(await g.procs.sweep({ all: true }), { cleared: 2 })
  assert.deepEqual(g.asked(), [A])
})

test("a server that can't answer isn't taken for a chat that is gone", async () => {
  const g = gateway({ sessions: {}, fail: [A, B] })
  assert.deepEqual(await g.procs.sweep({ all: true }), { cleared: 0 })
  assert.deepEqual(g.asked(), [])
})

test("the count: near the limit it says so; an old, odd or missing one is unknown", () => {
  assert.deepEqual(gateway({ status: { at: NOW, used: 470, max: 512, leftovers: [] } }).procs.status(), { known: true, used: 470, max: 512, nearly: true, leftovers: [] })
  assert.equal(gateway({ status: { at: NOW, used: 403, max: 2048, leftovers: [] } }).procs.status().nearly, false)
  for (const status of [{ at: NOW - 120_000, used: 1 }, { at: NOW, used: -1 }, { used: 5 }, [], "x"]) assert.deepEqual(gateway({ status }).procs.status(), { known: false, leftovers: [] })
  // The agent can write this file: only sound ids and short names come through.
  const odd = gateway({ status: { at: NOW, used: 5, leftovers: [{ session: "../../x" }, { session: A, processes: "9", names: ["n".repeat(500), 7] }, null] } }).procs.status()
  assert.deepEqual(odd.leftovers, [{ session: A, processes: 0, threads: 0, names: ["n".repeat(40), "7"] }])
})
