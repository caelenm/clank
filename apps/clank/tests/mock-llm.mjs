#!/usr/bin/env node
// A scripted OpenAI-compatible endpoint for tests and local development.
//
//   node mock-llm.mjs [port]            (default 11500)
//
// GET  /v1/models            -> mock-free (no cost reported), mock-priced (reports usage.cost) and
//                               mock-deepseek-priced (priced, and thinks like DeepSeek's thinking mode:
//                               every reply has reasoning_content, and a request with tools whose earlier
//                               tool-call steps lack non-empty reasoning_content is refused with a 400)
// POST /v1/chat/completions  -> streams (or returns) one reply, driven by the last user message:
//   "#tool <name> <json args>"  first answer calls that tool; after its result arrives the model
//                               replies "done: <first 80 chars of the result>". Repeat the
//                               directive on several lines to chain calls, one per step.
//   "#think"                    adds reasoning_content before the text
//   "call the <x> tool"         calls tool <x> when it is offered (Settings' tool-calling check)
//   "#has <word>"               replies "has <word>: yes" or "no": is it in the system prompt?
//   tool_choice "none"          (a harness note ended the tool loop) replies with the line the note
//                               asks to start with (`Start with one line: "…"`), or "no tools"
//   a compaction request        writes a summary in opencode's template with how many tool steps are done, and
//                               carries on from that count after the checkpoint. mock-broken refuses them (400).
//   anything else               replies "echo: <text>"
// Every request is appended to $MOCK_LLM_LOG (JSON lines) when set.
import http from "node:http"
import zlib from "node:zlib"
import fs from "node:fs"

const port = Number(process.argv[2] ?? process.env.PORT ?? 11500)
const COST_PER_CALL = 0.00123 // what mock-priced "charges" per request

const text = (content) =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((p) => (typeof p === "string" ? p : (p.text ?? ""))).join("")
      : ""

const safeParse = (text) => {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

/** Tool steps the checkpoint at the start of a conversation says are done (written by `summary` below). */
const doneBefore = (messages) => Number(/^- tool steps done: (\d+)$/m.exec(text(messages.find((m) => m.role === "user")?.content ?? ""))?.[1] ?? 0)
const summarizing = (body) => /structured summary that will be given to another agent|Update the existing checkpoint/.test(text((body.messages ?? []).at(-1)?.content ?? ""))
/**
 * How many of the task's directives are done: by the newest one already called when every directive is distinct (steps
 * can be left out by trimming, or be in both a summary and the messages after it), else by the count of results.
 */
function doneSteps(directives, after, before) {
  const key = (name, args) => `${name} ${JSON.stringify(typeof args === "string" ? safeParse(args) : args)}`
  const keys = directives.map((d) => key(d.name, d.args))
  if (new Set(keys).size === keys.length && keys.length > 1) {
    const called = after.flatMap((m) => m.tool_calls ?? []).map((c) => key(c.function?.name, c.function?.arguments ?? "{}"))
    const newest = Math.max(-1, ...called.map((c) => keys.indexOf(c)))
    if (newest >= 0) return newest + 1
  }
  return before + after.filter((m) => m.role === "tool").length
}
const directivesIn = (user) => [...user.matchAll(/^#tool\s+(\S+)\s*(.*)$/gm)].map((m) => ({ name: m[1], args: m[2] || "{}" }))
function summary(body) {
  const messages = body.messages ?? []
  const task = messages.findLastIndex((m) => m.role === "user" && directivesIn(text(m.content)).length)
  const steps = doneSteps(directivesIn(text(messages[task]?.content ?? "")), messages.slice(task + 1), doneBefore(messages))
  return `## Objective\n- summary by ${body.model} of ${messages.length} messages\n\n## Work State\n### Completed\n- tool steps done: ${steps}`
}

function plan(body) {
  if (summarizing(body)) return { text: summary(body) }
  const messages = body.messages ?? []
  const lastUser = messages.findLastIndex((m) => m.role === "user")
  const user = lastUser >= 0 ? text(messages[lastUser].content) : ""
  const after = messages.slice(lastUser + 1)
  const toolResults = after.filter((m) => m.role === "tool")
  const directives = directivesIn(user)
  const think = /^#think\b/m.test(user)
  const has = /^#has\s+(\S+)/m.exec(user)?.[1]
  if (has) {
    const system = messages.filter((m) => m.role === "system").map((m) => text(m.content)).join("\n")
    return { think, text: `has ${has}: ${system.includes(has) ? "yes" : "no"}` }
  }
  // Tools off for this step (opencode's max-steps note, clank's pause): answer as told.
  if (body.tool_choice === "none") {
    const note = text(messages.at(-1)?.content)
    return { think, text: /Start with one line: "([^"]+)"/.exec(note)?.[1] ?? "no tools" }
  }
  // Settings' tool-calling check: "Call the ping tool ..." with that tool offered.
  const asked = /call the (\w+) tool/i.exec(user)?.[1]
  if (asked && !toolResults.length && (body.tools ?? []).some((t) => t.function?.name === asked))
    directives.unshift({ name: asked, args: JSON.stringify({ text: "hello" }) })
  // Requests without tools (session titles, summaries) just get text.
  if (!(body.tools ?? []).length) return { think, text: `echo: ${user.replace(/[#<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 60)}` }
  const done = doneSteps(directives, after, user.includes("<conversation-checkpoint>") ? doneBefore(messages) : 0)
  if (done < directives.length) {
    const d = directives[done]
    return { think, tool: d }
  }
  if (directives.length) {
    const last = text(toolResults.at(-1)?.content ?? "")
    return { think, text: `done: ${last.slice(0, 80)}` }
  }
  return { think, text: `echo: ${user.replace(/\s+/g, " ").trim().slice(0, 200)}` }
}

/** A thinking model's reasoning for one reply: long enough that sending it back shows up in input. */
const reasoningFor = (body) => `Thinking about step ${(body.messages ?? []).filter((m) => m.role === "assistant").length + 1}. `.repeat(60)
const thinks = (body) => String(body.model).includes("deepseek")
/** DeepSeek-style: with tools, every earlier tool-call step must bring its reasoning back (an empty one isn't enough). */
const missingReasoning = (body) =>
  thinks(body) &&
  (body.tools ?? []).length > 0 &&
  (body.messages ?? []).some((m) => m.role === "assistant" && (m.tool_calls ?? []).length && !(typeof m.reasoning_content === "string" && m.reasoning_content))

function usage(body, priced) {
  const prompt = Math.max(1, Math.round(JSON.stringify(body.messages ?? []).length / 4))
  const u = { prompt_tokens: prompt, completion_tokens: 7, total_tokens: prompt + 7 }
  if (priced) u.cost = COST_PER_CALL
  return u
}

/** A small one-colour PNG. */
function png(seed) {
  let h = 0
  for (const c of seed) h = (h * 31 + c.charCodeAt(0)) >>> 0
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data])
    const out = Buffer.alloc(8 + body.length)
    out.writeUInt32BE(data.length, 0)
    body.copy(out, 4)
    out.writeUInt32BE(zlib.crc32(body), 4 + body.length)
    return out
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(32, 0)
  head.writeUInt32BE(32, 4)
  head.set([8, 2], 8)
  const row = Buffer.concat([Buffer.from([0]), Buffer.concat(Array(32).fill(Buffer.from([h & 255, (h >> 8) & 255, (h >> 16) & 255])))])
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", zlib.deflateSync(Buffer.concat(Array(32).fill(row)))), chunk("IEND", Buffer.alloc(0))])
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x")
  let raw = ""
  req.on("data", (c) => (raw += c))
  req.on("end", () => {
    if (req.method === "GET" && url.pathname.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" })
      return res.end(
        JSON.stringify({
          object: "list",
          data: [
            { id: "mock-free", object: "model", owned_by: "mock" },
            { id: "mock-priced", object: "model", owned_by: "mock" },
            { id: "mock-deepseek-priced", object: "model", owned_by: "mock" },
            { id: "mock-image", object: "model", owned_by: "mock" },
          ],
        }),
      )
    }
    // Pictures: 32 x 32, in a colour that depends on the prompt. "#fail" is refused, "#slow" takes a while.
    if (req.method === "POST" && /\/images\/(generations|edits)$/.test(url.pathname)) {
      const form = !/json/.test(req.headers["content-type"] ?? "")
      const field = (n) => new RegExp(`name="${n}"\\r\\n\\r\\n([^\\r]*)`).exec(raw)?.[1]
      const asked = form ? { prompt: field("prompt") ?? "", model: field("model"), n: Number(field("n") ?? 1), pictures: raw.split('name="image').length - 1 } : JSON.parse(raw || "{}")
      if (process.env.MOCK_LLM_LOG) fs.appendFileSync(process.env.MOCK_LLM_LOG, JSON.stringify({ headers: req.headers, path: url.pathname, body: asked }) + "\n")
      const answer = () => {
        if (/#fail/.test(asked.prompt)) return res.writeHead(400, { "content-type": "application/json" }), res.end(JSON.stringify({ error: { message: "The prompt was refused by the safety system" } }))
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ created: 1, data: Array.from({ length: asked.n || 1 }, (_, i) => ({ b64_json: png(`${asked.prompt}${i}`).toString("base64") })), usage: { cost: 0.04 * (asked.n || 1) } }))
      }
      return setTimeout(answer, /#slow/.test(asked.prompt) ? 6000 : 300)
    }
    if (req.method !== "POST" || !url.pathname.endsWith("/chat/completions")) {
      res.writeHead(404)
      return res.end()
    }
    const body = JSON.parse(raw || "{}")
    if (process.env.MOCK_LLM_LOG)
      fs.appendFileSync(process.env.MOCK_LLM_LOG, JSON.stringify({ headers: req.headers, body }) + "\n")
    if (body.model === "mock-broken") {
      res.writeHead(400, { "content-type": "application/json" })
      return res.end(JSON.stringify({ error: { message: "this model is broken", type: "invalid_request_error" } }))
    }
    if (missingReasoning(body)) {
      res.writeHead(400, { "content-type": "application/json" })
      return res.end(JSON.stringify({ error: { message: "The reasoning_content in the thinking mode must be passed back to the API.", type: "invalid_request_error" } }))
    }
    const p = plan(body)
    const reasoning = thinks(body) ? reasoningFor(body) : p.think ? "Thinking it over." : undefined
    const priced = String(body.model).includes("priced")
    const id = "chatcmpl-" + Math.random().toString(36).slice(2)
    const base = { id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: body.model }
    const toolCall = p.tool && {
      index: 0,
      id: "call_" + Math.random().toString(36).slice(2, 10),
      type: "function",
      function: { name: p.tool.name, arguments: p.tool.args },
    }
    if (!body.stream) {
      res.writeHead(200, { "content-type": "application/json" })
      return res.end(
        JSON.stringify({
          ...base,
          object: "chat.completion",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: p.text ?? null,
                ...(reasoning ? { reasoning_content: reasoning } : {}),
                ...(toolCall ? { tool_calls: [toolCall] } : {}),
              },
              finish_reason: toolCall ? "tool_calls" : "stop",
            },
          ],
          usage: usage(body, priced),
        }),
      )
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
    const send = (o) => res.write(`data: ${JSON.stringify({ ...base, ...o })}\n\n`)
    send({ choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] })
    if (reasoning) send({ choices: [{ index: 0, delta: { reasoning_content: reasoning }, finish_reason: null }] })
    if (p.text)
      for (const piece of p.text.match(/.{1,12}/gs))
        send({ choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] })
    if (toolCall) send({ choices: [{ index: 0, delta: { tool_calls: [toolCall] }, finish_reason: null }] })
    send({ choices: [{ index: 0, delta: {}, finish_reason: toolCall ? "tool_calls" : "stop" }] })
    if (body.stream_options?.include_usage) send({ choices: [], usage: usage(body, priced) })
    res.end("data: [DONE]\n\n")
  })
})
server.listen(port, "0.0.0.0", () => console.log(`mock LLM on :${port}`))
