// Pure helpers: the cost line's numbers and wording, tool-row labels, small formatting.
// No Solid, no DOM, so `bun test` covers them directly.
import { redact } from "./redact"

// ---------------------------------------------------------------------------------------------
// Cost

export type CostSource = "reported" | "rates" | "none"
type Tokens = { input: number; output: number; reasoning: number; cache: { read: number; write: number } }
type Msg = {
  type: string
  id: string
  time: { created: number; completed?: number }
  cost?: number
  costSource?: CostSource
  tokens?: Tokens
}
type Child = { id: string; parentID?: string; cost: number; tokens: Tokens; time: { created: number } }

export type TurnCost = {
  cost: number
  source: "reported" | "rates" | "mixed" | "none"
  calls: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  /** The turn's last message is an idle marker: the agent has finished. */
  complete: boolean
}

const zeroTokens = (): Tokens => ({ input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } })

/**
 * Cost of each user turn, oldest first: every model call between a user message and the next one
 * (tool-loop steps and compactions included), plus subagent sessions started during the turn.
 */
export function turnCosts(messages: readonly Msg[], children: readonly Child[] = []): TurnCost[] {
  const turns: { start: number; end: number; msgs: Msg[]; complete: boolean }[] = []
  for (const m of messages) {
    if (m.type === "user") {
      turns.push({ start: m.time.created, end: Infinity, msgs: [], complete: false })
      continue
    }
    const turn = turns.at(-1)
    if (!turn) continue
    if (m.type === "idle") {
      turn.complete = true
      continue
    }
    if (m.type === "assistant" || m.type === "compaction") turn.msgs.push(m)
  }
  for (let i = 0; i < turns.length; i++) turns[i].end = turns[i + 1]?.start ?? Infinity
  return turns.map((turn) => {
    const sources = new Set<CostSource>()
    let cost = 0
    let calls = 0
    const t = zeroTokens()
    const add = (tokens: Tokens | undefined) => {
      if (!tokens) return
      t.input += tokens.input
      t.output += tokens.output + tokens.reasoning
      t.cache.read += tokens.cache.read
      t.cache.write += tokens.cache.write
    }
    for (const m of turn.msgs) {
      if (m.cost === undefined && !m.tokens) continue
      calls++
      cost += m.cost ?? 0
      sources.add(m.costSource ?? ((m.cost ?? 0) > 0 ? "rates" : "none"))
      add(m.tokens)
    }
    for (const c of children) {
      if (c.time.created < turn.start || c.time.created >= turn.end) continue
      cost += c.cost
      add(c.tokens)
      if (c.cost > 0) sources.add("rates")
    }
    const priced = [...sources].filter((s) => s !== "none")
    const source: TurnCost["source"] =
      priced.length === 0 ? "none" : priced.length === 1 ? (priced[0] as "reported" | "rates") : "mixed"
    return {
      cost,
      source,
      calls,
      input: t.input + t.cache.read + t.cache.write,
      output: t.output,
      cacheRead: t.cache.read,
      cacheWrite: t.cache.write,
      complete: turn.complete,
    }
  })
}

/** The figure the cost line shows: the last completed turn, and whether a newer turn is still running. */
export function lastResponse(messages: readonly Msg[], children: readonly Child[] = [], running = false) {
  const turns = turnCosts(messages, children)
  const done = turns.filter((t) => t.complete)
  const last = done.at(-1)
  if (!last) return undefined
  const newest = turns.at(-1)
  return { turn: last, stale: running || (newest !== undefined && !newest.complete) }
}

/** $0.37 at a cent or more; two significant figures below that ($0.0042); $0.00 for zero. */
export function formatCost(value: number) {
  if (!Number.isFinite(value) || value <= 0) return "$0.00"
  if (value >= 0.01) return `$${value.toFixed(2)}`
  const digits = Math.min(12, 1 - Math.floor(Math.log10(value)))
  return `$${Number(value.toPrecision(2)).toFixed(digits)}`
}

export function formatTokens(n: number) {
  if (n < 1000) return String(Math.round(n))
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : n < 100_000 ? 1 : 0).replace(/\.0$/, "")}k`
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`
}

export function costLine(turn: TurnCost) {
  if (turn.source === "none") return `${formatTokens(turn.input)} in · ${formatTokens(turn.output)} out · last response`
  return `${formatCost(turn.cost)} · last response`
}

export const sourceLabel = (s: TurnCost["source"]) =>
  s === "reported" ? "reported by endpoint" : s === "rates" ? "from your rates" : s === "mixed" ? "endpoint and your rates" : "no cost data"

// ---------------------------------------------------------------------------------------------
// Tool rows

export type ToolLabel = { verb: string; target: string; kind: string }

const str = (v: unknown) => (typeof v === "string" ? v : v === undefined ? "" : JSON.stringify(v))
const firstLine = (s: string) => s.split("\n").find((l) => l.trim()) ?? ""

/** The one-line label on a collapsed row: the first thing a token pasted into a command shows up in. */
export function toolLabel(tool: string, input: Record<string, unknown> | undefined): ToolLabel {
  const label = rawToolLabel(tool, input)
  return { ...label, target: redact(label.target) }
}

/** "lines 1360–1519" of a read that asked for a part. */
function readRange(i: Record<string, unknown>) {
  const offset = Number(i.offset) || 0
  const limit = Number(i.limit) || 0
  if (offset < 0) return `last ${-offset} lines`
  if (limit) return offset > 1 ? `lines ${offset}–${offset + limit - 1}` : `first ${limit} lines`
  return offset > 1 ? `from line ${offset}` : ""
}

/**
 * A command's line on its row. One that writes a file from its own text (cat > x <<'EOF') says which, how long, and what
 * it runs then: ten of those in a row otherwise look the same.
 */
function commandLine(command: string) {
  const lines = command.split("\n")
  const at = lines.findIndex((l) => l.trim())
  const doc = /(?:^|[\s;&|(])cat\s*(?:>>?\s*(\S+)\s*<<-?\s*(["']?)(\w+)\2|<<-?\s*(["']?)(\w+)\4\s*>>?\s*(\S+))/.exec(lines[at] ?? "")
  if (!doc) return firstLine(command)
  const file = doc[1] ?? doc[6]
  const end = lines.findIndex((l, i) => i > at && l.trim() === (doc[3] ?? doc[5]))
  const size = (end < 0 ? lines.length : end) - at - 1
  const next = end < 0 ? "" : firstLine(lines.slice(end + 1).join("\n")).trim()
  return `cat > ${file} (${size} line${size === 1 ? "" : "s"})${next ? `, then ${next}` : ""}`
}

function rawToolLabel(tool: string, input: Record<string, unknown> | undefined): ToolLabel {
  const i = input ?? {}
  const name = tool.split(".").at(-1) ?? tool
  switch (name) {
    case "shell":
    case "bash":
      return { verb: "Bash", target: commandLine(str(i.command)), kind: "shell" }
    case "read":
      return { verb: "Read", target: [str(i.path ?? i.filePath), readRange(i)].filter(Boolean).join(", "), kind: "read" }
    case "edit":
    case "patch":
    case "apply_patch":
      return { verb: "Edit", target: str(i.path ?? i.filePath ?? ""), kind: "edit" }
    case "write":
      return { verb: "Write", target: str(i.path ?? i.filePath), kind: "edit" }
    case "grep":
      return { verb: "Search", target: str(i.pattern ?? i.query), kind: "search" }
    case "glob":
      return { verb: "Find", target: str(i.pattern), kind: "search" }
    case "webfetch":
    case "fetch":
      return { verb: "Fetch", target: str(i.url), kind: "web" }
    case "websearch":
      return { verb: "Web search", target: str(i.query), kind: "web" }
    case "todowrite":
      return { verb: "Update todos", target: "", kind: "todo" }
    case "question":
      return { verb: "Question", target: str((i.questions as { header?: string }[] | undefined)?.[0]?.header ?? ""), kind: "question" }
    case "skill":
      return { verb: "Skill", target: str(i.id), kind: "skill" }
    case "subagent":
    case "task":
      return { verb: "Subagent", target: str(i.description ?? i.agent), kind: "subagent" }
    case "share_file":
    case "clank_share_file":
      return { verb: "Share", target: str(i.path), kind: "share" }
    case "remember":
    case "clank_remember":
      return { verb: "Remember", target: str(i.text), kind: "memory" }
    case "execute":
      return { verb: "Run script", target: firstLine(str(i.code)), kind: "execute" }
    default: {
      const pretty = name.replace(/[_-]+/g, " ").replace(/^\w/, (c) => c.toUpperCase())
      const first = Object.values(i).find((v) => typeof v === "string") as string | undefined
      return { verb: pretty, target: first ? firstLine(first) : "", kind: "other" }
    }
  }
}

/** Keeps the first `limit` lines; says how many were cut. */
export function clip(text: string, limit = 30) {
  const lines = text.split("\n")
  if (lines.length <= limit) return { text, hidden: 0 }
  return { text: lines.slice(0, limit).join("\n"), hidden: lines.length - limit }
}

// ---------------------------------------------------------------------------------------------
// Diffs

export type DiffLine = { kind: "add" | "del" | "ctx" | "hunk"; text: string; old?: number; new?: number }

export function parsePatch(patch: string): DiffLine[] {
  const out: DiffLine[] = []
  let o = 0
  let n = 0
  for (const line of patch.split("\n")) {
    if (line.startsWith("Index:") || line.startsWith("===") || line.startsWith("---") || line.startsWith("+++")) continue
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line)
    if (hunk) {
      o = Number(hunk[1])
      n = Number(hunk[2])
      out.push({ kind: "hunk", text: line })
    } else if (line.startsWith("+")) out.push({ kind: "add", text: line.slice(1), new: n++ })
    else if (line.startsWith("-")) out.push({ kind: "del", text: line.slice(1), old: o++ })
    else if (line.startsWith(" ")) out.push({ kind: "ctx", text: line.slice(1), old: o++, new: n++ })
    else if (line.startsWith("\\")) continue
  }
  return out
}

// ---------------------------------------------------------------------------------------------
// Misc

export function relativeTime(ms: number, now = Date.now()) {
  const s = Math.round((now - ms) / 1000)
  if (s < 60) return "now"
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h`
  if (s < 86400 * 7) return `${Math.floor(s / 86400)}d`
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" })
}

/** Where clank puts each Code session's git worktree: <root>/.worktrees/<repo's path>/<name>. */
export const WORKTREES = ".worktrees"

/** A session's worktree folder → the repo it belongs to (any other folder is returned as is). */
export function repoDir(dir: string | undefined, root = "/workspace") {
  const prefix = `${root}/${WORKTREES}/`
  if (!dir || !dir.startsWith(prefix)) return dir
  const rest = dir.slice(prefix.length).split("/").filter(Boolean)
  return rest.length >= 2 ? `${root}/${rest.slice(0, -1).join("/")}` : dir
}

/** The worktree's own name, when `dir` is a session worktree. */
export function worktreeName(dir: string | undefined, root = "/workspace") {
  return dir && repoDir(dir, root) !== dir ? dir.split("/").filter(Boolean).at(-1) : undefined
}

export function repoName(dir: string | undefined, root = "/workspace") {
  dir = repoDir(dir, root)
  if (!dir || dir === root || dir === root + "/") return "No repo"
  if (!dir.startsWith(root + "/")) return dir.split("/").filter(Boolean).slice(-2).join("/")
  return dir.slice(root.length + 1).replace(/^local\//, "")
}

export function slug(text: string, max = 40) {
  const s = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "")
  return s || "session"
}

export function greeting(date = new Date()) {
  const h = date.getHours()
  return h < 5 ? "Evening" : h < 12 ? "Morning" : h < 18 ? "Afternoon" : "Evening"
}
