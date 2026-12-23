import type { InputBreakdown } from "./api"
import { formatTokens } from "./format"

export type BreakdownPart = { label: string; color: string; hint: string; tokens: number }

const FIXED: { key: "system" | "tools" | "skills" | "mcp"; label: string; color: string; hint: string }[] = [
  { key: "system", label: "System", color: "var(--text-muted)", hint: "System prompt and instruction files, sent with every step" },
  { key: "tools", label: "Tool definitions", color: "#2f9e9e", hint: "Built-in tools and clank's own, sent with every step" },
  { key: "skills", label: "Skills", color: "var(--self-hosted)", hint: "The list of skills, sent with every step" },
  { key: "mcp", label: "MCP", color: "#9a7be0", hint: "MCP servers' tools and notes, sent with every step" },
]

/** The parts of an input breakdown, in the order they are drawn. */
export function breakdownParts(b: InputBreakdown): BreakdownPart[] {
  const split = FIXED.map(({ key, ...part }) => ({ ...part, tokens: b[key] ?? 0 }))
  // This week's total can start before the split was recorded: what isn't covered is shown as it was.
  const rest = b.fixed - split.reduce((n, p) => n + p.tokens, 0)
  return [
    ...split.filter((p) => p.tokens > 0),
    ...(rest > 0 ? [{ label: "Fixed text", color: "var(--border-input)", hint: "System prompt and tools, from before clank told them apart", tokens: rest }] : []),
    { label: "Conversation", color: "var(--clank-blue)", hint: "Your messages and the agent's own words and tool calls", tokens: b.conversation },
    { label: "Earlier reasoning", color: "var(--remote)", hint: "Reasoning from earlier steps sent back", tokens: b.reasoning },
    { label: "Tool results", color: "var(--accent)", hint: "What file reads, searches and commands returned", tokens: b.toolResults },
  ]
}

/** One line for the composer: "2.1k system · 5k tools · 1k skills · 800 MCP · 12k messages". */
export function breakdownLine(b: InputBreakdown): string {
  const messages = `${formatTokens(b.conversation + b.reasoning + b.toolResults)} messages`
  if (b.system === undefined) return `${formatTokens(b.fixed)} fixed · ${messages}`
  return `${formatTokens(b.system)} system · ${formatTokens(b.tools ?? 0)} tools · ${formatTokens(b.skills ?? 0)} skills · ${formatTokens(b.mcp ?? 0)} MCP · ${messages}`
}
