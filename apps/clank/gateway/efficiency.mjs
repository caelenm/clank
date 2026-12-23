// Input token efficiency mode (an opt-in per model endpoint), the gateway's side. The server side
// is patches/0011: budgets, output caps, earlier steps' reasoning as one short line, the self-hosted
// reader for big tool results, and step-saving instructions, for the endpoints in the mode.
//
// Here:
// - `probeReasoning`: what the endpoint accepts in place of earlier steps' reasoning. DeepSeek's
//   thinking mode, for one, has every earlier step's `reasoning_content` sent back with tools in
//   use, and answers 400 without it; whether it takes an empty field or a short placeholder isn't
//   documented, so the endpoint is asked.
// - `inputBreakdown`: where a request's input tokens went (fixed text, by system prompt, tools,
//   skills and MCP, then conversation, replayed reasoning, tool results), for Settings → Usage.
import { redact } from "./redact.mjs"
import { Transform } from "node:stream"

/** What earlier steps' reasoning becomes under "placeholder" (patches/0011 Efficiency.PLACEHOLDER). */
export const PLACEHOLDER = "[earlier reasoning omitted]"
export const REPLAY_MODES = ["empty", "placeholder", "full"]

const PING = {
  type: "function",
  function: {
    name: "ping",
    description: "Replies pong.",
    parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  },
}
const SYSTEM = { role: "system", content: "You can call tools. Always answer by calling the ping tool." }
const USER = { role: "user", content: "Call the ping tool with text set to hello." }

/** Whether opencode sends an empty reasoning field (not none) for this model: patches' openai-chat lowering. */
export const requiresReasoning = (model, baseURL = "") => /deepseek/i.test(model) || /deepseek\.com/i.test(baseURL)

/**
 * Ask the endpoint which replay it accepts. `post(body)` sends one chat completion and resolves to
 * `{ status, json }`. One real tool call gets the model's reasoning; then the same step is sent
 * back with its reasoning replaced, cheapest first. Output is what the model writes, so the probe
 * costs about two short requests of input.
 *
 * Resolves to `{ mode, reason }`: "empty" or "placeholder" when the endpoint took it, "full" when
 * it only took the original, and "empty" when the model shows no reasoning at all (nothing to
 * replay). Throws when the first request fails: the endpoint itself isn't working.
 */
export async function probeReasoning({ model, baseURL = "", post }) {
  const first = await post({ model, stream: false, max_tokens: 2048, messages: [SYSTEM, USER], tools: [PING] })
  if (first.status >= 300) throw new Error(`the endpoint answered ${first.status}: ${errorText(first.json)}`)
  const message = first.json?.choices?.[0]?.message
  const call = message?.tool_calls?.[0]
  const field = typeof message?.reasoning_content === "string" ? "reasoning_content" : typeof message?.reasoning === "string" ? "reasoning" : undefined
  const reasoning = field ? message[field] : ""
  if (!call) return { mode: "full", reason: "the model didn't call the test tool, so replay couldn't be tested; reasoning goes back in full" }
  if (!field || !reasoning) return { mode: "empty", reason: "the model sends no reasoning back, so there is none to replay" }
  const step = (value) => {
    const assistant = { role: "assistant", content: message.content ?? null, tool_calls: [call] }
    if (value !== undefined) assistant[field] = value
    return {
      model,
      stream: false,
      max_tokens: 256,
      messages: [SYSTEM, USER, assistant, { role: "tool", tool_call_id: call.id, content: "pong" }],
      tools: [PING],
    }
  }
  // "empty" is what opencode sends for a step with no reasoning: "" where the model requires the field, else none.
  const candidates = [
    ["empty", requiresReasoning(model, baseURL) ? "" : undefined],
    ["placeholder", PLACEHOLDER],
  ]
  const refused = []
  for (const [mode, value] of candidates) {
    const res = await post(step(value))
    if (res.status < 300) return { mode, reason: refused.length ? `the endpoint refused ${refused.join(" and ")}` : "the endpoint took it" }
    refused.push(`${mode} (${res.status}: ${errorText(res.json).slice(0, 120)})`)
  }
  return { mode: "full", reason: `the endpoint refused ${refused.join(" and ")}, so reasoning goes back in full` }
}

const errorText = (json) => String(json?.error?.message ?? json?.message ?? "no details")

/** Bytes per token for the split; the shares are scaled to the endpoint's own count. */
const BYTES_PER_TOKEN = 3.5
const bytes = (value) => (value === undefined || value === null ? 0 : Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value), "utf8"))
const textOf = (content) => (typeof content === "string" ? content : Array.isArray(content) ? content.map((p) => (typeof p?.text === "string" ? p.text : "")).join("") : "")
// Images go as tokens the provider counts its own way: estimated here like any other part.
const contentBytes = (content) => (typeof content === "string" ? bytes(content) : Array.isArray(content) ? bytes(content) : 0)

export const BREAKDOWN_KEYS = ["fixed", "conversation", "reasoning", "toolResults"]
/** What `fixed` is made of; the four add up to it. Records from before 0.4.36 don't have them. */
export const FIXED_KEYS = ["system", "tools", "skills", "mcp"]

/** An MCP server's id as opencode names its tools: `<server>_<tool>`, or `tools.<server>` in Code Mode. */
const namespace = (server) => String(server).replace(/[^a-zA-Z0-9_-]/g, "_")
/** clank's own server: its tools are clank's, not something the user added. */
const OWN_SERVER = "clank"
const SKILLS = /(?:^Skills provide specialized instructions[^]*?)?^<available_skills>$[^]*?^<\/available_skills>$/gm
const MCP_NOTES = /^<mcp_instructions>$[^]*?^<\/mcp_instructions>$/gm
/** Code Mode's list of the tools behind `execute`: a heading, then each server's line and its tools. */
const CATALOG = /^# Code Mode$[^]*?^## Code Mode tools[^\n]*\n(?:\n|- .*\n?| {2}.*\n?)*/gm

/** Splits a system text's bytes into system, tools, skills and mcp. `servers`: MCP namespaces, extended here. */
function splitSystem(text, servers, b) {
  let rest = bytes(text)
  const take = (key, part) => {
    b[key] += bytes(part)
    rest -= bytes(part)
  }
  for (const [part] of text.matchAll(SKILLS)) take("skills", part)
  for (const [part] of text.matchAll(MCP_NOTES)) {
    for (const [, name] of part.matchAll(/^ {2}<server name="([^"]+)">$/gm)) servers.add(namespace(name))
    take("mcp", part)
  }
  for (const [part] of text.matchAll(CATALOG)) {
    let mcp = ""
    let inside = false
    for (const line of part.split(/(?<=\n)/)) {
      const head = /^- (\S+) \(\d+ tools?[,)]/.exec(line)
      if (head) inside = head[1] !== OWN_SERVER && servers.has(head[1])
      if (inside) mcp += line
    }
    take("mcp", mcp)
    b.tools += bytes(part) - bytes(mcp)
    rest -= bytes(part) - bytes(mcp)
  }
  b.system += rest
}

/**
 * Where an OpenAI-compatible chat request's input went, in tokens:
 * - fixed: the system prompt and the tool schemas, the same on every step. Also split into
 *   system (instructions), tools (built-in and clank's own), skills (the list of them) and mcp
 *   (servers' tools and notes). `servers` are the ids of the MCP servers clank manages; a server
 *   only a repo configures is recognized when it sends notes, and counted under tools otherwise;
 * - conversation: the user's messages and the agent's own words and tool calls;
 * - reasoning: earlier steps' reasoning sent back;
 * - toolResults: what tools returned.
 * Estimated from the request's bytes, then scaled so the parts add up to `total` (the endpoint's
 * own count) when it is known. Undefined for a body that isn't a chat request.
 */
export function inputBreakdown(body, total = 0, servers = []) {
  if (!body || !Array.isArray(body.messages)) return undefined
  const b = { system: 0, tools: 0, skills: 0, mcp: 0, conversation: 0, reasoning: 0, toolResults: 0 }
  const known = new Set(servers.map(namespace))
  for (const m of body.messages) {
    if (!m || typeof m !== "object") continue
    if (m.role === "system" || m.role === "developer") {
      const text = textOf(m.content)
      splitSystem(text, known, b)
      b.system += contentBytes(m.content) - bytes(text)
    } else if (m.role === "tool") b.toolResults += contentBytes(m.content)
    else if (m.role === "assistant") {
      b.conversation += bytes(textOf(m.content)) + bytes(m.tool_calls)
      b.reasoning += bytes(m.reasoning_content) + bytes(m.reasoning) + bytes(m.reasoning_details)
    } else b.conversation += contentBytes(m.content)
  }
  known.delete(OWN_SERVER)
  const prefixes = [...known].map((server) => `${server}_`)
  for (const tool of Array.isArray(body.tools) ? body.tools : []) {
    const name = String(tool?.function?.name ?? "")
    b[prefixes.some((p) => name.startsWith(p)) ? "mcp" : "tools"] += bytes(tool)
  }
  const parts = Object.keys(b)
  const sum = parts.reduce((n, k) => n + b[k], 0)
  const scale = total > 0 && sum > 0 ? total / sum : 1 / BYTES_PER_TOKEN
  const out = { fixed: 0 }
  for (const k of parts) out[k] = Math.round(b[k] * scale)
  out.fixed = FIXED_KEYS.reduce((n, k) => n + out[k], 0)
  // Rounding: the parts add up to the total exactly.
  if (total > 0 && sum > 0) out.conversation += total - BREAKDOWN_KEYS.reduce((n, k) => n + out[k], 0)
  return out
}

/** The most of a request body kept for the breakdown; a bigger one is passed on and not split. */
export const MAX_REQUEST = 16 * 1024 * 1024

/**
 * A pass-through stream that keeps a copy of a request body (up to `limit` bytes) as it goes to
 * the endpoint. `body()` parses it once it has ended; undefined when it was too big or not JSON.
 */
export function requestCopy(limit = MAX_REQUEST) {
  const chunks = []
  let size = 0
  let over = false
  let parsed
  const stream = new Transform({
    transform(chunk, _enc, callback) {
      if (!over) {
        size += chunk.length
        if (size > limit) (over = true), (chunks.length = 0)
        else chunks.push(chunk)
      }
      callback(null, chunk)
    },
  })
  return {
    stream,
    body() {
      if (over || !chunks.length) return undefined
      if (parsed === undefined) {
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"))
        } catch {
          parsed = null
        }
        chunks.length = 0
      }
      return parsed ?? undefined
    },
  }
}

// Display-only hints from OpenCode's rendered system text. Never use these
// paths for access, trust decisions or file reads. Never persist them.
export function instructionIndex() {
  const sessions = new Map()
  function observe(id, body) {
    if (!id || !Array.isArray(body?.messages)) return
    const paths = new Set()
    for (const message of body.messages) {
      if (message?.role !== "system" && message?.role !== "developer") continue
      const text = textOf(message.content)
      for (const [, path] of text.matchAll(/^Instructions from: (\/[^\r\n?#]{1,512})\r?$/gm)) {
        paths.add(redact(path))
        if (paths.size === 32) break
      }
      if (paths.size === 32) break
    }
    sessions.delete(id)
    if (sessions.size >= 128) sessions.delete(sessions.keys().next().value)
    sessions.set(id, [...paths])
  }
  return { observe, list: id => sessions.get(id) ?? [] }
}
