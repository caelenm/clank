import { expect, test } from "bun:test"
import { speechChunks, speechText } from "./speech-text"

test("code blocks are omitted, inline code is kept", () => {
  const md = "Run this:\n\n```bash\nnpm test\nnpm run build\n```\n\nThen call `build()` again."
  expect(speechText(md)).toBe("Run this: Code block omitted. Then call build() again.")
})

test("an unclosed fence (still streaming) is omitted too", () => {
  expect(speechText("Here:\n```js\nconst a = 1")).toBe("Here: Code block omitted.")
})

test("links keep their text, markup goes, headings and list items become sentences", () => {
  const md = "# Results\n\n- **Fast**: see [the docs](https://example.com/docs)\n- _Small_ ~~big~~\n\n> quoted line"
  expect(speechText(md)).toBe("Results. Fast: see the docs. Small big. quoted line.")
})

test("snake_case names survive", () => {
  expect(speechText("Call share_file_now or __init__ with *care*")).toBe("Call share_file_now or init with care.")
})

test("bare URLs are read as their host; tables as lists", () => {
  expect(speechText("Go to https://github.com/acme/app/pulls now")).toBe("Go to github.com now.")
  expect(speechText("| a | b |\n|---|---|\n| 1 | 2 |")).toBe("a, b. 1, 2.")
})

test("chunks stay under the limit and keep sentences whole when they can", () => {
  const text = Array.from({ length: 30 }, (_, i) => `Sentence number ${i} is here.`).join(" ")
  const chunks = speechChunks(text, 120)
  expect(chunks.every((c) => c.length <= 120)).toBe(true)
  expect(chunks.join(" ")).toBe(text)
  expect(chunks[0].endsWith(".")).toBe(true)
})

test("dots inside names and numbers don't end a sentence", () => {
  expect(speechChunks("Shared report-10.pdf with you. Version 1.2 is out!", 30)).toEqual(["Shared report-10.pdf with you.", "Version 1.2 is out!"])
})

test("an overlong sentence is broken at commas, then spaces", () => {
  const long = "word ".repeat(200).trim() + "."
  const chunks = speechChunks(long, 100)
  expect(chunks.every((c) => c.length <= 100)).toBe(true)
  expect(chunks.join(" ").replace(/\s+/g, " ")).toBe(long)
  expect(speechChunks("")).toEqual([])
})
