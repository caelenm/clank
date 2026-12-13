// No provider requests unless --local is given. Only synthetic tool output is sent.
import { createCompactor } from "../gateway/compact.mjs"
import { performance } from "node:perf_hooks"
import assert from "node:assert/strict"

const local = process.argv.includes("--local")
const baseURL = local ? process.env.CLANK_BENCH_URL : "http://mock.invalid/v1"
const id = local ? process.env.CLANK_BENCH_MODEL : "simulated-16"
if (!id || !baseURL || (local && !/^https?:\/\/[^/?#@]+\/v1$/.test(baseURL))) throw Error("Provide CLANK_BENCH_URL and CLANK_BENCH_MODEL")
const helper = { id: "fixture", providerID: "helper", hosting: "self", baseURL, models: [{ id }] }
const source = { providerID: "fixture", hosting: "remote", baseURL: "https://mock.invalid", efficiency: true,
  helperMaxOutput: 128, compactor: "helper/" + id, helperPricing: "metadata" }
source.helperApproval = JSON.stringify([source.baseURL, source.hosting, baseURL, "self", source.compactor, "metadata"])
const settings = { endpoints: () => [source, helper], get: () => ({}), apiKey: () => undefined }
const estimate = s => Math.ceil(Buffer.byteLength(JSON.stringify(s)) / 3.5)
const facts = ["src/cache.ts:42", "CACHE_LIMIT", "256"]
const fixture = [
  {role:"user",content:"Keep the exact filename, line and constant assignment for the cache change. Reply with only the relevant assignment and source location."},
  {role:"assistant",tool_calls:[{id:"read",type:"function",function:{name:"read",arguments:"{}"}}]},
  {role:"tool",tool_call_id:"read",content:Array.from({length:185},(_,i)=>i===42?"src/cache.ts:42 CACHE_LIMIT = 256":"src/docs.ts:"+i+" comment unchanged").join("\n")},
  {role:"assistant",tool_calls:[{id:"test",type:"function",function:{name:"test",arguments:"{}"}}]},
  {role:"tool",tool_call_id:"test",content:"Error: failing test at spec.ts:13"},
]
const calls = []
const fetchImpl = async (url, init) => {
  if (local) {
    assert.equal(url, baseURL + "/chat/completions")
    return fetch(url, { ...init, redirect:"error" })
  }
  await new Promise(resolve => setTimeout(resolve, 4000))
  return Response.json({choices:[{message:{content:"src/cache.ts:42 CACHE_LIMIT = 256"}}],usage:{prompt_tokens:estimate(init.body),completion_tokens:64}})
}
for (const mode of ["disabled", "v0.4.32", "background", "high", "max"]) {
  source.savingsMode = mode
  const start = performance.now()
  const rows = []
  const c = createCompactor({settings,fetchImpl,usage:{record:r=>rows.push(r)}})
  const body = () => ({model:"fixture", messages:structuredClone(fixture)})
  const original = estimate(body())
  const enabled = !["disabled","v0.4.32"].includes(mode)
  const first = body()
  const meta = enabled ? await c.prepare(source,first,undefined,"ses_fixture") : {wait:0}
  const blockingMs = Math.round(performance.now()-start)
  const outcomes = enabled ? await c.drain() : []
  const next = body()
  if (enabled && (outcomes.includes("ready") || meta.avoided)) await c.prepare(source,next,undefined,"ses_fixture")
  if (enabled) c.cancelSession("ses_fixture")
  assert.equal(next.messages.at(-1).content,fixture.at(-1).content)
  const result = {mode,model:id,primary:"simulated",original,first:estimate(first),reused:estimate(next),blockingMs,
    waitMs:meta.wait,summaryUsed:estimate(next)<original,retained:facts.filter(x=>next.messages[2].content.includes(x)),
    outcomes,helper:rows.map(r=>({usage:r.usage,elapsedMs:r.elapsed,queueMs:r.queue})),reason:meta.reason}
  calls.push(result)
  console.log(JSON.stringify(result))
}
if (calls.some(row => row.retained.length !== facts.length)) process.exitCode=1
