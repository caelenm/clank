import { expect, test } from "bun:test"
import { costLine, formatCost, formatTokens, lastResponse, parsePatch, toolLabel, turnCosts, clip, slug, repoDir, repoName, worktreeName } from "./format"

const tokens = (input: number, output: number, read = 0) => ({ input, output, reasoning: 0, cache: { read, write: 0 } })
const user = (id: string, t: number) => ({ type: "user", id, time: { created: t } })
const idle = (id: string, t: number) => ({ type: "idle", id, time: { created: t } })
const step = (id: string, t: number, cost: number, costSource: "reported" | "rates" | "none", tk = tokens(100, 10)) => ({
  type: "assistant",
  id,
  time: { created: t },
  cost,
  costSource,
  tokens: tk,
})

test("display rules", () => {
  expect(formatCost(0.37)).toBe("$0.37")
  expect(formatCost(0.0142)).toBe("$0.01")
  expect(formatCost(0.0042)).toBe("$0.0042")
  expect(formatCost(0.00123)).toBe("$0.0012")
  expect(formatCost(0.000049)).toBe("$0.000049")
  expect(formatCost(0)).toBe("$0.00")
  expect(formatCost(12.345)).toBe("$12.35")
  expect(formatTokens(12400)).toBe("12.4k")
  expect(formatTokens(1100)).toBe("1.1k")
  expect(formatTokens(950)).toBe("950")
  expect(formatTokens(2_500_000)).toBe("2.5M")
})

test("a turn sums every model call and subagent started during it", () => {
  const messages = [
    user("u1", 1),
    step("a1", 2, 0.01, "reported"),
    idle("i1", 3),
    user("u2", 10),
    step("a2", 11, 0.002, "reported"),
    step("a3", 12, 0.003, "reported", tokens(200, 20, 50)),
    idle("i2", 20),
  ]
  const children = [{ id: "c", parentID: "s", cost: 0.004, tokens: tokens(10, 1), time: { created: 15 } }]
  const turns = turnCosts(messages, children)
  expect(turns).toHaveLength(2)
  expect(turns[1].cost).toBeCloseTo(0.009, 10)
  expect(turns[1].calls).toBe(2)
  expect(turns[1].input).toBe(100 + 200 + 50 + 10)
  expect(turns[1].source).toBe("mixed")
  expect(lastResponse(messages, children)?.turn.cost).toBeCloseTo(0.009, 10)
})

test("while a turn runs the previous one shows, marked stale", () => {
  const messages = [user("u1", 1), step("a1", 2, 0.5, "rates"), idle("i1", 3), user("u2", 10), step("a2", 11, 0.1, "rates")]
  const last = lastResponse(messages)!
  expect(last.turn.cost).toBe(0.5)
  expect(last.stale).toBe(true)
  expect(costLine(last.turn)).toBe("$0.50 · last response")
  expect(lastResponse([user("u1", 1)])).toBeUndefined()
})

test("no cost data shows token counts", () => {
  const messages = [user("u", 1), step("a", 2, 0, "none", tokens(12000, 1000, 400)), idle("i", 3)]
  expect(costLine(lastResponse(messages)!.turn)).toBe("12.4k in · 1k out · last response")
  const reportedZero = [user("u", 1), step("a", 2, 0, "reported"), idle("i", 3)]
  expect(costLine(lastResponse(reportedZero)!.turn)).toBe("$0.00 · last response")
})

test("tool labels", () => {
  expect(toolLabel("shell", { command: "npm test\nmore" })).toEqual({ verb: "Bash", target: "npm test", kind: "shell" })
  expect(toolLabel("read", { path: "src/app.ts" })).toEqual({ verb: "Read", target: "src/app.ts", kind: "read" })
  const read = (o: object) => toolLabel("read", { path: "a.ts", ...o }).target
  expect([read({ offset: 1360, limit: 160 }), read({ limit: 50 }), read({ offset: 90 }), read({ offset: -20 }), read({ offset: 1 })]).toEqual([
    "a.ts, lines 1360–1519",
    "a.ts, first 50 lines",
    "a.ts, from line 90",
    "a.ts, last 20 lines",
    "a.ts",
  ])
  const bash = (command: string) => toolLabel("shell", { command }).target
  expect(bash("cd /tmp && cat > t1.mjs <<'EOF'\nimport x\nx()\nEOF\n\nnode t1.mjs\n")).toBe("cat > t1.mjs (2 lines), then node t1.mjs")
  expect(bash("cat <<EOF >> notes.txt\none\nEOF")).toBe("cat > notes.txt (1 line)")
  expect(bash("cat > cut.txt <<'EOF'\na\nb")).toBe("cat > cut.txt (2 lines)")
  expect(bash("cat a.txt | grep b")).toBe("cat a.txt | grep b")
  expect(toolLabel("opencode.worktree_create", { name: "x" }).verb).toBe("Worktree create")
})

test("diff parsing and clipping", () => {
  const lines = parsePatch("Index: a\n===\n--- a\n+++ a\n@@ -1,2 +1,2 @@\n-old\n+new\n same\n")
  expect(lines.map((l) => l.kind)).toEqual(["hunk", "del", "add", "ctx"])
  expect(lines[3]).toMatchObject({ old: 2, new: 2 })
  expect(clip("a\nb\nc", 2)).toEqual({ text: "a\nb", hidden: 1 })
  expect(slug("Fix the Login page!")).toBe("fix-the-login-page")
})

test("a session's worktree maps back to its repo", () => {
  expect(repoDir("/workspace/.worktrees/acme/app/fix-login")).toBe("/workspace/acme/app")
  expect(repoDir("/workspace/.worktrees/local/notes/x")).toBe("/workspace/local/notes")
  expect(repoDir("/workspace/acme/app")).toBe("/workspace/acme/app")
  expect(repoDir("/workspace/.worktrees/lonely")).toBe("/workspace/.worktrees/lonely")
  expect(worktreeName("/workspace/.worktrees/acme/app/fix-login")).toBe("fix-login")
  expect(worktreeName("/workspace/acme/app")).toBeUndefined()
  expect(repoName("/workspace/.worktrees/acme/app/fix-login")).toBe("acme/app")
  expect(repoName("/workspace/.worktrees/local/notes/x")).toBe("notes")
})
