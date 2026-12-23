// Input tokens spent on remote model endpoints: per request, per day and per week, so Settings and
// the session's top bar can show what a prompt and the week cost against an API's weekly allowance.
//
// The sandbox port (sandboxproxy.mjs) relays every model call. `meter()` watches a response as it
// streams by, without holding it back, and records the `usage` the endpoint reports: the last one
// in a stream (`stream_options.include_usage`), or the JSON body's. Nothing else of the response
// is kept. Self-hosted endpoints are counted apart: they cost nothing per token.
//
// Each request's input is also split up (efficiency.mjs inputBreakdown: system, tools, skills, MCP,
// conversation, replayed reasoning, tool results), kept for the last request and, for remote
// endpoints, summed per day.
//
// Stored in the gateway's state volume (`usage.json`): days, newest last, at most DAYS of them.
import fs from "node:fs"
import path from "node:path"
import { Transform } from "node:stream"
import { BREAKDOWN_KEYS, FIXED_KEYS } from "./efficiency.mjs"

export const DAYS = 60
/** A JSON (not streamed) response bigger than this isn't parsed for usage. */
const MAX_JSON = 4 * 1024 * 1024
/** A streamed line bigger than this isn't parsed (usage chunks are small). */
const MAX_LINE = 256 * 1024

/** The `usage` of an OpenAI-compatible response or stream chunk, as plain numbers, or undefined. */
export function readUsage(json) {
  const u = json?.usage
  if (!u || typeof u !== "object") return undefined
  const n = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : 0)
  const input = n(u.prompt_tokens ?? u.input_tokens)
  const output = n(u.completion_tokens ?? u.output_tokens)
  const cached = n(u.prompt_tokens_details?.cached_tokens ?? u.cache_read_input_tokens ?? u.input_tokens_details?.cached_tokens)
  if (!input && !output) return undefined
  return { input, output, cached, ...(Number.isFinite(u.cost) && { cost: u.cost }) }
}

/**
 * A pass-through stream that calls `done(usage)` once the response ends, with the last usage it
 * saw (or undefined). `kind` is "sse" for event streams, else the body is read as one JSON.
 */
export function meter(kind, done, onToken) {
  let last
  let model
  let buffer = ""
  let size = 0
  let skip = false
  const line = (text) => {
    if (!text.startsWith("data:") || (!onToken && !text.includes('"usage"'))) return
    const data = text.slice(5).trim()
    if (data === "[DONE]") return
    try {
      const json = JSON.parse(data)
      const delta = json.choices?.[0]?.delta
      if (onToken && (delta?.content || delta?.reasoning_content || delta?.reasoning || delta?.tool_calls?.length)) {
        onToken()
        onToken = undefined
      }
      last = readUsage(json) ?? last
      if (typeof json.model === "string") model = json.model
    } catch {}
  }
  return new Transform({
    transform(chunk, _enc, callback) {
      if (kind === "sse") {
        buffer += chunk.toString("utf8")
        let at
        while ((at = buffer.indexOf("\n")) >= 0) {
          line(buffer.slice(0, at).trim())
          buffer = buffer.slice(at + 1)
        }
        if (buffer.length > MAX_LINE) buffer = ""
      } else if (!skip) {
        size += chunk.length
        if (size > MAX_JSON) (skip = true), (buffer = "")
        else buffer += chunk.toString("utf8")
      }
      callback(null, chunk)
    },
    flush(callback) {
      try {
        if (kind === "sse") line(buffer.trim())
        else if (!skip && buffer) {
          const json = JSON.parse(buffer)
          last = readUsage(json)
          if (typeof json.model === "string") model = json.model
        }
      } catch {}
      try {
        done(last, model)
      } catch {}
      callback()
    },
  })
}

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10)

/**
 * The start of the current week, as a day string: the latest `resetDay` (0 = Sunday … 6 =
 * Saturday, UTC) on or before `now`.
 */
export function weekStart(now, resetDay = 1) {
  const d = new Date(now)
  const back = (d.getUTCDay() - resetDay + 7) % 7
  return dayOf(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - back))
}

export function createUsage({ stateDir, now = () => Date.now(), log = console }) {
  const file = stateDir ? path.join(stateDir, "usage.json") : undefined
  let data = { days: [], last: undefined }
  try {
    if (file) {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"))
      if (Array.isArray(raw.days)) data = { days: raw.days.filter((d) => typeof d?.day === "string"), last: raw.last, lastRemote: raw.lastRemote, lastAgent: raw.lastAgent }
    }
  } catch {}
  let timer
  const save = () => {
    if (!file || timer) return
    // Coalesced: a busy agent loop records a request every few seconds.
    timer = setTimeout(() => {
      timer = undefined
      try {
        fs.writeFileSync(`${file}.tmp`, JSON.stringify(data))
        fs.renameSync(`${file}.tmp`, file)
      } catch (e) {
        log.warn?.(`usage: ${e.message}`)
      }
    }, 2_000)
    timer.unref?.()
  }

  return {
    /** One model call's usage. `local`: a self-hosted endpoint. `breakdown`: where its input went. */
    record({ providerID, model, local = false, usage, breakdown, savings, session, firstByte, firstToken, role = "primary", elapsed = 0, queue = 0 }) {
      if (!usage) return
      const at = now()
      const day = dayOf(at)
      let today = data.days.at(-1)
      if (today?.day !== day) {
        today = { day, input: 0, output: 0, cached: 0, requests: 0, local: { input: 0, output: 0, requests: 0 } }
        data.days.push(today)
        if (data.days.length > DAYS) data.days.splice(0, data.days.length - DAYS)
      }
      today.calls ??= []
      let row = today.calls.find(r => r.providerID === providerID && r.model === model && r.role === role && r.session === session)
      if (!row && today.calls.length < 256) {
        row = { providerID, model, role, session, local, input: 0, output: 0, requests: 0, avoided: 0, wait: 0, elapsed: 0, queue: 0 }
        today.calls.push(row)
      }
      if (row) {
        row.input += usage.input
        row.output += usage.output
        row.requests++
        row.avoided += savings?.avoided ?? 0
        row.trimmed = (row.trimmed ?? 0) + (savings?.trimmed ?? 0)
        row.wait += savings?.wait ?? 0
        if (savings?.reason) row.reason = savings.reason
        else if (savings?.checkpoints) delete row.reason
        if (savings?.estimatedUSD !== undefined) row.estimatedUSD = (row.estimatedUSD ?? 0) + savings.estimatedUSD
        row.elapsed += elapsed
        row.queue += queue
        if (Number.isFinite(firstToken)) {
          row.firstToken = (row.firstToken ?? 0) + firstToken
          row.timed = (row.timed ?? 0) + 1
        }
        if (Number.isFinite(firstByte)) row.firstByte = (row.firstByte ?? 0) + firstByte
        if (usage.cost !== undefined) row.cost = (row.cost ?? 0) + usage.cost
      }
      if (role === "compactor") {
        if (!local) today.remoteHelperInput = (today.remoteHelperInput ?? 0) + usage.input
        save()
        return
      }
      if (local) {
        today.local.input += usage.input
        today.local.output += usage.output
        today.local.requests++
      } else {
        today.input += usage.input
        today.output += usage.output
        today.cached += usage.cached
        today.requests++
        if (breakdown) {
          today.breakdown ??= Object.fromEntries(BREAKDOWN_KEYS.map((k) => [k, 0]))
          for (const k of BREAKDOWN_KEYS) today.breakdown[k] += breakdown[k] ?? 0
          for (const k of FIXED_KEYS) if (breakdown[k] !== undefined) today.breakdown[k] = (today.breakdown[k] ?? 0) + breakdown[k]
        }
      }
      data.last = { at, providerID, model, local, ...usage, ...(savings && { savings }), ...(breakdown ? { breakdown } : {}) }
      // The reader's calls (efficiency mode) come between a paid endpoint's: its last one is kept too.
      if (!local) data.lastRemote = data.last
      // Only the agent's own steps carry tools; titles, summaries and the reader's calls don't.
      if (breakdown && breakdown.tools + breakdown.mcp > 0) data.lastAgent = data.last
      save()
    },
    /** Totals for remote endpoints: today, this week (from `resetDay`) and the last request. */
    summary({ resetDay = 1, weeklyCap = 0 } = {}) {
      const at = now()
      const today = dayOf(at)
      const start = weekStart(at, resetDay)
      const sum = (days) =>
        days.reduce((t, d) => ({ input: t.input + d.input, output: t.output + d.output, cached: t.cached + d.cached, requests: t.requests + d.requests }), {
          input: 0,
          output: 0,
          cached: 0,
          requests: 0,
        })
      const week = sum(data.days.filter((d) => d.day >= start))
      const calls = new Map()
      for (const day of data.days.filter(d => d.day >= start)) for (const row of day.calls ?? []) {
        const key = JSON.stringify([row.providerID, row.model, row.role, row.session])
        const total = calls.get(key)
        if (!total) calls.set(key, { ...row })
        else {
          total.reason = row.reason
          for (const [k, v] of Object.entries(row)) if (typeof v === "number") total[k] = (total[k] ?? 0) + v
        }
      }
      // Where this week's input went, over the requests that were split up.
      const split = data.days.filter((d) => d.day >= start && d.breakdown)
      // Fixed text is only split since 0.4.36: days from before add to `fixed` alone.
      const keys = [...BREAKDOWN_KEYS, ...FIXED_KEYS.filter((k) => split.some((d) => d.breakdown[k] !== undefined))]
      const breakdown = split.length
        ? Object.fromEntries(keys.map((k) => [k, split.reduce((n, d) => n + (d.breakdown[k] ?? 0), 0)]))
        : undefined
      return {
        calls: [...calls.values()],
        remoteInputIncludingHelpers: week.input + data.days.filter(d => d.day >= start).reduce((n, d) => n + (d.remoteHelperInput ?? 0), 0),
        today: sum(data.days.filter((d) => d.day === today)),
        week: { ...week, since: start, ...(breakdown ? { breakdown } : {}) },
        weeklyCap,
        share: weeklyCap > 0 ? week.input / weeklyCap : undefined,
        last: data.last,
        lastRemote: data.lastRemote,
        lastAgent: data.lastAgent,
        days: data.days.slice(-14).map((d) => ({ day: d.day, input: d.input, output: d.output, requests: d.requests })),
      }
    },
    flush() {
      if (timer) clearTimeout(timer), (timer = undefined)
      if (!file) return
      try {
        fs.writeFileSync(file, JSON.stringify(data))
      } catch {}
    },
  }
}
