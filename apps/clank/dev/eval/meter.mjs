// The only way from an eval task to the model. It adds the API key (which never enters a task
// container), records what every model call used, and refuses calls once the spending cap is reached.
//
//   /<token>/<attempt>/v1/chat/completions
//
// Each call reserves its likely cost before it is sent, so parallel calls can't pass the cap together.
// The reservation is an estimate: a call that writes more than it announced can pass the cap by a little.
import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import { Readable } from "node:stream"
import { meter as watch } from "../../gateway/usage.mjs"

const MAX_BODY = 64 * 1024 * 1024
/** Output reserved for a call that names no limit. */
const DEFAULT_OUTPUT = 8192

/** `rates`: USD per million tokens. `cached` is part of `input`. */
export const price = (rates, { input = 0, cached = 0, output = 0 }) =>
  ((input - Math.min(cached, input)) * rates.input + Math.min(cached, input) * (rates.cached ?? rates.input) + output * rates.output) / 1e6

export function createMeter({ upstream, key, model, rates, maxUsd, logFile, fetchImpl = globalThis.fetch }) {
  const token = crypto.randomBytes(24).toString("base64url")
  const base = upstream.replace(/\/+$/, "")
  const state = { spent: 0, reserved: 0, refused: 0, calls: 0 }
  const record = (row) => logFile && fs.appendFileSync(logFile, JSON.stringify(row) + "\n")

  const server = http.createServer(async (req, res) => {
    const fail = (status, message) => {
      if (!res.headersSent) res.writeHead(status, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { message } }))
    }
    const [, given, attempt, ...rest] = (req.url ?? "").split("?")[0].split("/")
    const a = Buffer.from(given ?? "")
    const b = Buffer.from(token)
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return fail(403, "forbidden")
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(attempt ?? "") || req.method !== "POST" || rest.join("/") !== "v1/chat/completions")
      return fail(404, "not found")

    let payload
    try {
      const chunks = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > MAX_BODY) return fail(413, "request too large")
        chunks.push(chunk)
      }
      payload = JSON.parse(Buffer.concat(chunks).toString())
    } catch {
      return fail(400, "invalid JSON")
    }
    // One pinned model: a task can't pick a dearer one.
    payload.model = model
    if (payload.stream) payload.stream_options = { ...payload.stream_options, include_usage: true }
    const body = JSON.stringify(payload)
    const estimate = {
      input: Math.ceil(Buffer.byteLength(body) / 3),
      output: payload.max_completion_tokens ?? payload.max_tokens ?? DEFAULT_OUTPUT,
    }
    const hold = price(rates, estimate)
    if (state.spent + state.reserved + hold > maxUsd) {
      state.refused++
      record({ attempt, refused: true })
      return fail(402, "eval spending cap reached")
    }
    state.reserved += hold
    let settled = false
    // A call that reports no usage may still have been billed, so its reservation is counted.
    const settle = (usage, status) => {
      if (settled) return
      settled = true
      state.reserved -= hold
      const billed = usage ?? (status >= 200 && status < 300 ? estimate : { input: 0, output: 0 })
      const usd = price(rates, billed)
      state.spent += usd
      state.calls++
      record({ attempt, status, input: billed.input, cached: billed.cached ?? 0, output: billed.output, usd, ...(!usage && status < 300 && { estimated: true }) })
    }
    const controller = new AbortController()
    res.on("close", () => controller.abort())
    let up
    try {
      up = await fetchImpl(`${base}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(key && { authorization: `Bearer ${key}` }) },
        body,
        redirect: "error",
        signal: controller.signal,
      })
    } catch (error) {
      // Cancelled after it was sent: it may have been billed.
      settle(undefined, controller.signal.aborted ? 200 : 502)
      return fail(502, `model endpoint: ${error.message}`)
    }
    const type = up.headers.get("content-type") ?? "application/json"
    res.writeHead(up.status, { "content-type": type })
    if (!up.body) return settle(undefined, up.status), res.end()
    const counted = watch(/event-stream/.test(type) ? "sse" : "json", (usage) => settle(usage, up.status))
    Readable.fromWeb(up.body)
      .on("error", () => (settle(undefined, up.status), res.destroy()))
      .pipe(counted)
      .on("error", () => res.destroy())
      .pipe(res)
    res.on("close", () => settle(undefined, up.status))
  })
  server.requestTimeout = 0
  return { server, token, state }
}
