import assert from "node:assert/strict"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { compare, readJob, report } from "../dev/eval/compare.mjs"
import { createMeter, price } from "../dev/eval/meter.mjs"

const expected = { tasks: Array.from({ length: 12 }, (_, i) => `t${i}`), samples: 3 }
/** Both builds' runs, from `run(arm, task, sample)`. */
const trials = (run) =>
  expected.tasks.flatMap((task, i) => ["base", "candidate"].flatMap((arm) => [0, 1, 2].map((n) => ({ task, arm, valid: true, ...run(arm, i, n) }))))

test("identical results are refused", () => {
  const r = compare(trials((_, i, n) => ({ pass: i % 2 === 0, usd: 0.1 + n / 100 })), expected)
  assert.equal(r.verdict, "refuse")
  assert.equal(r.net, 0)
})

test("clear gains in passes or cost are accepted; a cheaper build that fails more is not", () => {
  const usd = (n) => 0.1 + n / 100
  assert.equal(compare(trials((arm, i, n) => ({ pass: arm === "candidate" ? i < 10 : i < 6, usd: usd(n) })), expected).verdict, "accept")
  assert.equal(compare(trials((arm, i, n) => ({ pass: i < 6, usd: usd(n) * (arm === "candidate" ? 0.6 : 1) })), expected).verdict, "accept")
  assert.equal(compare(trials((arm, i, n) => ({ pass: arm === "candidate" ? i < 5 : i < 6, usd: usd(n) * (arm === "candidate" ? 0.6 : 1) })), expected).verdict, "refuse")
})

test("a build against itself, with the noise agents have, is rarely accepted", () => {
  let seed = 7
  const next = () => (seed = (seed * 48271) % 2147483647) / 2147483647
  const gauss = () => Math.sqrt(-2 * Math.log(next())) * Math.cos(2 * Math.PI * next())
  const rule = { passes: 3, cheaper: 0.05, fewer: 1, p: 0.05, shuffles: 200 }
  let accepted = 0
  for (let i = 0; i < 200; i++)
    if (compare(trials((_, t) => ({ pass: next() < (t + 1) / 13, usd: 0.1 * (t + 1) * Math.exp(gauss() * 0.5) })), expected, rule).verdict === "accept") accepted++
  assert.ok(accepted <= 24, `${accepted} of 200 accepted`)
})

test("missing, invalid or unmetered runs give no verdict", () => {
  const all = trials(() => ({ pass: true, usd: 0.1 }))
  assert.equal(compare(all.slice(1), expected).verdict, "incomplete")
  assert.equal(compare(all.map((t, i) => (i ? t : { ...t, valid: false })), expected).verdict, "incomplete")
  const r = compare(all.map((t, i) => (i ? t : { ...t, usd: 0 })), expected)
  assert.equal(r.verdict, "incomplete")
  assert.match(report(r), /t0 \(base\): 2 of 3 usable runs/)
})

test("a job is read from Harbor's results and the meter's log", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-eval-"))
  const add = (name, attempt, arm, result) => {
    fs.mkdirSync(path.join(dir, "harbor", name, "agent"), { recursive: true })
    fs.writeFileSync(path.join(dir, "harbor", name, "agent", "clank-eval.json"), JSON.stringify({ attempt, arm }))
    fs.writeFileSync(path.join(dir, "harbor", name, "result.json"), JSON.stringify(result))
  }
  const reward = (n) => ({ verifier_result: { rewards: { reward: n } }, reward_valid: true })
  add("a", "one", "base", { task_name: "terminal-bench/fix-git", ...reward(1) })
  add("b", "two", "candidate", { task_name: "fix-git", ...reward(0) })
  add("c", "three", "candidate", { task_name: "fix-git", ...reward(1) })
  fs.writeFileSync(
    path.join(dir, "meter.jsonl"),
    [{ attempt: "one", usd: 0.5 }, { attempt: "one", usd: 0.25 }, { attempt: "two", usd: 1 }, { attempt: "three", usd: 1 }, { attempt: "three", refused: true }].map((r) => JSON.stringify(r)).join("\n"),
  )
  const read = readJob(dir)
  assert.deepEqual(read.map(({ task, arm, pass, usd, valid }) => [task, arm, pass, usd, valid]), [
    ["fix-git", "base", true, 0.75, true],
    ["fix-git", "candidate", false, 1, true],
    ["fix-git", "candidate", true, 1, false],
  ])
  fs.rmSync(dir, { recursive: true })
})

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`)))

test("the meter adds the key, pins the model, prices usage and stops at the cap", async () => {
  const seen = []
  const model = http.createServer(async (req, res) => {
    let body = ""
    for await (const c of req) body += c
    seen.push({ auth: req.headers.authorization, body: JSON.parse(body) })
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.end('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":100,"prompt_tokens_details":{"cached_tokens":400}}}\n\ndata: [DONE]\n\n')
  })
  const rates = { input: 1000, cached: 100, output: 2000 }
  const each = price(rates, { input: 1000, cached: 400, output: 100 })
  assert.equal(each, 0.84)
  const { server, token, state } = createMeter({ upstream: await listen(model), key: "secret", model: "pinned", rates, maxUsd: 1.9 })
  const base = await listen(server)
  const call = (url, max_tokens = 100) =>
    fetch(url, { method: "POST", body: JSON.stringify({ model: "dearer", stream: true, max_tokens, messages: [] }) })
  assert.equal((await call(`${base}/wrong/x/v1/chat/completions`)).status, 403)
  assert.equal((await call(`${base}/${token}/x/v1/models`)).status, 404)
  const url = `${base}/${token}/x/v1/chat/completions`
  for (let i = 0; i < 2; i++) assert.match(await (await call(url)).text(), /hi/)
  assert.equal(seen[0].auth, "Bearer secret")
  assert.equal(seen[0].body.model, "pinned")
  assert.equal(seen[0].body.stream_options.include_usage, true)
  assert.ok(Math.abs(state.spent - 2 * each) < 1e-9)
  assert.equal((await call(url)).status, 402)
  assert.equal(seen.length, 2)
  server.close()
  model.close()
})

test("calls in flight count toward the cap", async () => {
  let release
  const held = new Promise((r) => (release = r))
  const model = http.createServer(async (_req, res) => {
    await held
    res.writeHead(200, { "content-type": "application/json" })
    res.end('{"usage":{"prompt_tokens":10,"completion_tokens":10}}')
  })
  const { server, token, state } = createMeter({ upstream: await listen(model), model: "m", rates: { input: 0, output: 1000 }, maxUsd: 1.5 })
  const url = `${await listen(server)}/${token}/x/v1/chat/completions`
  const call = () => fetch(url, { method: "POST", body: '{"max_tokens":1000}' })
  const first = call()
  while (!state.reserved) await new Promise((r) => setTimeout(r, 5))
  assert.equal((await call()).status, 402)
  release()
  assert.equal((await first).status, 200)
  await (await first).text()
  assert.equal(state.reserved, 0)
  server.close()
  model.close()
})
