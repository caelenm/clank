import { expect, test } from "bun:test"
import { breakdownLine, breakdownParts } from "./breakdown"

const messages = { conversation: 100, reasoning: 0, toolResults: 900 }

test("fixed text is shown by its parts, and the parts add up", () => {
  const b = { fixed: 1000, system: 400, tools: 500, skills: 100, mcp: 0, ...messages }
  expect(breakdownParts(b).map((p) => p.label)).toEqual(["System", "Tool definitions", "Skills", "Conversation", "Earlier reasoning", "Tool results"])
  expect(breakdownParts(b).reduce((n, p) => n + p.tokens, 0)).toBe(2000)
  expect(breakdownLine(b)).toBe("400 system · 500 tools · 100 skills · 0 MCP · 1k messages")
})

test("records from before the split keep their fixed text", () => {
  expect(breakdownParts({ fixed: 1000, ...messages })[0]).toMatchObject({ label: "Fixed text", tokens: 1000 })
  expect(breakdownLine({ fixed: 1000, ...messages })).toBe("1k fixed · 1k messages")
  const mixed = breakdownParts({ fixed: 1500, system: 400, tools: 500, skills: 100, mcp: 0, ...messages })
  expect(mixed.find((p) => p.label === "Fixed text")?.tokens).toBe(500)
})
