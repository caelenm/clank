import { expect, test } from "bun:test"
import { draftMessage, latestTodos } from "./tasks-text"

test("latestTodos: newest todowrite, direct or inside Code Mode", () => {
  const direct = { type: "tool", name: "todowrite", state: { status: "completed", input: { todos: [{ content: "a", status: "pending" }] } } }
  const viaExecute = { type: "tool", name: "execute", state: { status: "completed", input: {}, metadata: { toolCalls: [{ tool: "todowrite", input: { todos: [{ content: "b", status: "completed" }] } }] } } }
  expect(latestTodos([{ type: "assistant", content: [direct] }])?.[0].content).toBe("a")
  expect(latestTodos([{ type: "assistant", content: [direct] }, { type: "user" }, { type: "assistant", content: [viaExecute] }])?.[0].content).toBe("b")
  expect(latestTodos([{ type: "assistant", content: [{ type: "text", text: "hi" }] }])).toBeUndefined()
})

test("draftMessage: the user's list with statuses", () => {
  const text = draftMessage([{ content: "write tests", status: "completed" }, { content: "fix bug", status: "pending" }])
  expect(text).toContain("[x] write tests")
  expect(text).toContain("[ ] fix bug")
  expect(text.startsWith("Task list (edited by me")).toBe(true)
})

test("removing every task stays removed, whether or not the model writes the empty list", () => {
  const old = { type: "assistant", content: [{ type: "tool", name: "todowrite", state: { status: "completed", input: { todos: [{ content: "a", status: "pending" }] } } }] }
  const cleared = draftMessage([])
  expect(cleared).toContain("todos: []")
  // The model ignored it: the old list must not come back.
  expect(latestTodos([old, { type: "user", text: `go on\n\n${cleared}` }, { type: "assistant", content: [{ type: "text", text: "ok" }] }])).toBeUndefined()
  // A list the model writes afterwards shows again.
  expect(latestTodos([old, { type: "user", text: cleared }, old])?.[0].content).toBe("a")
})

test("approval includes per-task acceptance criteria", () => {
  const text = draftMessage([{ id: "task-1", content: "Fix the parser", status: "pending", acceptance: "All regression tests pass" }])
  expect(text).toContain("Fix the parser (Done when: All regression tests pass)")
})
