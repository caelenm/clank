import { expect, test } from "bun:test"
import { asFile, indentOf, lineEnding, smallestChange } from "./change"
import { commentText } from "./comment-text"
import { wordsIn } from "./words"

test("a file that changed on disk: only what differs is replaced", () => {
  const apply = (a: string, b: string) => {
    const c = smallestChange(a, b)
    return c ? a.slice(0, c.from) + c.insert + a.slice(c.to) : a
  }
  for (const [a, b] of [["abc", "abXc"], ["", "x"], ["x", ""], ["aaa", "aa"], ["aa", "aaa"], ["one\ntwo\nthree", "one\n2\nthree"], ["abab", "ab"]]) expect(apply(a, b)).toBe(b)
  expect(smallestChange("same", "same")).toBeUndefined()
  expect(smallestChange("one\ntwo\nthree", "one\n2\nthree")).toEqual({ from: 4, to: 7, insert: "2" })
})

test("line endings and indents are the file's own", () => {
  expect(["a\r\nb\r\n", "a\nb", "a\r\nb\n", "\n\r\n", "", "a\rb"].map(lineEnding)).toEqual(["\r\n", "\n", "mixed", "mixed", "\n", "mixed"])
  for (const text of ["a\r\nb\r\n", "\r\n\r\n", "a\nb"]) expect(asFile(text.replace(/\r\n/g, "\n"), lineEnding(text))).toBe(text)
  expect(asFile("a\r\nb\nc\rd", "mixed")).toBe("a\r\nb\nc\rd")
  expect(indentOf("a {\n\tb {\n\t\tc")).toBe("\t")
  expect(indentOf("def a:\n    if b:\n        c\n    d")).toBe("    ")
  expect(indentOf("a:\n  b:\n    c: 1\n  d: 2")).toBe("  ")
  expect(indentOf("plain")).toBe("  ")
})

test("a comment names the file and lines, quotes them, and masks secrets", () => {
  expect(commentText({ path: "src/a.ts", from: 3, to: 3, code: "let a", note: " why? " })).toBe("`src/a.ts` line 3:\n```ts\nlet a\n```\nwhy?")
  const text = commentText({ path: "README.md", from: 1, to: 60, code: ["```", "ghp_abcdefghijklmnopqrstuvwxyz0123456789", ...Array(58).fill("x")].join("\n"), note: "n", unsaved: true })
  expect(text).toStartWith("`README.md` lines 1-60 (with changes I haven't saved):\n````md\n```\nghp_[redacted]\n")
  expect(text).toContain("… 20 more lines\n````\nn")
})

test("words: nearest first, from the other files too, without the one being typed", () => {
  const text = "alpha beta gamma\nalp"
  expect(wordsIn([text, "delta alpha"], text.length, "alp")).toEqual(["gamma", "beta", "alpha", "delta"])
  expect(wordsIn(["naïve-mode x1 ab"], 14, "")).toEqual(["naïve-mode"])
})
