import { expect, test } from "bun:test"
import { pairDiffs } from "./tool-diffs"

const PATH = "/workspace/.worktrees/me/site/x/qr/index.html"
const edit = (status = "completed", path = PATH) => ({ tool: "edit", status, input: { path } })
const diff = (additions: number, file = "qr/index.html") => ({ file, additions })

test("several edits of one file: each call has its own change, once", () => {
  // As a script made them: shown before as 15, 15, 15, 12, 4.
  const files = [diff(15), diff(12), diff(4)]
  const { of, rest } = pairDiffs([edit(), edit(), edit()], files)
  expect(of.map((d) => d.map((x) => x.additions))).toEqual([[15], [12], [4]])
  expect(rest).toEqual([])
})

test("an edit that failed, and reading the same file, take no change", () => {
  const { of, rest } = pairDiffs([{ tool: "read", status: "completed", input: { path: PATH } }, edit("error"), edit()], [diff(3)])
  expect(of.map((d) => d.length)).toEqual([0, 0, 1])
  expect(rest).toEqual([])
})

test("a patch has the files it names; what no call accounts for is left over", () => {
  const patch = { tool: "tools.patch", status: "completed", input: { patchText: "*** Begin Patch\n*** Update File: a.ts\n@@\n*** Add File: lib/b.ts\n+x\n*** End Patch" } }
  const { of, rest } = pairDiffs([patch, edit("completed", "c.ts")], [diff(1, "a.ts"), diff(2, "lib/b.ts"), diff(3, "made.txt")])
  expect(of.map((d) => d.map((x) => x.file))).toEqual([["a.ts", "lib/b.ts"], []])
  expect(rest.map((x) => x.file)).toEqual(["made.txt"])
})
