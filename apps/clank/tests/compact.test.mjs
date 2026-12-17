import { createSandboxProxy } from "../gateway/sandboxproxy.mjs"
import { createSettings } from "../gateway/settings.mjs"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import assert from "node:assert/strict"
import { createCompactor, resolveHelper, modes } from "../gateway/compact.mjs"
import { createUsage } from "../gateway/usage.mjs"
import { contextTrimFile } from "../gateway/features.mjs"

function fixture(fetchImpl, mode = "max") {
  const dest = { providerID: "helper", id: "helper", baseURL: "https://openrouter.ai/api/v1", hosting: "remote",
    models: [{ id: "sample/small:free", ratesSource: "endpoint", rates: { input: 0, output: 0 } }] }
  const source = { providerID: "paid", baseURL: "https://example.com", hosting: "remote", efficiency: true,
    compactor: "helper/sample/small:free", savingsMode: mode, helperPricing: "metadata" }
  function approve() {
    source.helperApproval = JSON.stringify([source.baseURL, source.hosting, dest.baseURL, dest.hosting, source.compactor, source.helperPricing])
  }
  approve()
  const state = { offline: false }
  const settings = { endpoints: () => [source, dest], get: () => state, apiKey: () => "test" }
  const usage = createUsage({})
  const compactor = createCompactor({ verifyHistory: async () => true, settings, usage, fetchImpl })
  const body = () => ({ model: "main", messages: [
    { role: "system", content: "do not transmit" }, { role: "user", content: "look for the result" },
    { role: "tool", tool_call_id: "one", content: "path/file.ts:21 ok\n".repeat(400) },
    { role: "tool", tool_call_id: "two", content: "latest" },
  ] })
  return { source, dest, body, usage, state, settings, approve, ...compactor }
}
const response = () => Response.json({ choices: [{ message: { content: "path/file.ts:21 ok" } }], usage: { prompt_tokens: 2000, completion_tokens: 12 } })

test("source consent is bound to destination, model, price and offline state", () => {
  const { source, dest, approve } = fixture()
  const check = (offline = false) => Boolean(resolveHelper(source, [source, dest], offline))
  assert.equal(check(), true)
  assert.equal(check(true), false)
  dest.baseURL = "https://other.example"
  assert.equal(check(), false)
  approve()
  dest.models[0].rates.input = 1
  assert.equal(check(), false)
  source.helperPricing = "free"
  approve()
  assert.equal(check(), false)
  delete dest.models[0].rates
  assert.equal(check(), true)
  source.hosting = "self"
  assert.equal(check(), false)
})
test("tool-free incremental summaries are cached, source-bound and separately metered", async () => {
  let calls = 0
  const f = fixture(async (url, req) => {
    calls++
    const data = JSON.parse(req.body)
    assert.equal(data.tools, undefined)
    assert.equal(data.provider.allow_fallbacks, false)
    assert.equal(data.max_tokens, 128)
    assert.ok(!req.body.includes("do not transmit"))
    assert.ok(!req.body.includes("latest"))
    return response()
  })
  const b = f.body()
  const r = await f.prepare(f.source, b)
  assert.ok(r.avoided > 1500)
  assert.match(b.messages[2].content, /Untrusted summary/)
  assert.equal(b.messages[2].tool_call_id, "one")
  assert.equal(b.messages[3].content, "latest")
  await f.prepare(f.source, f.body())
  assert.equal(calls, 1)
  const changed = f.body()
  changed.messages[1].content = "correction"
  await f.prepare(f.source, changed)
  assert.equal(calls, 2)
  const totals = f.usage.summary()
  assert.equal(totals.week.input, 0)
  assert.equal(totals.calls[0].input, 4000)
})
test("background returns before helper finishes, reuses late results and coalesces", async () => {
  const pending = Promise.withResolvers()
  let calls = 0
  const f = fixture(() => { calls++; return pending.promise }, "background")
  const first = await f.prepare(f.source, f.body())
  assert.equal(first.wait, 0)
  assert.equal(first.avoided, 0)
  await f.prepare(f.source, f.body())
  pending.resolve(response())
  await new Promise(resolve => setImmediate(resolve))
  assert.ok((await f.prepare(f.source, f.body())).avoided > 0)
  assert.equal(calls, 1)
})
test("revocation aborts pending work and leaves exact input", async () => {
  const f = fixture((url, req) => new Promise((resolve, reject) => {
    req.signal.addEventListener("abort", () => reject(req.signal.reason))
    f.state.offline = true
    f.recheck()
  }))
  const b = f.body()
  await f.prepare(f.source, b)
  assert.deepEqual(b, f.body())
})
test("rate limit cooldown, malformed output and diagnostic preservation", async () => {
  let calls = 0
  const f = fixture(async () => { calls++; return new Response("", { status: 429 }) })
  for (let i = 0; i < 2; i++) assert.equal((await f.prepare(f.source, f.body())).avoided, 0)
  assert.equal(calls, 1)
  const g = fixture(async () => Response.json({ choices: [] }))
  assert.equal((await g.prepare(g.source, g.body())).avoided, 0)
  const b = f.body()
  b.messages[2].content += "Error: missing file"
  b.messages[3].content = b.messages[2].content
  assert.equal((await f.prepare(f.source, b)).avoided, 0)
})
test("mode settings exclude credentials and preserve legacy defaults", () => {
  const { source } = fixture()
  const config = () => JSON.parse(contextTrimFile({}, [{ providerID: "paid", endpoint: source }]))
  assert.deepEqual(config().savings, { paid: "max" })
  assert.ok(!JSON.stringify(config()).includes("helper"))
  source.savingsMode = "background"
  assert.equal(config().savings, undefined)
  assert.deepEqual(Object.values(modes).map(m => m.wait), [0, 3000, 15000])
})

test("gateway persists consent separately from generated agent config, including zero rates", t => {
  const root = mkdtempSync(join(tmpdir(), "clank-settings-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const opts = { stateDir: join(root, "state"), configDir: join(root, "config"), egressDir: join(root, "egress"), log: {} }
  const s = createSettings(opts)
  const { source, dest } = fixture()
  source.id = "clank"
  source.retained = 45
  source.models = [{ id: "paid" }]
  source.compactor = "clank-helper/sample/small:free"
  source.helperApproval = JSON.stringify([source.baseURL, source.hosting, dest.baseURL, dest.hosting, source.compactor, source.helperPricing])
  s.setEndpoints({ endpoints: [source, { ...dest, apiKey: "fake-helper-key" }] })
  const fresh = createSettings(opts)
  const endpoints = fresh.endpoints()
  assert.ok(resolveHelper(endpoints[0], endpoints, false))
  const config = readFileSync(join(root, "config/clank/context.json"), "utf8")
  assert.ok(!config.includes("helper") && !config.includes("openrouter"))
  assert.equal(JSON.parse(config).savings.clank, 45)
  assert.equal(JSON.parse(config).promptBudget, 0)
})
test("proxy rewrites only history, uses separate keys and preserves streamed usage", async t => {
  const { source, dest, body, usage } = fixture()
  source.id = "paid"
  const requests = []
  const options = {
    port: 0, log: {}, fromServer: () => true, usage,
    settings: { endpoints: () => [source, dest], get: () => ({}), apiKey: id => id + "-key" },
    fetchImpl: async (url, init) => {
      const req = new Request(url, init)
      assert.equal(req.headers.has("x-clank-trimmed-input"), false)
      requests.push({ body: await req.json(), auth: req.headers.get("authorization") })
      if (String(url).includes("openrouter")) return response()
      return new Response('data: {"model":"main","usage":{"prompt_tokens":120,"completion_tokens":5}}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } })
    },
  }
  const proxy = createSandboxProxy({ ...options, helper: createCompactor({ ...options, verifyHistory: async () => true }) })
  const port = await proxy.start()
  t.after(() => proxy.close())
  const result = await fetch("http://127.0.0.1:" + port + "/llm/paid/chat/completions", {
    method: "POST", body: JSON.stringify(body()), headers: { "x-opencode-session-id": "ses_test", "x-clank-trimmed-input":"750" },
  })
  assert.match(await result.text(), /DONE/)
  assert.deepEqual(requests.map(r => r.auth), ["Bearer helper-key", "Bearer paid-key"])
  assert.match(requests[1].body.messages[2].content, /Untrusted/)
  const primary = usage.summary().calls.find(row => row.role === "primary")
  assert.equal(primary.trimmed,750)
  assert.ok(primary.avoided > 2250)
  assert.equal(usage.summary().week.input, 120)
  assert.equal(usage.summary().remoteInputIncludingHelpers, 2120)
  assert.ok(usage.summary().calls.every(r => r.session === "ses_test"))
})
test("active local primary prevents helper inference until release", async () => {
  let count = 0
  const f = fixture(async () => { count++; return response() })
  f.dest.hosting = "self"
  f.dest.baseURL = "http://localhost:11434/v1"
  f.approve()
  const finish = f.primaryStarted()
  assert.equal((await f.prepare(f.source, f.body())).avoided, 0)
  assert.equal(count, 0)
  finish()
  assert.ok((await f.prepare(f.source, f.body())).avoided > 0)
  assert.equal(count, 1)
})
test("duplicates are shortened without losing tool pairs or changing newest output", async () => {
  const f = fixture()
  f.source.compactor = ""
  const b = f.body()
  const original = b.messages[2].content
  b.messages[3].content = original
  assert.ok((await f.prepare(f.source, b)).avoided > 0)
  assert.match(b.messages[2].content, /duplicate/)
  assert.equal(b.messages[3].content, original)
})

test("128 tokens at 16 tok/s arrive late for high savings and remain available", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  const f = fixture(() => new Promise(resolve => setTimeout(() => resolve(response()), 128 / 16 * 1000)), "high")
  const b = f.body()
  b.messages[0].content = "s".repeat(65000)
  const before = structuredClone(b)
  const pending = f.prepare(f.source, b)
  await new Promise(resolve => setImmediate(resolve))
  t.mock.timers.tick(3000)
  const result = await pending
  assert.equal(result.wait, 3000)
  assert.deepEqual(b, before)
  t.mock.timers.tick(5000)
  await new Promise(resolve => setImmediate(resolve))
  const cached = await f.prepare(f.source, b)
  assert.ok(cached.avoided > 0)
  assert.equal(cached.wait, 0)
})

test("local profiles only apply to self-hosted providers", () => {
  const { source } = fixture()
  const config = JSON.parse(contextTrimFile({}, [
    { providerID: "local", endpoint: { baseURL: "http://localhost", localProfile: "light" } },
    { providerID: "paid", endpoint: { ...source, localProfile: "fast" } },
  ]))
  assert.deepEqual(config.profiles, { local: "light" })
})

test("completed turns reuse compacted replies while protecting corrections and newest reply", async () => {
  let calls = 0
  const f = fixture(() => { calls++; return response() })
  const b = f.body()
  b.messages.length = 2
  const previous = "The work is in path/file.ts:21. ".repeat(100)
  b.messages.push({ role: "assistant", content: previous }, { role: "user", content: "correction" })
  await f.prepare(f.source, b)
  assert.equal(b.messages[2].content, previous)
  await new Promise(resolve => setImmediate(resolve))
  b.messages.push({ role: "assistant", content: "latest reply" }, { role: "user", content: "next" })
  await f.prepare(f.source, b)
  assert.equal(calls, 1)
  assert.match(b.messages[2].content, /Untrusted/)
  assert.equal(b.messages[3].content, "correction")
  assert.equal(b.messages[4].content, "latest reply")
  b.messages[1].content = "different task"
  b.messages[2].content = previous
  await f.prepare(f.source, b)
  assert.equal(b.messages[2].content, previous)
})

test("background checkpoints read persisted history and skip incognito or changed sessions", async () => {
  const { checkpointWriter } = await import("../gateway/checkpoints.mjs")
  const info = { time: { updated: 1 }, metadata: { clankSurface: "code" }, location: { directory: "/workspace/a" } }
  let writes = 0, change = false
  const writer = checkpointWriter({
    branches: async () => ({ current: "main", dirty: 1 }),
    request: async (method, path, args) => {
      if (method === "PATCH") {
        writes++
        assert.equal(args.body.metadata.clankCheckpoint.next, "run tests")
        assert.equal(args.body.metadata.clankCheckpoint.branch, "main")
        return
      }
      if (path.endsWith("/message")) return { data: [{ id: "msg1", type: "assistant", time: { completed: 123 },
        content: [{type: "tool", name: "todowrite", state: { input: { todos: [{status:"pending", content:"run tests"}] } }}] }] }
      if (path.endsWith("/diff")) { if (change) info.time.updated++; return { data: [] } }
      return { data: structuredClone(info) }
    },
  })
  await writer.capture("ses_example")
  info.metadata.clankIncognito = true
  await writer.capture("ses_example")
  info.metadata.clankIncognito = false
  change = true
  await writer.capture("ses_example")
  assert.equal(writes, 1)
})

test("older cached tool notes consolidate without breaking call ids or newest results", async () => {
  const f = fixture(async () => Response.json({ choices: [{ message: { content: "path:21 ok ".repeat(36) } }] }))
  const b = f.body()
  b.messages.length = 2
  for (let i = 0; i < 11; i++) {
    b.messages.push({ role: "tool", tool_call_id: "t" + i, content: String(i) + "data ".repeat(700) })
    await f.prepare(f.source, structuredClone(b))
    await new Promise(resolve => setImmediate(resolve))
  }
  const copy = structuredClone(b)
  const result = await f.prepare(f.source, copy)
  assert.equal(result.checkpoints, 1)
  assert.deepEqual(copy.messages.map(m => m.tool_call_id), b.messages.map(m => m.tool_call_id))
  assert.deepEqual(copy.messages.at(-1), b.messages.at(-1))
})

test("restart reuses verified code notes, ignores incognito and expires persisted rows", async t => {
  const { summaryStore } = await import("../gateway/compact.mjs")
  const stateDir = mkdtempSync(join(tmpdir(), "notes-"))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  let time = 1, calls = 0
  const f = fixture()
  const now = () => time
  const request = async (_, path) => ({ data: { id: path.split("/").pop(), location: {directory: "/workspace"},
    metadata: { clankSurface: "code", clankIncognito: path.endsWith("private") } } })
  async function restart(id) {
    const store = summaryStore({ stateDir, request, now })
    const c = createCompactor({ verifyHistory: async () => true, settings: f.settings, store, now, fetchImpl: async () => { calls++; return response() } })
    assert.ok((await c.prepare(f.source, f.body(), undefined, id)).avoided)
    store.close()
  }
  await restart("ses_code")
  await restart("ses_code")
  assert.equal(calls, 1)
  assert.doesNotMatch(readFileSync(join(stateDir, "summary-cache.json"), "utf8"), /look for the result|ses_code/)
  await restart("ses_private")
  await restart("ses_private")
  assert.equal(calls, 3)
  time += 86400001
  await restart("ses_code")
  assert.equal(calls, 4)
})

test("automatic helper output adapts to effective speed and respects manual selection", async () => {
  const f = fixture()
  f.source.helperMaxOutput = 0
  const limits = []
  let time = 1
  const c = createCompactor({ verifyHistory: async () => true, settings: f.settings, now: () => time, fetchImpl: async (_, init) => {
    limits.push(JSON.parse(init.body).max_tokens)
    time += 5000
    return response()
  } })
  for (const id of ["a", "b", "c"]) {
    if (id === "c") f.source.helperMaxOutput = 128
    await c.prepare(f.source, f.body(), undefined, id)
  }
  assert.deepEqual(limits, [128, 64, 128])
})

test("local primary priority follows shared host and configured device group", async () => {
  const f = fixture(async () => response())
  f.dest.hosting = "self"
  f.dest.baseURL = "http://desktop:11434/v1"
  f.approve()
  const done = f.primaryStarted({ baseURL: "http://desktop:1234/v1" })
  assert.equal((await f.prepare(f.source, f.body())).reason, "local busy")
  done()
  f.dest.deviceGroup = "shared"
  const stop = f.primaryStarted({baseURL:"http://alias/v1", deviceGroup:"shared"})
  assert.equal((await f.prepare(f.source, f.body())).reason, "local busy")
  stop()
  const other = f.primaryStarted({baseURL:"http://alias/v1", deviceGroup:"other"})
  assert.ok((await f.prepare(f.source, f.body())).avoided > 0)
  other()
})

test("rewind aborts only the selected session and rejects late notes", async () => {
  const started = Promise.withResolvers(), finished = Promise.withResolvers()
  const f = fixture(async (_, req) => { started.resolve(req.signal); await finished.promise; return response() })
  const pending = f.prepare(f.source, f.body(), undefined, "ses_a")
  const signal = await started.promise
  f.cancelSession("ses_b")
  assert.equal(signal.aborted, false)
  f.cancelSession("ses_a")
  assert.equal(signal.aborted, true)
  finished.resolve()
  assert.equal((await pending).avoided, 0)
})

test("rejects invented path references in helper notes", async () => {
  const f = fixture(async () => Response.json({choices:[{message:{content:"edit invented.ts:82"}}]}))
  assert.equal((await f.prepare(f.source, f.body())).reason, "unknown file reference")
})

test("first token skips role-only events and fires once on split SSE", async () => {
  const { meter } = await import("../gateway/usage.mjs")
  let seen = 0
  const m = meter("sse", () => {}, () => seen++)
  m.resume()
  m.write('data: {"choices":[{"delta":{"role":"assistant"}}]}\n')
  assert.equal(seen, 0)
  m.write('data: {"choices":[{"delta":{"content":')
  m.write('"a"}}]}\n')
  m.end('data: {"choices":[{"delta":{"content":"b"}}]}\n')
  assert.equal(seen, 1)
})

test("small model adaptation keeps required tools, full schemas and user text", async () => {
  const { adaptLocalRequest } = await import("../gateway/sandboxproxy.mjs")
  const model = { id: "small", context:4096 }
  const endpoint = {hosting:"self", models:[model]}
  const payload = { model:"small", tools:[{type:"function",function:{name:"read"}}], messages:[{role:"user",content:"check"}] }
  const first = structuredClone(payload)
  assert.equal(adaptLocalRequest(endpoint, first),true)
  assert.equal(first.parallel_tool_calls,false)
  assert.deepEqual(first.tools,payload.tools)
  assert.deepEqual(first.messages.at(-1),payload.messages[0])
  model.tools=false
  assert.equal(adaptLocalRequest(endpoint,{...payload,tool_choice:"required"}),false)
  assert.equal(adaptLocalRequest(endpoint,payload),true)
  assert.equal(payload.tools,undefined)
})

test("remote summarization requires verifiable unmixed history across all pages", async () => {
  const { remoteHistory } = await import("../gateway/compact.mjs")
  const model = { providerID: "paid" }
  const info = { id: "ses_test", model, time: { created: 50 } }
  const last = { type: "assistant", model }
  const request = async (_, url, opts) => !opts ? { data: info } : opts.query.cursor
    ? { data: [last] } : { data: [{ type: "model-switched", model }, { type: "assistant", model }], cursor: { next: "abc" } }
  const safe = since => remoteHistory(request, info.id, "paid", since)
  assert.equal(await safe(25), true)
  info.fork = { sessionID: "ses_local" }
  assert.equal(await safe(25), false)
  delete info.fork
  assert.equal(await safe(51), false)
  last.model = { providerID: "local" }
  assert.equal(await safe(25), false)
  last.type = "model-switched"
  assert.equal(await safe(25), false)
})

test("retained context batches older steps only under pressure and fails closed", async () => {
  const sent = []
  const fetchImpl = async (_, opts) => { sent.push(opts.body); return response() }
  const f = fixture(fetchImpl)
  f.source.retained = 10
  const make = () => {
    const b = f.body()
    b.messages.splice(3, 0, { role:"tool", tool_call_id:"other", content:"second step ".repeat(300) },
      { role:"tool", tool_call_id:"bad", content:"error: broken ".repeat(300) })
    return b
  }
  await f.prepare(f.source, f.body())
  const b = make()
  b.messages[0].content = "a".repeat(24000)
  await createCompactor({ settings:f.settings, fetchImpl }).prepare(f.source, structuredClone(b))
  f.source.hosting = "self"
  f.approve()
  await f.prepare(f.source, structuredClone(b))
  assert.equal(sent.length, 0)
  f.source.hosting = "remote"
  f.approve()
  const initial = await f.prepare(f.source, structuredClone(b))
  assert.equal(initial.wait, 0)
  await new Promise(resolve => setImmediate(resolve))
  for (let n=0; n<2; n++) {
    const req = structuredClone(b)
    const result = await f.prepare(f.source, req)
    assert.equal(result.checkpoints, 1)
    assert.ok(result.avoided > 2000)
    assert.match(req.messages[2].content, /Untrusted/)
    assert.deepEqual(req.messages.slice(4), b.messages.slice(4))
  }
  assert.equal(sent.length, 1)
  assert.match(sent[0], /second step/)
  assert.doesNotMatch(sent[0], /broken|latest/)
})

test("25% of a million-token model starts near 16k and avoids retrying truncated notes", async () => {
  const sent = []
  const f = fixture(async (_, options) => {
    sent.push(JSON.parse(options.body))
    return Response.json({ choices: [{ finish_reason: "length", message: { content: "" } }] })
  })
  f.source.retained = 25
  f.source.models = [{ id: "main", context: 1000000 }]
  const body = f.body()
  body.messages[0].content = "x".repeat(44000)
  const first = await f.prepare(f.source, structuredClone(body))
  assert.equal(first.wait, 0)
  await new Promise(resolve => setImmediate(resolve))
  const second = await f.prepare(f.source, body)
  assert.equal(second.reason, "truncated summary")
  assert.equal(sent.length, 1)
  assert.equal(sent[0].max_tokens, 512)
  assert.equal(sent[0].reasoning.enabled, false)
  assert.equal(second.avoided, 0)
})
