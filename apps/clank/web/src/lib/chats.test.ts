import { expect, test } from "bun:test"
import { counted, deletedText, deleteWarning } from "./chats"

test("says how many of what", () => {
  expect(counted("all", { chat: 12, code: 1 })).toBe("12 chats and 1 Code session")
  expect(counted("chat", { chat: 1, code: 9 })).toBe("1 chat")
  expect(counted("code", { chat: 4, code: 1200 })).toBe("1,200 Code sessions")
  expect(counted("all", { chat: 0, code: 2 })).toBe("2 Code sessions")
  expect(counted("chat", { chat: 0, code: 2 })).toBe("")
})

test("the warning mentions worktrees only where there are any", () => {
  expect(deleteWarning("chat")).not.toContain("worktree")
  expect(deleteWarning("all")).toContain("worktree")
})

test("says what was left behind, and why", () => {
  const left = { chat: 0, code: 0 }
  expect(deletedText({ deleted: ["a", "b"], failed: [], kept: [], left })).toBe("Deleted 2")
  expect(deletedText({ deleted: ["a"], failed: [{ id: "b", error: "busy" }], kept: [{ name: "x", reason: "" }], left })).toBe(
    "Deleted 1, 1 couldn't be deleted (busy), kept 1 worktree with unsaved work, listed in Storage below",
  )
})
