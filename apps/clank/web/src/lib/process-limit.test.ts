import { expect, test } from "bun:test"
import { hitLimit, leftoverText, usedText } from "./process-limit"

test("a command that hit the limit, on its own or in a script's JSON", () => {
  const note = "[clank: the server is out of processes. Parts of this command could not start]"
  expect(hitLimit(note)).toBe(true)
  expect(hitLimit(JSON.stringify({ output: `${note}\n` }))).toBe(true)
  expect(hitLimit("Resource temporarily unavailable")).toBe(false)
})

test("how many are in use, and what chats left", () => {
  expect(usedText({ known: false, leftovers: [] })).toBeUndefined()
  expect(usedText({ known: true, used: 403, max: 2048, leftovers: [] })).toBe("403 of 2,048 in use")
  expect(usedText({ known: true, used: 12, leftovers: [] })).toBe("12 in use")
  expect(leftoverText({ known: true, used: 1, leftovers: [] })).toBeUndefined()
  expect(leftoverText({ known: true, used: 9, leftovers: [{ session: "ses_a", processes: 1, threads: 3, names: ["node"] }] })).toBe("1 process left running by 1 chat: node")
  expect(
    leftoverText({ known: true, used: 9, leftovers: [{ session: "ses_a", processes: 8, threads: 90, names: ["chrome", "node"] }, { session: "ses_b", processes: 4, threads: 4, names: ["node"] }] }),
  ).toBe("12 processes left running by 2 chats: chrome, node")
})
