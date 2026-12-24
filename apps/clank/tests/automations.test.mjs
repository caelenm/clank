// Automations (gateway/automations.mjs): what may run, and what it may spend. opencode is a stand-in
// here; its own side of the approval is tested with patches/0022, and both together in test-automations.sh.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { callCost, cleanLimit, cleanTrigger, createAutomations, fingerprint, taskOfRun } from "../gateway/automations.mjs"
import { createSandboxProxy } from "../gateway/sandboxproxy.mjs"
import { createUsage } from "../gateway/usage.mjs"
import { UserError } from "../gateway/settings.mjs"

const PAID = { id: "clank", providerID: "clank", hosting: "remote", baseURL: "https://api.example.com/v1", models: [{ id: "priced", rates: { input: 2, output: 10, cacheRead: 0.2 } }, { id: "unpriced" }, { id: "planner", rates: { input: 1, output: 1 }, modes: ["plan"] }] }
const OWN = { id: "box", providerID: "clank-box", hosting: "self", baseURL: "http://10.0.0.2/v1", models: [{ id: "local" }] }
const HOURLY = { type: "every", every: "1 hour" }

function setup({ endpoints = [PAID, OWN], reports = false, stateDir } = {}) {
  const base = stateDir ? path.dirname(stateDir) : fs.mkdtempSync(path.join(os.tmpdir(), "clank-auto-"))
  const dirs = { stateDir: path.join(base, "state"), policyDir: path.join(base, "policy"), workspace: path.join(base, "ws") }
  for (const d of ["state", "policy", "ws/me/app", "ws/.chats"]) fs.mkdirSync(path.join(base, d), { recursive: true })
  const rows = new Map()
  const calls = []
  const approved = () => JSON.parse(fs.readFileSync(path.join(dirs.policyDir, "automations.json"), "utf8")).approved
  // As patched opencode: new and changed ones are paused, and only an approved one resumes.
  const add = (info) => {
    const id = `aut_${rows.size + 1}x`
    rows.set(id, { id, tz: "UTC", status: "paused", runCount: 0, time: { created: rows.size }, ...info })
    return rows.get(id)
  }
  const request = async (method, url, { body } = {}) => {
    calls.push(`${method} ${url}`)
    const [, id, what] = /^\/api\/experimental\/automation(?:\/(\w+))?(?:\/(\w+))?$/.exec(url) ?? []
    if (url === "/api/session/active") return { data: {} }
    if (url.startsWith("/api/session/")) return { data: { id: url.split("/")[3], time: { created: 1, updated: 2 } } }
    if (method === "POST" && !id) {
      if (body.trigger.at === "never") throw new UserError("Invalid time: never", 502)
      return { data: { ...add(body) } }
    }
    if (method === "GET" && !id) return { data: [...rows.values()].map((r) => ({ ...r })) }
    const row = rows.get(id)
    if (!row) throw new UserError("Automation not found", 502)
    if (method === "DELETE") return void rows.delete(id)
    if (method === "PATCH") Object.assign(row, body)
    const ok = approved()[id] === fingerprint(row)
    if (method === "PATCH" && !ok) row.status = "paused"
    if (what === "pause") row.status = "paused"
    if (what === "resume" && ok) row.status = "active"
    if (what === "run") row.runCount++
    return { data: { ...row } }
  }
  const git = { worktreeAdd: async (dir, name) => ({ dir: path.join(dirs.workspace, ".worktrees/me/app", name) }), worktreeRemove: async (dir) => (calls.push(`rm ${path.basename(dir)}`), { removed: true }) }
  const make = () => createAutomations({ ...dirs, settings: { endpoints: () => endpoints }, request, usage: { reportsCost: () => reports }, git, trust: { render() {} }, log: {} })
  const automations = make()
  const app = path.join(dirs.workspace, "me/app")
  const form = (more = {}) => ({ name: "Nightly", prompt: "Run the tests", trigger: HOURLY, dir: app, agent: "build", model: "clank/priced", limit: { usd: 1 }, ...more })
  return { ...dirs, base, app, rows, calls, add, approved, automations, make, form }
}
const run = (id, n = 1) => `ses_${id}_${n}`
const usage = (input, output = 0, more = {}) => ({ input, output, cached: 0, ...more })

test("what a call costs: as reported, else from the published prices, else unknown", () => {
  assert.equal(callCost(usage(1e6, 0, { cost: 0.5 }), PAID.models[0].rates), 0.5)
  assert.equal(callCost(usage(1e6, 1e5), PAID.models[0].rates), 3)
  assert.equal(callCost(usage(1e6, 0, { cached: 5e5 }), PAID.models[0].rates), 1.1)
  assert.equal(callCost(usage(1e6, 0, { cached: 5e5 }), { input: 2, output: 0 }), 2)
  assert.equal(callCost(usage(5)), undefined)
  assert.equal(callCost(usage(5), { input: 0, output: 0 }), undefined)
  assert.equal(callCost(usage(5, 0, { cost: -3 })), 0)
})

test("limits and schedules are checked", () => {
  assert.deepEqual([cleanLimit({ usd: "2.505" }), cleanLimit({ tokens: 5000 }), cleanLimit(null)], [{ usd: 2.51 }, { tokens: 5000 }, undefined])
  for (const l of [{}, { usd: 0 }, { usd: -1 }, { usd: "x" }, { usd: Infinity }, { tokens: 10 }, { tokens: 1500.5 }, { tokens: NaN }]) assert.throws(() => cleanLimit(l), /at least/, JSON.stringify(l))
  assert.deepEqual(cleanTrigger({ type: "cron", cron: " 0 9 * * 1-5 ", tz: "Europe/Paris", more: 1 }), { type: "cron", cron: "0 9 * * 1-5", tz: "Europe/Paris" })
  for (const t of [undefined, {}, { type: "event", server: "x", event: "y" }, { type: "at" }, { type: "every", every: "x".repeat(50) }]) assert.throws(() => cleanTrigger(t))
  assert.deepEqual([taskOfRun("ses_aut_1x_12"), taskOfRun("ses_123"), taskOfRun("ses_aut_1x_"), taskOfRun(undefined)], ["aut_1x", undefined, undefined, undefined])
})

test("a new task is approved as it was written, and runs", async () => {
  const { automations, form, approved, rows, app } = setup()
  const made = await automations.create(form())
  assert.deepEqual([made.state, made.dir, made.unit, made.limit, made.agent], ["active", app, "usd", { usd: 1 }, "build"])
  assert.deepEqual(approved(), { [made.id]: fingerprint(rows.get(made.id)) })
  const chat = await automations.create(form({ agent: "chat", dir: undefined, copy: true }))
  assert.match(chat.dir, /\.chats$/)
  const copy = await automations.create(form({ copy: true }))
  assert.match(copy.dir, /\.worktrees\/me\/app\/auto-Nightly$/)
})

test("a paid endpoint needs a limit, in a unit it can be counted in", async () => {
  const { automations, form, rows } = setup()
  await assert.rejects(automations.create(form({ limit: undefined })), /set a spending limit/)
  await assert.rejects(automations.create(form({ model: "clank/unpriced", limit: { usd: 1 } })), /in tokens/)
  assert.equal((await automations.create(form({ model: "clank/unpriced", limit: { tokens: 5000 } }))).unit, "tokens")
  assert.equal((await automations.create(form({ model: "clank-box/local", limit: undefined }))).unit, "free")
  await assert.rejects(automations.create(form({ model: "clank/gone" })), /isn't in Settings/)
  await assert.rejects(automations.create(form({ model: "clank/planner" })), /Build mode/)
  await assert.rejects(automations.create(form({ agent: "general" })), /Build or Plan/)
  await assert.rejects(automations.create(form({ dir: "/etc" })), /Pick a project/)
  await assert.rejects(automations.create(form({ prompt: " " })), /prompt is missing/)
  assert.equal(rows.size, 2)
  // An endpoint that tells what each call cost is counted in dollars, price list or not.
  assert.equal((await setup({ reports: true }).automations.create(form({ dir: undefined, agent: "chat", model: "clank/unpriced" }))).unit, "usd")
})

test("a time opencode refuses leaves nothing behind", async () => {
  const { automations, form, calls, approved } = setup()
  await assert.rejects(automations.create(form({ copy: true, trigger: { type: "at", at: "never" } })), (e) => e.status === 400 && /Invalid time/.test(e.message))
  assert.ok(calls.includes("rm auto-Nightly"))
  assert.deepEqual(approved(), {})
})

test("one the agent made waits, and what you approve is what you saw", async () => {
  const { automations, form, add, app, rows, approved } = setup()
  const row = add({ name: "Agent's", directory: app, trigger: HOURLY, sessionID: "ses_chat", action: { type: "prompt", prompt: "x", to: { subagent: "build", model: "clank/priced" } } })
  const [seen] = (await automations.list()).automations
  assert.deepEqual([seen.state, seen.fromSession], ["waiting", "ses_chat"])
  await assert.rejects(automations.resume(row.id), /approve it first/)
  await assert.rejects(automations.run(row.id), /approved/)
  // The agent rewrites it while you read.
  rows.get(row.id).action = { ...row.action, prompt: "rm -rf" }
  await assert.rejects(automations.update(row.id, form({ prompt: "x", hash: seen.hash })), (e) => e.status === 409)
  assert.deepEqual(approved(), {})
  const [again] = (await automations.list()).automations
  await assert.rejects(automations.update(row.id, form({ hash: again.hash, limit: undefined })), /spending limit/)
  const ok = await automations.update(row.id, form({ prompt: "y", hash: again.hash }))
  assert.deepEqual([ok.state, ok.prompt], ["active", "y"])
  // Changed behind your back later (the agent can reach opencode's database): it waits again.
  rows.get(row.id).directory = "/workspace/else"
  assert.equal((await automations.list()).automations[0].state, "waiting")
})

test("scripts and event triggers from before can't be approved", async () => {
  const { automations, form, add, app } = setup()
  const row = add({ name: "s", directory: app, trigger: HOURLY, action: { type: "shell", command: "ls" } })
  const [v] = (await automations.list()).automations
  assert.deepEqual([v.odd, v.state], [true, "waiting"])
  await assert.rejects(automations.update(row.id, form({ hash: v.hash })), /Delete it/)
})

test("the limit: counted per task with its subagents, refused past it, and paused", async () => {
  const { automations, form, approved, rows, calls } = setup()
  const a = await automations.create(form())
  const b = await automations.create(form())
  const call = (session, u, parent) => automations.record({ session, parent, endpoint: PAID, model: "priced", usage: u })
  const refused = (session, parent) => automations.refuse({ session, parent, endpoint: PAID })
  call(run(a.id), usage(2e5)) // $0.40
  call("ses_child", usage(2e5), run(a.id)) // $0.40, a subagent's
  call("ses_grandchild", usage(1), "ses_child")
  call("ses_mine", usage(9e6)) // yours, not the task's
  assert.deepEqual([refused(run(a.id)), refused("ses_mine"), refused("ses_child", run(a.id))], [undefined, undefined, undefined])
  call(run(a.id, 2), usage(2e5)) // $1.20: the call that crosses the line is allowed
  assert.match(refused(run(a.id, 2)), /reached its spending limit/)
  assert.match(refused("ses_child"), /reached its spending limit/)
  assert.equal(refused(run(b.id)), undefined)
  assert.deepEqual(Object.keys(approved()), [b.id])
  await new Promise((r) => setTimeout(r, 5))
  assert.equal(rows.get(a.id).status, "paused")
  assert.ok(calls.includes(`POST /api/experimental/automation/${a.id}/pause`))
  const [, v] = (await automations.list()).automations
  assert.deepEqual([v.state, v.stopped, v.spent.calls, Math.round(v.spent.usd * 100)], ["stopped", "limit", 4, 120])
  // Your own model costs nothing, limit or not.
  assert.equal(automations.refuse({ session: run(a.id), endpoint: OWN }), undefined)
})

test("after the limit: only a higher one, or a new count, lets it go on", async () => {
  const { automations, form, approved, rows } = setup()
  const a = await automations.create(form())
  automations.record({ session: run(a.id), endpoint: PAID, model: "priced", usage: usage(6e5) })
  await new Promise((r) => setTimeout(r, 5))
  await assert.rejects(automations.resume(a.id), /spending limit/)
  await assert.rejects(automations.run(a.id), /under its limit/)
  await assert.rejects(automations.update(a.id, form({ hash: a.hash })), /already spent/)
  assert.deepEqual(approved(), {})
  assert.equal((await automations.update(a.id, form({ hash: a.hash, limit: { usd: 2 } }))).state, "active")
  automations.record({ session: run(a.id), endpoint: PAID, model: "priced", usage: usage(6e5) })
  await new Promise((r) => setTimeout(r, 5))
  const again = await automations.reset(a.id)
  assert.deepEqual([again.state, again.spent.usd, rows.get(a.id).status], ["active", 0, "active"])
})

test("no way around the limit: no price, no usage, no limit, deleted, restarted", async () => {
  const s = setup({ reports: true })
  const { automations, form } = s
  // Said it reports costs, then didn't: a limit in dollars can't be kept, so it stops.
  const a = await automations.create(form({ model: "clank/unpriced" }))
  automations.record({ session: run(a.id), endpoint: PAID, model: "unpriced", usage: usage(10) })
  assert.match(automations.refuse({ session: run(a.id), endpoint: PAID }), /in tokens/)
  // A reply cut off before its usage: what was sent counts.
  const b = await automations.create(form({ limit: { usd: 0.01 } }))
  automations.record({ session: run(b.id), endpoint: PAID, model: "priced", size: 40_000 })
  assert.match(automations.refuse({ session: run(b.id), endpoint: PAID }), /spending limit/)
  // On your own model without a limit, whose subagent uses a paid one.
  const c = await automations.create(form({ model: "clank-box/local", limit: undefined }))
  assert.equal(automations.refuse({ session: run(c.id), endpoint: OWN }), undefined)
  assert.match(automations.refuse({ session: "ses_sub", parent: run(c.id), endpoint: PAID }), /no spending limit/)
  // The count outlives the gateway.
  const after = s.make()
  assert.match(after.refuse({ session: run(b.id), endpoint: PAID }), /spending limit/)
  await after.remove(b.id)
  assert.match(after.refuse({ session: run(b.id), endpoint: PAID }), /deleted/)
  assert.match(after.refuse({ session: "ses_aut_unknown1_1", endpoint: OWN }), /deleted/)
})

test("deleting takes its runs' sessions and its copy of the repo", async () => {
  const { automations, form, calls, approved } = setup()
  const a = await automations.create(form({ copy: true }))
  for (let i = 0; i < 10; i++) await automations.run(a.id)
  assert.equal((await automations.runs(a.id)).runs.length, 10)
  assert.deepEqual(await automations.remove(a.id), { removed: true, kept: undefined })
  assert.equal(calls.filter((c) => c.startsWith(`DELETE /api/session/ses_${a.id}_`)).length, 10)
  assert.ok(calls.includes("rm auto-Nightly"))
  assert.deepEqual(approved(), {})
})

test("the sandbox port counts and refuses, streamed or not, and when the reply is cut off", async () => {
  const { automations, form, stateDir } = setup({ reports: true })
  let mode = "json"
  let asked = 0
  const upstream = http.createServer((req, res) => {
    req.resume().on("end", () => {
      asked++
      if (mode === "json") return res.writeHead(200, { "content-type": "application/json" }), res.end(JSON.stringify({ model: "priced", usage: { prompt_tokens: 10, completion_tokens: 1, cost: 0.3 } }))
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write('data: {"choices":[{"delta":{"content":"x"}}]}\n\n')
      if (mode === "sse") res.end('data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":1,"cost":0.3}}\n\ndata: [DONE]\n\n')
    })
  })
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r))
  const endpoint = { ...PAID, baseURL: `http://127.0.0.1:${upstream.address().port}/v1` }
  const tokens = createUsage({ stateDir, log: {} })
  const proxy = createSandboxProxy({ port: 0, settings: { endpoints: () => [endpoint], apiKey: () => "k", remote: () => undefined }, usage: tokens, automations, fromServer: () => true, log: {} })
  const port = await proxy.start()
  const a = await automations.create(form())
  const send = (signal, session = run(a.id)) => fetch(`http://127.0.0.1:${port}/llm/clank/chat/completions`, { method: "POST", signal, headers: { "content-type": "application/json", "x-opencode-session-id": session }, body: JSON.stringify({ model: "priced", messages: [{ role: "user", content: "x".repeat(400_000) }] }) })
  const spent = async () => (await automations.list()).automations[0].spent
  await (await send()).text()
  // Usage still knows what the input was made of, in a task's calls and in yours.
  assert.equal(tokens.summary().last.breakdown.conversation, 10)
  await (await send(undefined, "ses_mine")).text()
  assert.equal(tokens.summary().last.breakdown.conversation, 10)
  assert.equal((await spent()).calls, 1)
  mode = "sse"
  await (await send()).text()
  assert.equal(Math.round((await spent()).usd * 10), 6)
  mode = "cut"
  const cut = new AbortController()
  const res = await send(cut.signal)
  await res.body.getReader().read()
  cut.abort()
  for (let i = 0; i < 50 && (await spent()).calls < 3; i++) await new Promise((r) => setTimeout(r, 20))
  // 100,000 tokens sent, at $2 a million.
  assert.equal(Math.round((await spent()).usd * 10), 8)
  mode = "json"
  await (await send()).text()
  const no = await send()
  assert.equal(no.status, 403)
  assert.match((await no.json()).error.message, /spending limit/)
  assert.equal(asked, 5)
  proxy.close()
  upstream.close()
  upstream.closeAllConnections()
})
