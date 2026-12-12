#!/usr/bin/env node
// A scripted OpenAI-compatible endpoint for tests and local development.
//
//   node mock-llm.mjs [port]            (default 11500)
//
// GET  /v1/models            -> mock-free (no cost reported) and mock-priced (reports usage.cost)
// POST /v1/chat/completions  -> streams (or returns) one reply, driven by the last user message:
//   "#tool <name> <json args>"  first answer calls that tool; after its result arrives the model
//                               replies "done: <first 80 chars of the result>". Repeat the
//                               directive on several lines to chain calls, one per step.
//   "#think"                    adds reasoning_content before the text
//   "call the <x> tool"         calls tool <x> when it is offered (Settings' tool-calling check)
//   "#has <word>"               replies "has <word>: yes" or "no": is it in the system prompt?
//   tool_choice "none"          (a harness note ended the tool loop) replies with the line the note
//                               asks to start with (`Start with one line: "…"`), or "no tools"
//   anything else               replies "echo: <text>"
// Every request is appended to $MOCK_LLM_LOG (JSON lines) when set.
import http from "node:http"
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

function plan(body) {
  const messages = body.messages ?? []
  const lastUser = messages.findLastIndex((m) => m.role === "user")
  const user = lastUser >= 0 ? text(messages[lastUser].content) : ""
  const after = messages.slice(lastUser + 1)
  const toolResults = after.filter((m) => m.role === "tool")
  const directives = [...user.matchAll(/^#tool\s+(\S+)\s*(.*)$/gm)].map((m) => ({ name: m[1], args: m[2] || "{}" }))
  const think = /^#think\b/m.test(user)
  const has = /^#has\s+(\S+)/m.exec(user)?.[1]
  if (has) {
    const system = messages.filter((m) => m.role === "system").map((m) => text(m.content)).join("\n")
    return { think, text: `has ${has}: ${system.includes(has) ? "yes" : "no"}` }
  }
  // Tools off for this step (opencode's max-steps note, clank's input limit per prompt): answer as told.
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
  // Which directives are done: by count of tool results, or, when every directive is distinct, by the newest one
  // already called. Context trimming can leave older steps out of the request, so counting alone would start over.
  let done = toolResults.length
  const key = (name, args) => `${name} ${JSON.stringify(typeof args === "string" ? safeParse(args) : args)}`
  const keys = directives.map((d) => key(d.name, d.args))
  if (new Set(keys).size === keys.length && keys.length > 1) {
    const called = after.flatMap((m) => m.tool_calls ?? []).map((c) => key(c.function?.name, c.function?.arguments ?? "{}"))
    const newest = Math.max(-1, ...called.map((c) => keys.indexOf(c)))
    if (newest >= 0) done = newest + 1
  }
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

function usage(body, priced) {
  const prompt = Math.max(1, Math.round(JSON.stringify(body.messages ?? []).length / 4))
  const u = { prompt_tokens: prompt, completion_tokens: 7, total_tokens: prompt + 7 }
  if (priced) u.cost = COST_PER_CALL
  return u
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
          ],
        }),
      )
    }
    if (req.method !== "POST" || !url.pathname.endsWith("/chat/completions")) {
      res.writeHead(404)
      return res.end()
    }
    const body = JSON.parse(raw || "{}")
    if (process.env.MOCK_LLM_LOG)
      fs.appendFileSync(process.env.MOCK_LLM_LOG, JSON.stringify({ headers: req.headers, body }) + "\n")
    const p = plan(body)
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
              message: { role: "assistant", content: p.text ?? null, ...(toolCall ? { tool_calls: [toolCall] } : {}) },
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
    if (p.think) send({ choices: [{ index: 0, delta: { reasoning_content: "Thinking it over." }, finish_reason: null }] })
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
