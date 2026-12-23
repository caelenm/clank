import { expect, test } from "bun:test"
import { compactionNote, compactionText, limitHint, limitProblem, paused, pauseProblem, summaryMarkdown, tooSmall, work } from "./context"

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
  expect(compactionText({ status: "running", reason: "auto" }, name)).toBe("This conversation reached its limit. Summarizing it, which can take a minute…")
  expect(compactionText({ status: "running", reason: "manual" }, name)).toBe("Summarizing it, which can take a minute…")
  expect(compactionText({ status: "failed", error: { type: "compaction.interrupted", message: "Compaction was interrupted" } }, name)).toBe("Summary stopped")
  expect(compactionText({ status: "completed", model }, name)).toBe("Conversation summarized by QWEN")
  expect(compactionText({ status: "completed", model, metadata: { clankTrimmed: true } }, name)).toBe("Older steps were cut to a list")
  expect(compactionText({ status: "failed", error: { message: "no key" } }, name)).toBe("Couldn't summarize the conversation: no key")
  expect(compactionNote({ status: "completed", metadata: { clankNote: "The summarizer failed" } })).toBe("The summarizer failed")
  expect(compactionNote({ status: "completed" })).toBeUndefined()
})

test("the user's own messages show as quotes", () => {
  expect(summaryMarkdown("## Objective\n- x\n\n<user-message>\nOne\ntwo\n</user-message>\n<user-message>\nThree\n</user-message>")).toBe("## Objective\n- x\n\n\n> One\n> two\n\n\n> Three\n")
})

test("a limit is checked where it is typed", () => {
  for (const ok of [16000, 64000, 1000000]) expect(limitProblem(ok)).toBeUndefined()
  for (const bad of [0, 5000, 1000001, 64000.5, NaN]) expect(limitProblem(bad)).toContain("16,000 to 1,000,000")
  for (const ok of [0, 10, 1000]) expect(pauseProblem(ok)).toBeUndefined()
  for (const bad of [5, 1001, -1, 10.5, NaN]) expect(pauseProblem(bad)).toContain("0 to never stop")
})

test("the hint says which limit applies to which model", () => {
  const big = { id: "a", name: "DeepSeek", context: 128000 }
  const small = { id: "q", name: "Qwen", context: 32768 }
  expect(limitHint(64000, [big])).toBe("Lower costs less per step. Higher forgets less.")
  expect(limitHint(64000, [small])).toBe("Qwen holds 32.8k, so that is its limit.")
  expect(limitHint(64000, [big, small])).toBe("Qwen holds 32.8k, so that is its limit. Lower costs less per step. Higher forgets less.")
  expect(limitHint(64000, [small, { id: "b", context: 8000 }, { id: "c", context: 8000 }])).toBe("Qwen, b and 1 more hold less, so their own size is the limit.")
  expect(limitHint(64000, [{ id: "x" }])).toContain("x doesn't say how much it holds, so 32k is used.")
  expect(limitHint(16000, [{ id: "x" }])).toBe("Lower costs less per step. Higher forgets less.")
  expect(limitHint(64000, [])).toBe("Lower costs less per step. Higher forgets less.")
})

test("a summarizer that can't hold the conversation is caught, with the limit that would fit", () => {
  const chat = [{ id: "a", context: 128000 }]
  expect(tooSmall(64000, chat, { id: "q", context: 32768 })).toEqual({ holds: 32768, fits: 29000 })
  expect(tooSmall(29000, chat, { id: "q", context: 32768 })).toBeUndefined()
  expect(tooSmall(64000, chat, { id: "q", context: 8192 })).toEqual({ holds: 8192, fits: undefined })
  expect(tooSmall(64000, [{ id: "a", context: 20000 }], { id: "q", context: 32768 })).toBeUndefined()
  expect(tooSmall(64000, chat, { id: "q" })).toBeUndefined()
  expect(tooSmall(64000, chat, undefined)).toBeUndefined()
})
