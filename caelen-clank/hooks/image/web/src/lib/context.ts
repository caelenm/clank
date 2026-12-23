// Long conversations in the chat: the line where one was summarized, and the pause after many steps.
// What decides both is in the gateway's context.mjs and the server's patches/0008.

type Tokens = { input: number; output: number; cache?: { read: number; write: number } }
type Row = { id: string; type: string; tokens?: Tokens; content?: { type: string; text?: string }[] }
type Compaction = {
  status: "running" | "completed" | "failed"
  reason?: "auto" | "manual"
  model?: { providerID: string; id: string }
  summary?: string
  error?: { message?: string }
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
  if (c.status === "running") return "Summarizing the conversation so far…"
  if (c.status === "failed") return `Couldn't summarize the conversation${c.error?.message ? `: ${c.error.message}` : ""}`
  if (c.metadata?.clankTrimmed) return "Older steps were cut to a list"
  return `Conversation summarized${c.model ? ` by ${name(c.model)}` : ""}`
}

export const compactionNote = (c: Compaction) => (typeof c.metadata?.clankNote === "string" ? c.metadata.clankNote : undefined)

/** A summary for reading: the user's messages, which the model gets in tags (patches/0008), as quotes. */
export const summaryMarkdown = (summary: string) =>
  summary.replace(/<user-message>\n?([\s\S]*?)\n?<\/user-message>/g, (_, text: string) => `\n${text.split("\n").map((line) => `> ${line}`).join("\n")}\n`)
