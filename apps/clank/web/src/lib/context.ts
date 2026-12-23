// Long conversations in the chat: the line where one was summarized, and the pause after many steps.
// What decides both is in the gateway's context.mjs and the server's patches/0008.

import { formatTokens } from "./format"

/** The same bounds as the gateway's (context.mjs CONTEXT). */
export const LIMIT = { min: 16_000, max: 1_000_000 }
export const PAUSE = { min: 10, max: 1_000 }
/** What the server takes a model to hold when nobody says (patches/0007 UNKNOWN_WINDOW). */
const UNKNOWN_WINDOW = 32_000

type Sized = { id: string; name?: string; context?: number }
const called = (m: Sized) => m.name || m.id
const list = (names: string[]) => (names.length > 2 ? `${names.slice(0, 2).join(", ")} and ${names.length - 2} more` : names.join(" and "))

export const limitProblem = (limit: number) =>
  Number.isInteger(limit) && limit >= LIMIT.min && limit <= LIMIT.max ? undefined : `Enter ${LIMIT.min.toLocaleString("en-US")} to ${LIMIT.max.toLocaleString("en-US")} tokens.`
export const pauseProblem = (steps: number) =>
  Number.isInteger(steps) && (steps === 0 || (steps >= PAUSE.min && steps <= PAUSE.max)) ? undefined : `Enter ${PAUSE.min} to ${PAUSE.max.toLocaleString("en-US")} steps, or 0 to never stop.`

/** What a limit means for this endpoint's models: which of them it holds for, and which hold less anyway. */
export function limitHint(limit: number, models: readonly Sized[]) {
  const real = models.filter((m) => m.id)
  const smaller = real.filter((m) => m.context && m.context <= limit)
  const unknown = real.filter((m) => !m.context && UNKNOWN_WINDOW < limit)
  const parts: string[] = []
  if (smaller.length === 1) parts.push(`${called(smaller[0])} holds ${formatTokens(smaller[0].context!)}, so that is its limit.`)
  else if (smaller.length) parts.push(`${list(smaller.map(called))} hold less, so their own size is the limit.`)
  if (unknown.length) parts.push(`${list(unknown.map(called))} ${unknown.length === 1 ? "doesn't" : "don't"} say how much ${unknown.length === 1 ? "it holds" : "they hold"}, so ${formatTokens(UNKNOWN_WINDOW)} is used. Fill in Context below if you know.`)
  if (smaller.length + unknown.length < real.length || !real.length) parts.push("Lower costs less per step. Higher forgets less.")
  return parts.join(" ")
}

/**
 * Whether a summarizer holds a whole conversation of this endpoint: undefined when it does or doesn't say, else its size
 * and the limit it could read whole (10% stays free for the summary), if that is one.
 */
export function tooSmall(limit: number, models: readonly Sized[], summarizer?: Sized) {
  if (!summarizer?.context) return undefined
  const windows = models.filter((m) => m.id).map((m) => m.context || UNKNOWN_WINDOW)
  const longest = Math.min(limit, windows.length ? Math.max(...windows) : limit)
  const room = Math.floor((summarizer.context * 0.9) / 1000) * 1000
  return room >= longest ? undefined : { holds: summarizer.context, fits: room >= LIMIT.min ? room : undefined }
}

type Tokens = { input: number; output: number; cache?: { read: number; write: number } }
type Row = { id: string; type: string; tokens?: Tokens; content?: { type: string; text?: string }[] }
type Compaction = {
  status: "running" | "completed" | "failed"
  reason?: "auto" | "manual"
  model?: { providerID: string; id: string }
  summary?: string
  error?: { type?: string; message?: string }
  metadata?: Record<string, unknown>
}

/** The steps since the last user message, and the input they sent (all of it, and what the provider had cached). */
export function work(messages: readonly unknown[]) {
  const rows = messages as readonly Row[]
  const from = rows.findLastIndex((m) => m.type === "user")
  const steps = rows.slice(from + 1).filter((m) => m.type === "assistant")
  let input = 0
  let cached = 0
  for (const { tokens } of steps) {
    if (!tokens) continue
    cached += tokens.cache?.read ?? 0
    input += tokens.input + (tokens.cache?.read ?? 0) + (tokens.cache?.write ?? 0)
  }
  return { steps: steps.length, input, cached }
}

/**
 * Whether the last reply is the server's pause: it says so in its first line, as it is told to. A model that words it
 * its own way is caught by the count, when it answered without a tool call at exactly that step (if the chat has
 * loaded the whole request: it holds the newest messages only).
 */
export function paused(messages: readonly unknown[], pauseAfter: number) {
  const last = (messages as readonly Row[]).findLast((m) => m.type === "assistant" || m.type === "user")
  if (last?.type !== "assistant") return false
  const text = (last.content ?? []).map((p) => (p.type === "text" ? (p.text ?? "") : "")).join("")
  if (/^\W*paused after \d+ steps/i.test(text)) return true
  return pauseAfter > 0 && Boolean(text.trim()) && !last.content?.some((p) => p.type === "tool") && work(messages).steps === pauseAfter
}

/** What the chat says where a conversation was shortened. `name` is a model's name as the user knows it. */
export function compactionText(c: Compaction, name: (ref: { providerID: string; id: string }) => string) {
  if (c.status === "running") return `${c.reason === "manual" ? "" : "This conversation reached its limit. "}Summarizing it, which can take a minute…`
  if (c.status === "failed" && c.error?.type === "compaction.interrupted") return "Summary stopped"
  if (c.status === "failed") return `Couldn't summarize the conversation${c.error?.message ? `: ${c.error.message}` : ""}`
  if (c.metadata?.clankTrimmed) return "Older steps were cut to a list"
  return `Conversation summarized${c.model ? ` by ${name(c.model)}` : ""}`
}

export const compactionNote = (c: Compaction) => (typeof c.metadata?.clankNote === "string" ? c.metadata.clankNote : undefined)

/** A summary for reading: the user's messages, which the model gets in tags (patches/0008), as quotes. */
export const summaryMarkdown = (summary: string) =>
  summary.replace(/<user-message>\n?([\s\S]*?)\n?<\/user-message>/g, (_, text: string) => `\n${text.split("\n").map((line) => `> ${line}`).join("\n")}\n`)
