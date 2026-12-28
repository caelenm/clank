// Unit tests for Settings → Internet & sandbox → Chats (gateway/sessions.mjs).
//   node --test apps/clank/tests/sessions.test.mjs
import test from "node:test"
import assert from "node:assert/strict"
import { createSessions } from "../gateway/sessions.mjs"

const W = "/workspace"
const s = (id, over = {}) => ({ id, location: { directory: `${W}/me/app` }, metadata: { clankSurface: "code" }, ...over })
const chat = (id, over = {}) => s(id, { location: { directory: `${W}/.chats` }, metadata: { clankSurface: "chat" }, ...over })

/** opencode's list (pages, newest first) and delete (children go too), as far as this needs them. */
function setup(sessions, { fail = [], keep = {}, onDelete = () => {} } = {}) {
  let all = [...sessions]
  const removed = []
  const request = async (method, path, { query } = {}) => {
    if (method === "GET") {
      const from = Number(query.cursor ?? 0)
      const data = all.slice(from, from + query.limit)
      return { data, cursor: { next: data.length ? String(from + data.length) : undefined } }
    }
    const id = path.split("/").at(-1)
    await onDelete(id)
    if (fail.includes(id)) throw new Error("busy")
    all = all.filter((x) => x.id !== id && x.parentID !== id)
  }
  const worktreeRemove = async (dir) => (removed.push(dir), keep[dir] ? { removed: false, reason: keep[dir] } : { removed: true })
  return { sessions: createSessions({ request, worktreeRemove, workspace: W, log: {} }), removed, ids: () => all.map((x) => x.id).sort(), add: (x) => all.push(x) }
}

const mixed = () => [
  chat("ses_c1"),
  chat("ses_c2", { time: { archived: 1 } }),
  s("ses_old", { metadata: undefined, location: { directory: `${W}/.chats/x` } }), // from before they were tagged
  s("ses_k1"),
  s("ses_k1sub", { parentID: "ses_k1" }),
  s("ses_aut_19ab_3"),
  chat("ses_ghost", { metadata: { clankSurface: "chat", clankIncognito: true } }),
]

test("counts what each button would delete", async () => {
  assert.deepEqual(await setup(mixed()).sessions.count(), { chat: 3, code: 1 })
})

test("chats only, Code sessions only, or both; runs and incognito stay", async () => {
  const a = setup(mixed())
  const r = await a.sessions.removeAll("chat")
  assert.deepEqual(r.deleted.sort(), ["ses_c1", "ses_c2", "ses_old"])
  assert.deepEqual(r.left, { chat: 0, code: 1 })
  assert.deepEqual(a.ids(), ["ses_aut_19ab_3", "ses_ghost", "ses_k1", "ses_k1sub"])
  const b = setup(mixed())
  await b.sessions.removeAll("code")
  assert.deepEqual(b.ids(), ["ses_aut_19ab_3", "ses_c1", "ses_c2", "ses_ghost", "ses_old"])
  const c = setup(mixed())
  await c.sessions.removeAll("all")
  assert.deepEqual(c.ids(), ["ses_aut_19ab_3", "ses_ghost"])
})

test("a request that doesn't say what to delete deletes nothing", async () => {
  const a = setup(mixed())
  for (const kind of [undefined, "", "everything", true, ["all"]]) await assert.rejects(a.sessions.removeAll(kind), /Say what to delete/)
  assert.equal(a.ids().length, 7)
})

test("more than one page", async () => {
  const a = setup(Array.from({ length: 450 }, (_, i) => chat(`ses_${i}`)))
  assert.equal((await a.sessions.removeAll("all")).deleted.length, 450)
  assert.deepEqual(a.ids(), [])
})

test("worktrees: removed once, kept with the reason, and left to a session that still uses them", async () => {
  const wt = (n) => ({ location: { directory: `${W}/.worktrees/me/app/${n}` } })
  const a = setup([s("ses_1", wt("one")), s("ses_1b", wt("one")), s("ses_2", wt("two")), s("ses_3", wt("three")), s("ses_3b", wt("three")), s("ses_4")], {
    fail: ["ses_3b"],
    keep: { [`${W}/.worktrees/me/app/two`]: "uncommitted changes" },
  })
  const r = await a.sessions.removeAll("all")
  assert.deepEqual(a.removed.sort(), [`${W}/.worktrees/me/app/one`, `${W}/.worktrees/me/app/two`])
  assert.deepEqual(r.kept, [{ name: "me/app/two", reason: "uncommitted changes" }])
  assert.deepEqual(r.failed, [{ id: "ses_3b", error: "busy" }])
  assert.deepEqual(r.left, { chat: 0, code: 1 })
})

test("one at a time, and again after a failure; a chat started meanwhile stays", async () => {
  let go
  const gate = new Promise((r) => (go = r))
  const a = setup([chat("ses_1")], { onDelete: () => gate })
  const first = a.sessions.removeAll("all")
  await assert.rejects(a.sessions.removeAll("all"), /already/)
  await new Promise((r) => setTimeout(r, 5))
  a.add(chat("ses_new"))
  go()
  assert.deepEqual((await first).deleted, ["ses_1"])
  assert.deepEqual(a.ids(), ["ses_new"])
  assert.deepEqual((await a.sessions.removeAll("all")).deleted, ["ses_new"])
})
