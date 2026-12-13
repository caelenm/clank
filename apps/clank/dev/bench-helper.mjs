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
const inputRate = Number(process.env.CLANK_BENCH_USD_PER_MILLION ?? 1)
assert.ok(Number.isFinite(inputRate) && inputRate >= 0)
// Optional real local answer using the same primary prompt in every mode.
// Never execute generated output. Check one narrow, unambiguous edit.
async function answer(messages) {
  const start = performance.now()
  const r = await fetch(baseURL+"/chat/completions", {
    method:"POST",redirect:"error",headers:{"Content-Type":"application/json"},
    body:JSON.stringify({ model:id, temperature:0, max_tokens:128,
      ...(id.startsWith("qwen") && new URL(baseURL).port==="11434" ? {reasoning_effort:"none"} : {}),
      messages:[{role:"user",content:"From the following synthetic records, double the cache limit. Return a single line in the format path:line CONSTANT = number. Include no explanation.\n"+messages.filter(m=>m.role==="tool").map(m=>m.content).join("\n")}],
      stream:true,stream_options:{include_usage:true} }),
    signal:AbortSignal.timeout(120000),
  })
  if (!r.ok) throw Error("Local benchmark returned HTTP "+r.status)
  let line="", output="", firstTokenMs, usage
  for await (const chunk of r.body.pipeThrough(new TextDecoderStream())) {
    line+=chunk
    const lines=line.split("\n")
    line=lines.pop()
    for (const item of lines) {
      if (!item.startsWith("data:") || item.includes("[DONE]")) continue
      const json=JSON.parse(item.slice(5))
      const delta=json.choices?.[0]?.delta
      if (delta?.content || delta?.reasoning_content) firstTokenMs ??= Math.round(performance.now()-start)
      output+=delta?.content ?? ""
      if (json.usage) usage=json.usage
    }
  }
  return {firstTokenMs,elapsedMs:Math.round(performance.now()-start),passed:/^src\/cache\.ts:42 CACHE_LIMIT\s*=\s*512;?$/.test(output.trim().replaceAll("`","")),
    input:usage?.prompt_tokens,output:usage?.completion_tokens,simulatedInputUSD:usage?.prompt_tokens*inputRate/1e6}
}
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
  const avoided = 2 * original - estimate(first) - estimate(next)
  const result = {simulatedUSDPerMillion:inputRate, estimatedTwoRequestSavingsUSD:avoided*inputRate/1e6, mode,model:id,primary:"simulated",original,first:estimate(first),reused:estimate(next),blockingMs,
    waitMs:meta.wait,summaryUsed:estimate(next)<original,retained:facts.filter(x=>next.messages[2].content.includes(x)),
    outcomes,helper:rows.map(r=>({usage:r.usage,elapsedMs:r.elapsed,queueMs:r.queue})),reason:meta.reason}
  if (local && process.argv.includes("--answer")) {
    result.primary = "local"
    result.answer = await answer(next.messages)
  }
  calls.push(result)
  console.log(JSON.stringify(result))
}
if (calls.some(row => row.answer?.passed === false || row.retained.length !== facts.length || (!local && row.helper.length && !row.summaryUsed))) process.exitCode=1
