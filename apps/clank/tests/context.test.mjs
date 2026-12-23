// Context settings per endpoint (gateway/context.mjs): node --test apps/clank/tests/context.test.mjs
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { contextFile, migrateContext, normalizeCompaction, normalizeContext, summarizerProblem } from "../gateway/context.mjs"
import { createSettings } from "../gateway/settings.mjs"

const remote = { baseURL: "https://api.example.com/v1" }
const self = { baseURL: "http://ollama:11434/v1" }

function open(saved) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-context-"))
  if (saved) {
    fs.mkdirSync(`${dir}/state`, { recursive: true })
    fs.writeFileSync(`${dir}/state/settings.json`, JSON.stringify(saved))
  }
  const s = createSettings({ stateDir: `${dir}/state`, configDir: `${dir}/config`, egressDir: `${dir}/egress`, log: {} })
  return { s, dir, file: () => JSON.parse(fs.readFileSync(`${dir}/config/clank/context.json`, "utf8")) }
}
const paid = { id: "clank", name: "Paid", baseURL: "https://api.example.com/v1", models: [{ id: "deepseek", context: 1_000_000 }, { id: "flash" }] }
const other = { id: "other", name: "Other", baseURL: "https://other.example/v1", models: [{ id: "cheap" }] }
const box = { id: "box", name: "Box", baseURL: "http://ollama:11434/v1", models: [{ id: "qwen" }] }

test("defaults: remote endpoints summarize with the chat's own model, self-hosted ones trim, both at 64k", () => {
  assert.deepEqual(normalizeContext(undefined, undefined, remote), { mode: "summarize", limit: 64000, summarizer: "", summarizerURL: "" })
  assert.equal(normalizeContext(undefined, undefined, self).mode, "trim")
  assert.equal(normalizeContext(undefined, undefined, { ...remote, hosting: "self" }).mode, "trim")
})

test("values are checked, and what isn't sent is kept", () => {
  const current = { mode: "summarize", limit: 32000, summarizer: "clank-box/qwen", summarizerURL: "" }
  assert.deepEqual(normalizeContext({}, current, remote), current)
  assert.equal(normalizeContext({ limit: "100000" }, current, remote).limit, 100000)
  for (const limit of [15999, 1000001, 64000.5, "lots", null, ""]) assert.throws(() => normalizeContext({ limit }, current, remote), /16,000 to 1,000,000/)
  for (const mode of ["both", "", null]) assert.throws(() => normalizeContext({ mode }, current, remote), /summarize or trim/)
  assert.equal(normalizeContext({ summarizer: "" }, { ...current, summarizerURL: "https://x" }, remote).summarizerURL, "")
  assert.deepEqual(normalizeCompaction({ pauseAfter: 0 }), { pauseAfter: 0 })
  assert.deepEqual(normalizeCompaction({}, { pauseAfter: 40, percent: 80 }), { pauseAfter: 40 })
  for (const pauseAfter of [5, 1001, 20.5, "x", null]) assert.throws(() => normalizeCompaction({ pauseAfter }), /0 \(never\) or 10 to 1000/)
})

test("the server's file: a policy per endpoint with an address, and who is self-hosted", () => {
  const endpoints = [
    { providerID: "clank", endpoint: { ...paid } },
    { providerID: "clank-box", endpoint: { ...box, context: { mode: "summarize", limit: 20000, summarizer: "", summarizerURL: "" } } },
    { providerID: "clank-empty", endpoint: { baseURL: "" } },
  ]
  assert.deepEqual(JSON.parse(contextFile({ pauseAfter: 50 }, endpoints)), {
    local: ["clank-box"],
    pauseAfter: 50,
    policy: { clank: { mode: "summarize", limit: 64000 }, "clank-box": { mode: "summarize", limit: 20000 } },
    replay: {},
  })
  assert.deepEqual(JSON.parse(contextFile(undefined, [])), { local: [], pauseAfter: 100, policy: {}, replay: {} })
})

test("a summarizer on someone else's service needs a yes for its address; the user's own machine and the same service don't", () => {
  const { s, file } = open()
  const save = (context, others = [other, box]) => s.setEndpoints({ endpoints: [{ ...paid, context }, ...others] })
  const now = () => ({ model: file().policy.clank.model, problem: s.endpoints()[0].context.problem })
  save({ summarizer: "clank-box/qwen" })
  assert.deepEqual(now(), { model: "clank-box/qwen", problem: undefined })
  save({ summarizer: "clank/flash" })
  assert.deepEqual(now(), { model: "clank/flash", problem: undefined })
  save({ summarizer: "clank-other/cheap" })
  assert.deepEqual(now(), { model: undefined, problem: "approval" })
  save({ summarizer: "clank-other/cheap", summarizerURL: "https://other.example/v1/" })
  assert.deepEqual(now(), { model: "clank-other/cheap", problem: undefined })
  // Offline steps aside and comes back; a new address asks again; trimming calls no model.
  s.setOffline(true)
  assert.deepEqual(now(), { model: undefined, problem: "offline" })
  s.setOffline(false)
  assert.equal(now().model, "clank-other/cheap")
  save(undefined, [{ ...other, baseURL: "https://moved.example/v1" }, box])
  assert.deepEqual(now(), { model: undefined, problem: "approval" })
  save({ mode: "trim" }, [other, box])
  assert.deepEqual(file().policy.clank, { mode: "trim", limit: 64000 })
  // A box that turns out to be someone else's needs the yes too.
  save({ mode: "summarize", summarizer: "clank-box/qwen" }, [other, { ...box, hosting: "remote" }])
  assert.equal(now().problem, "approval")
})

test("a summarizer whose model is removed goes back to the chat's own; one whose endpoint moves is followed", () => {
  const { s, file } = open()
  s.setEndpoints({ endpoints: [paid, { ...box, context: { mode: "summarize", summarizer: "clank-box/qwen" } }] })
  assert.equal(file().policy["clank-box"].model, "clank-box/qwen")
  // The first endpoint is removed: Box becomes the first, "clank".
  s.setEndpoints({ endpoints: [box] })
  assert.equal(s.endpoints()[0].context.summarizer, "clank/qwen")
  s.setEndpoints({ endpoints: [{ ...box, id: "clank", models: [{ id: "llama" }] }] })
  assert.equal(s.endpoints()[0].context.summarizer, "")
  assert.equal(summarizerProblem({ providerID: "a", endpoint: { context: { summarizer: "b/c" } } }, []), "gone")
})

test("settings from 0.4.36: the slider, savings modes, profiles and helper go; what still has a meaning is kept", () => {
  const { s, dir, file } = open({
    endpoint: {
      ...paid, hosting: "remote", efficiency: true, retained: 50, remoteSince: 1, savingsMode: "max", helperMaxOutput: 128,
      compactor: "clank-other/cheap", helperApproval: "[...]", helperPricing: "free", deviceGroup: "",
    },
    endpoints: [
      { ...other, hosting: "remote", retained: 25, models: [{ id: "cheap", context: 128000 }], efficiency: true, compactor: "clank-box/qwen", helperApproval: "[...]" },
      { ...box, hosting: "self", retained: 50, localProfile: "light", deviceGroup: "gpu" },
    ],
    compaction: { auto: false, percent: 80, strategy: "summarize", budget: 24000, promptBudget: 0 },
  })
  const [first, second, third] = s.endpoints()
  // The yes was for excerpts at that service, not for whole conversations.
  assert.deepEqual(first.context, { mode: "summarize", limit: 64000, summarizer: "", summarizerURL: "", problem: undefined })
  assert.equal(second.context.summarizer, "clank-box/qwen")
  // The slider: 50% was the default, so it takes the new one. Another value was a choice.
  assert.equal(second.context.limit, 16000)
  const limit = (retained, models) => migrateContext({ ...remote, retained, models }, []).context.limit
  assert.deepEqual([10, 25, 40, 75, 95].map((n) => limit(n, [])), [16000, 16000, 25600, 48000, 60800])
  assert.deepEqual([limit(100, [{ context: 128000 }, { context: 200000 }]), limit(100, [{ id: "x" }]), limit(100, [{ context: 2000000 }])], [200000, 64000, 1000000])
  assert.deepEqual([third.context.mode, third.context.limit], ["trim", 16384])
  assert.deepEqual(s.get().compaction, { pauseAfter: 100 })
  s.setCompaction({ pauseAfter: 30 })
  assert.equal(file().pauseAfter, 30)
  const stored = fs.readFileSync(`${dir}/state/settings.json`, "utf8")
  assert.doesNotMatch(stored, /helperApproval|savingsMode|retained|deviceGroup|localProfile|"compactor"|efficiency/)
  assert.deepEqual(migrateContext({ ...self, context: { mode: "trim", limit: 20000 }, retained: 10 }, []).context, { mode: "trim", limit: 20000 })
})
