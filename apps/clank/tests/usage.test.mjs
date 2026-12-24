// Input tokens per request, day and week from the model calls the sandbox port relays (gateway/usage.mjs).
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { Readable } from "node:stream"
import { createUsage, meter, readUsage, weekStart } from "../gateway/usage.mjs"
import { createSandboxProxy } from "../gateway/sandboxproxy.mjs"

const through = (kind, chunks) =>
  new Promise((resolve) => {
    let seen
    let model
    const out = []
    Readable.from(chunks.map((c) => Buffer.from(c)))
      .pipe(meter(kind, (u, m) => ((seen = u), (model = m))))
      .on("data", (c) => out.push(c))
      .on("end", () => resolve({ usage: seen, model, body: Buffer.concat(out).toString() }))
  })

test("usage: OpenAI-style usage, with cached tokens when reported", () => {
  assert.deepEqual(readUsage({ usage: { prompt_tokens: 12000, completion_tokens: 300, prompt_tokens_details: { cached_tokens: 8000 } } }), { input: 12000, output: 300, cached: 8000 })
  assert.deepEqual(readUsage({ usage: { input_tokens: 10, output_tokens: 2 } }), { input: 10, output: 2, cached: 0 })
  assert.equal(readUsage({ usage: null }), undefined)
  assert.equal(readUsage({}), undefined)
})

test("usage: a stream passes through unchanged, and its last usage chunk is counted, split anywhere", async () => {
  const sse = [
    'data: {"model":"big-model","choices":[{"delta":{"content":"hel"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"lo"}}]}\n\ndata: {"model":"big-model","choices":[],"usa',
    'ge":{"prompt_tokens":23456,"completion_tokens":78}}\n\n',
    "data: [DONE]\n\n",
  ]
  const r = await through("sse", sse)
  assert.equal(r.body, sse.join(""))
  assert.deepEqual(r.usage, { input: 23456, output: 78, cached: 0 })
  assert.equal(r.model, "big-model")
  const json = await through("json", ['{"model":"m","choices":[],', '"usage":{"prompt_tokens":5,"completion_tokens":1}}'])
  assert.deepEqual(json.usage, { input: 5, output: 1, cached: 0 })
  assert.equal((await through("sse", ["data: {\"choices\":[]}\n\n"])).usage, undefined)
})

test("usage: per day and per week from the reset day; self-hosted endpoints counted apart", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-usage-"))
  let now = Date.parse("2026-12-07T10:00:00Z") // a Monday
  const u = createUsage({ stateDir: dir, now: () => now, log: {} })
  u.record({ providerID: "api", model: "m", usage: { input: 100_000, output: 500, cached: 0 } })
  now = Date.parse("2026-12-10T10:00:00Z") // Thursday
  u.record({ providerID: "api", model: "m", usage: { input: 50_000, output: 200, cached: 0 } })
  u.record({ providerID: "ollama", model: "q", local: true, usage: { input: 900_000, output: 9, cached: 0 } })
  u.record({ providerID: "api", model: "m", usage: undefined })
  const week = u.summary({ resetDay: 1, weeklyCap: 1_000_000 })
  assert.equal(week.week.input, 150_000)
  assert.equal(week.week.since, "2026-12-07")
  assert.equal(week.today.input, 50_000)
  assert.equal(week.share, 0.15)
  assert.equal(week.last.local, true)
  // From Thursday on, Monday doesn't count.
  assert.equal(u.summary({ resetDay: 4 }).week.input, 50_000)
  assert.equal(u.summary({ resetDay: 4 }).share, undefined)
  u.flush()
  const again = createUsage({ stateDir: dir, now: () => now, log: {} })
  assert.equal(again.summary({ resetDay: 1 }).week.input, 150_000)
})

test("usage: weekStart picks the latest reset day on or before now", () => {
  assert.equal(weekStart(Date.parse("2026-12-11T05:00:00Z"), 1), "2026-12-07")
  assert.equal(weekStart(Date.parse("2026-12-07T05:00:00Z"), 1), "2026-12-07")
  assert.equal(weekStart(Date.parse("2026-12-06T05:00:00Z"), 1), "2026-11-30")
  assert.equal(weekStart(Date.parse("2026-12-11T05:00:00Z"), 0), "2026-12-06")
})

test("usage: the sandbox port counts chat completions it relays, and only those", async () => {
  const records = []
  const usage = { record: (r) => records.push(r) }
  // Like a real endpoint, it reads the whole request before it answers.
  const fetchImpl = async (url, init) => {
    if (init?.body) await new Response(init.body).text()
    return String(url).endsWith("/chat/completions")
      ? new Response('data: {"model":"m","choices":[],"usage":{"prompt_tokens":4321,"completion_tokens":7}}\n\ndata: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } })
      : new Response('{"data":[{"id":"m"}]}', { headers: { "content-type": "application/json" } })
  }
  const settings = {
    endpoints: () => [{ id: "or", providerID: "clank-or", baseURL: "https://api.example.com/v1" }],
    apiKey: () => "k",
    remote: () => undefined,
  }
  const proxy = createSandboxProxy({ port: 0, settings, usage, fromServer: async () => true, fetchImpl, log: {} })
  const port = await proxy.start()
  const call = (p, method = "GET", body) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path: p, method }, (res) => {
        let text = ""
        res.on("data", (c) => (text += c)).on("end", () => resolve(text))
      })
      req.on("error", reject)
      req.end(body)
    })
  const request = {
    model: "m",
    tools: [{ type: "function", function: { name: "read", parameters: {} } }],
    messages: [
      { role: "system", content: "s".repeat(700) },
      { role: "user", content: "u".repeat(350) },
      { role: "assistant", content: "", reasoning_content: "r".repeat(1400), tool_calls: [{ id: "1", type: "function", function: { name: "read", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "1", content: "t".repeat(3500) },
    ],
  }
  const streamed = await call("/llm/clank-or/chat/completions", "POST", JSON.stringify(request))
  assert.match(streamed, /prompt_tokens/)
  await call("/llm/clank-or/models")
  proxy.close()
  assert.equal(records.length, 1)
  const { breakdown, ...rest } = records[0]
  assert.deepEqual(rest, { providerID: "clank-or", model: "m", local: false, usage: { input: 4321, output: 7, cached: 0 } })
  // Where the input went, scaled to the endpoint's own count.
  assert.equal(breakdown.fixed + breakdown.conversation + breakdown.reasoning + breakdown.toolResults, 4321)
  assert.ok(breakdown.toolResults > breakdown.reasoning && breakdown.reasoning > breakdown.fixed && breakdown.fixed > breakdown.conversation, JSON.stringify(breakdown))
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
