// The Context tab: what fills a session's context, from opencode's experimental context routes. They may change with an
// opencode release, so this is the only file that knows their shape. patches/0021 makes them count what clank sends.
import type { SessionContextUsageBucketID, SessionContextUsageInfo, SessionContextUsageRawInfo } from "@opencode/client"
import { redact } from "./redact"

export type PartID = "files" | "code" | "shell" | "messages" | "thinking" | "summary" | "setup" | "other"
/** The colors, in the order they sit in the bar: validated for color blindness between neighbours on the panel. */
export const PARTS: Record<PartID, { label: string; color: string; hint: string }> = {
  files: { label: "Files", color: "#338ced", hint: "Files read, searched and written, and what those tools returned" },
  code: { label: "Scripts & tools", color: "#e76624", hint: "Scripts the agent ran and other tools it called, with their results" },
  shell: { label: "Commands", color: "#00a888", hint: "Shell commands and their output" },
  messages: { label: "Messages", color: "#d28e05", hint: "Your messages and the agent's replies" },
  thinking: { label: "Thinking", color: "#e24d8b", hint: "The model's reasoning that is sent back" },
  summary: { label: "Summary", color: "#0aac23", hint: "The summary that stands in for earlier messages" },
  setup: { label: "Setup & rules", color: "#9887ef", hint: "Sent with every request: instructions, tools and skills" },
  other: { label: "Other", color: "#8b8b8b", hint: "Images, subagent reports, notices, and what the model counted beyond the estimate" },
}
export const ORDER = Object.keys(PARTS) as PartID[]

const ROWS: Record<SessionContextUsageBucketID, { part: PartID; label: string }> = {
  files: { part: "files", label: "Files" },
  codemode: { part: "code", label: "Scripts & tools" },
  shell: { part: "shell", label: "Commands" },
  chat: { part: "messages", label: "Messages" },
  reasoning: { part: "thinking", label: "Thinking" },
  compaction: { part: "summary", label: "Summary of earlier work" },
  baseline: { part: "setup", label: "System prompt" },
  cm_catalog: { part: "setup", label: "Tools" },
  skills: { part: "setup", label: "Skills" },
  mcp: { part: "setup", label: "Tool servers' notes" },
  agents_global: { part: "setup", label: "Your instructions" },
  agents_local: { part: "setup", label: "Project instructions" },
  media: { part: "other", label: "Images & files" },
  agents: { part: "other", label: "Subagents" },
  notices: { part: "other", label: "Notices" },
}

export type Item = { id: string; label: string; tokens: number }
export type Row = { id: string; part: PartID; label: string; tokens: number; count: number; items: Item[] }
export type Step = { index: number; prompt: number; added: number; cached: number; part: PartID; label: string }
export type ContextView = {
  used: number
  limit: number
  /** Where clank summarizes or trims; undefined when nothing does before the model's own limit. */
  trigger?: number
  /** Share of the last request read from the provider's cache; undefined when it reports none for the session. */
  cached?: number
  /** False before the first answer: the sizes are clank's estimate. */
  measured: boolean
  /** The stored messages are far more than was sent, and what was left out isn't known (a restart since). */
  unsure: boolean
  summaries: number
  providerID?: string
  parts: { id: PartID; tokens: number }[]
  session: Row[]
  setup: Row[]
  steps: Step[]
}

const share = (part: number, whole: number) => (whole > 0 ? part / whole : 0)

/** What the tab shows. The rows add up to `used`: they are estimates, fitted to what the model counted. */
export function contextView(info: SessionContextUsageInfo): ContextView {
  const measured = info.window.measured > 0
  const used = measured ? info.window.measured : info.estimatedTotal
  const estimated = info.buckets.reduce((n, b) => n + b.tokens, 0)
  // Tokenizers differ from the estimate both ways: more is scaled down, less is shown as uncounted.
  const scale = estimated > used && estimated > 0 ? used / estimated : 1
  const rows: Row[] = info.buckets
    .filter((b) => ROWS[b.id])
    .map((b) => ({
      ...ROWS[b.id],
      id: b.id,
      tokens: Math.round(b.tokens * scale),
      count: b.count,
      items: b.items.map((item) => ({ id: item.id, label: redact(item.label), tokens: Math.round(item.tokens * scale) })),
    }))
    .filter((row) => row.tokens > 0)
  const rest = used - rows.reduce((n, row) => n + row.tokens, 0)
  if (rest > Math.max(20, used * 0.005)) rows.push({ id: "uncounted", part: "other", label: "Not itemized", tokens: rest, count: 0, items: [] })
  rows.sort((a, b) => b.tokens - a.tokens)
  const requests = info.cache.session.input + info.cache.session.cacheRead + info.cache.session.cacheWrite
  return {
    used,
    limit: info.window.limit,
    trigger: info.window.compactionTrigger && info.window.limit ? info.window.compactionTrigger : undefined,
    cached: info.cache.session.cacheRead > 0 ? share(info.cache.session.cacheRead, requests) : undefined,
    measured,
    // More conversation alone than the whole request held. Setup is left out: tokenizers differ most on tool schemas.
    unsure: measured && info.buckets.reduce((n, b) => n + (ROWS[b.id]?.part === "setup" ? 0 : b.tokens), 0) > used * 1.3,
    summaries: info.compactionCount,
    providerID: info.window.model?.providerID,
    parts: ORDER.map((id) => ({ id, tokens: rows.filter((row) => row.part === id).reduce((n, row) => n + row.tokens, 0) })).filter((p) => p.tokens > 0),
    session: rows.filter((row) => row.part !== "setup"),
    setup: rows.filter((row) => row.part === "setup"),
    steps: info.steps.map((step, i) => ({
      index: i + 1,
      prompt: step.prompt,
      added: step.delta,
      cached: step.cacheRead,
      part: step.primary ? (ROWS[step.primary]?.part ?? "other") : "other",
      label: redact(step.label),
    })),
  }
}

export const total = (rows: readonly Row[]) => rows.reduce((n, row) => n + row.tokens, 0)

export type Mode = "added" | "total" | "cache"
/** One step as a bar: its height as a share of the tallest, and what it says. */
export function bars(steps: readonly Step[], mode: Mode, most = 60) {
  const shown = steps.slice(-most)
  const value = (s: Step) => (mode === "added" ? Math.max(0, s.added) : mode === "total" ? s.prompt : share(s.cached, s.prompt) * 100)
  const peak = mode === "cache" ? 100 : Math.max(1, ...shown.map(value))
  return { peak, bars: shown.map((step) => ({ step, value: value(step), height: value(step) / peak })) }
}

/**
 * The size of a session's last request and the limit it is held to, without asking the server: the newest answer's own
 * count, against the endpoint's context limit or the model's window when that is smaller.
 */
export function lastRequest(messages: readonly unknown[], limitOf: (model: { providerID: string; id: string }) => number | undefined) {
  type Message = { type: string; model?: { providerID: string; id: string }; tokens?: { input: number; cache?: { read: number; write: number } } }
  const last = (messages as readonly Message[]).findLast((m) => m.type === "assistant" && m.tokens && m.tokens.input + (m.tokens.cache?.read ?? 0) + (m.tokens.cache?.write ?? 0) > 0)
  if (!last?.tokens || !last.model) return undefined
  const used = last.tokens.input + (last.tokens.cache?.read ?? 0) + (last.tokens.cache?.write ?? 0)
  const limit = limitOf(last.model)
  return { used, limit, share: limit ? Math.min(1, used / limit) : undefined }
}

/** The raw index as a file or on screen, without the secrets clank recognises. */
export const rawJSON = (raw: SessionContextUsageRawInfo) =>
  JSON.stringify(raw, (_key, value) => (typeof value === "string" ? redact(value) : value), 2)
