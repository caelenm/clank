import { expect, test } from "bun:test"
import { compactionNote, compactionText, paused, summaryMarkdown, work } from "./context"

const user = { id: "u", type: "user" }
const step = (text = "", tool = true) => ({
  id: "a",
  type: "assistant",
  tokens: { input: 100, output: 5, cache: { read: 900, write: 0 } },
  content: [...(text ? [{ type: "text", text }] : []), ...(tool ? [{ type: "tool" }] : [])],
})

test("work counts the steps and input since the last user message", () => {
  expect(work([user, step(), user, step(), { id: "c", type: "compaction" }, step()])).toEqual({ steps: 2, input: 2000, cached: 1800 })
  expect(work([])).toEqual({ steps: 0, input: 0, cached: 0 })
})

test("a pause is known by its first line, or by the count when the model words it differently", () => {
  expect(paused([user, step("**Paused after 100 steps.** Reply *continue* to go on.", false)], 0)).toBe(true)
  expect(paused([user, step(), step(), step("I stopped here.", false)], 3)).toBe(true)
  expect(paused([user, step(), step("All done.", false)], 3)).toBe(false)
  expect(paused([user, step(), step(), step("Next, the tests.")], 3)).toBe(false)
  // Answered: the card goes.
  expect(paused([user, step("Paused after 100 steps.", false), user], 100)).toBe(false)
})

test("the summary line names the model, and says when something else happened", () => {
  const name = (m: { id: string }) => m.id.toUpperCase()
  const model = { providerID: "clank", id: "qwen" }
  expect(compactionText({ status: "running" }, name)).toContain("Summarizing")
  expect(compactionText({ status: "completed", model }, name)).toBe("Conversation summarized by QWEN")
  expect(compactionText({ status: "completed", model, metadata: { clankTrimmed: true } }, name)).toBe("Older steps were cut to a list")
  expect(compactionText({ status: "failed", error: { message: "no key" } }, name)).toBe("Couldn't summarize the conversation: no key")
  expect(compactionNote({ status: "completed", metadata: { clankNote: "The summarizer failed" } })).toBe("The summarizer failed")
  expect(compactionNote({ status: "completed" })).toBeUndefined()
})

test("the user's own messages show as quotes", () => {
  expect(summaryMarkdown("## Objective\n- x\n\n<user-message>\nOne\ntwo\n</user-message>\n<user-message>\nThree\n</user-message>")).toBe("## Objective\n- x\n\n\n> One\n> two\n\n\n> Three\n")
})
