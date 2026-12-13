// Input token efficiency mode, the gateway's side (gateway/efficiency.mjs): the reasoning probe and
// where a request's input went.
import test from "node:test"
import assert from "node:assert/strict"
import { Readable } from "node:stream"
import { PLACEHOLDER, inputBreakdown, probeReasoning, requestCopy, requiresReasoning } from "../gateway/efficiency.mjs"
import { createUsage } from "../gateway/usage.mjs"

const toolCall = { id: "call_1", type: "function", function: { name: "ping", arguments: '{"text":"hello"}' } }
const ok = (message) => ({ status: 200, json: { choices: [{ message }] } })
const bad = (message) => ({ status: 400, json: { error: { message } } })

/** An endpoint that takes the replay `accepts` returns true for; records what was sent. */
const endpoint = (first, accepts) => {
  const sent = []
  const post = async (body) => {
    sent.push(body)
    if (sent.length === 1) return first
    const assistant = body.messages.find((m) => m.role === "assistant")
    return accepts(assistant) ? ok({ content: "done" }) : bad("The reasoning_content in the thinking mode must be passed back to the API.")
  }
  return { sent, post }
}

test("probe: an endpoint that takes an empty field gets 'empty'; DeepSeek-style models get \"\", others none", async () => {
  const first = ok({ content: null, reasoning_content: "I should call ping.", tool_calls: [toolCall] })
  const deepseek = endpoint(first, (a) => "reasoning_content" in a)
  const result = await probeReasoning({ model: "deepseek/deepseek-v4.1-flash", post: deepseek.post })
  assert.equal(result.mode, "empty")
  assert.equal(deepseek.sent.length, 2)
  const replayed = deepseek.sent[1].messages
  assert.deepEqual(replayed.map((m) => m.role), ["system", "user", "assistant", "tool"])
  assert.equal(replayed[2].reasoning_content, "")
  assert.deepEqual(replayed[2].tool_calls, [toolCall])
  assert.equal(replayed[3].tool_call_id, "call_1")

  const other = endpoint(first, () => true)
  await probeReasoning({ model: "qwen3", post: other.post })
  assert.equal("reasoning_content" in other.sent[1].messages[2], false)
  assert.equal(requiresReasoning("x", "https://api.deepseek.com/v1"), true)
})

test("probe: refused empty → placeholder; refused both → full; nothing to replay → empty", async () => {
  const first = ok({ content: null, reasoning_content: "think", tool_calls: [toolCall] })
  const placeholderOnly = endpoint(first, (a) => a.reasoning_content === PLACEHOLDER)
  const p = await probeReasoning({ model: "deepseek-v4", post: placeholderOnly.post })
  assert.equal(p.mode, "placeholder")
  assert.match(p.reason, /refused empty \(400/)
  assert.equal(placeholderOnly.sent.length, 3)

  const fullOnly = endpoint(first, (a) => a.reasoning_content === "think")
  const f = await probeReasoning({ model: "deepseek-v4", post: fullOnly.post })
  assert.equal(f.mode, "full")
  assert.match(f.reason, /refused empty .* and placeholder/)

  // The field name the model used is the one sent back.
  const reasoningField = endpoint(ok({ content: "", reasoning: "think", tool_calls: [toolCall] }), (a) => a.reasoning === PLACEHOLDER)
  assert.equal((await probeReasoning({ model: "glm", post: reasoningField.post })).mode, "placeholder")

  const silent = endpoint(ok({ content: null, tool_calls: [toolCall] }), () => false)
  assert.equal((await probeReasoning({ model: "m", post: silent.post })).mode, "empty")
  assert.equal(silent.sent.length, 1)
  const noCall = endpoint(ok({ content: "hello" }), () => false)
  assert.equal((await probeReasoning({ model: "m", post: noCall.post })).mode, "full")
  await assert.rejects(probeReasoning({ model: "m", post: async () => ({ status: 401, json: { error: { message: "bad key" } } }) }), /401: bad key/)
})

test("breakdown: a chat request's input split into fixed text, conversation, reasoning and tool results", () => {
  const body = {
    tools: [{ type: "function", function: { name: "x".repeat(100) } }],
    messages: [
      { role: "system", content: "s".repeat(1000) },
      { role: "user", content: [{ type: "text", text: "u".repeat(200) }] },
      { role: "assistant", content: "a".repeat(300), reasoning_content: "r".repeat(2000), tool_calls: [{ id: "1" }] },
      { role: "tool", tool_call_id: "1", content: "t".repeat(5000) },
    ],
  }
  const est = inputBreakdown(body)
  assert.ok(est.toolResults > est.reasoning && est.reasoning > est.fixed && est.fixed > est.conversation, JSON.stringify(est))
  const scaled = inputBreakdown(body, 10_000)
  assert.equal(scaled.fixed + scaled.conversation + scaled.reasoning + scaled.toolResults, 10_000)
  assert.equal(inputBreakdown({ prompt: "x" }), undefined)
  assert.equal(inputBreakdown(undefined), undefined)
})

test("request copy: passes every byte on, parses the copy, and gives up past its limit", async () => {
  const run = async (copy, chunks) => {
    const out = []
    await new Promise((resolve) => Readable.from(chunks.map((c) => Buffer.from(c))).pipe(copy.stream).on("data", (c) => out.push(c)).on("end", resolve))
    return Buffer.concat(out).toString()
  }
  const small = requestCopy()
  assert.equal(await run(small, ['{"messages":', "[]}"]), '{"messages":[]}')
  assert.deepEqual(small.body(), { messages: [] })
  const big = requestCopy(10)
  assert.equal(await run(big, ['{"messages":', "[]}"]), '{"messages":[]}')
  assert.equal(big.body(), undefined)
  const notJson = requestCopy()
  await run(notJson, ["nope"])
  assert.equal(notJson.body(), undefined)
})

test("usage: the breakdown is kept for the last request and summed over the week", () => {
  let now = Date.parse("2026-12-09T12:00:00Z")
  const u = createUsage({ now: () => now })
  u.record({ providerID: "clank", model: "m", usage: { input: 100, output: 1, cached: 0 }, breakdown: { fixed: 40, conversation: 10, reasoning: 30, toolResults: 20 } })
  now += 86_400_000
  u.record({ providerID: "clank", model: "m", usage: { input: 50, output: 1, cached: 0 }, breakdown: { fixed: 40, conversation: 5, reasoning: 0, toolResults: 5 } })
  u.record({ providerID: "clank", model: "m", usage: { input: 9, output: 1, cached: 0 } })
  u.record({ providerID: "box", model: "q", local: true, usage: { input: 5000, output: 1, cached: 0 }, breakdown: { fixed: 5000, conversation: 0, reasoning: 0, toolResults: 0 } })
  const s = u.summary({ resetDay: 1 })
  assert.deepEqual(s.week.breakdown, { fixed: 80, conversation: 15, reasoning: 30, toolResults: 25 })
  assert.deepEqual(s.last.breakdown, { fixed: 5000, conversation: 0, reasoning: 0, toolResults: 0 })
  assert.equal(s.lastRemote.input, 9)
  assert.equal(s.week.input, 159)
})

test("instruction hints preserve prompt order and exclude users, tools, URLs and body text", async () => {
  const { instructionIndex } = await import("../gateway/efficiency.mjs")
  const index = instructionIndex()
  index.observe("ses_a", { messages: [
    {role:"user", content:"Instructions from: /spoof"},
    {role:"tool", content:"Instructions from: /tool"},
    {role:"system", content:"Instructions from: /workspace/a b/AGENTS.md\nprivate text\nInstructions from: https://example.org/file"},
    {role:"developer", content:[{type:"text", text:"Instructions from: /workspace/CLAUDE.md\nbody"}]},
  ] })
  assert.deepEqual(index.list("ses_a"), ["/workspace/a b/AGENTS.md", "/workspace/CLAUDE.md"])
  assert.deepEqual(index.list("ses_b"), [])
  index.observe("ses_a", {messages:[]})
  assert.deepEqual(index.list("ses_a"), [])
})
