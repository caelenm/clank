import { expect, test } from "bun:test"
import { pictureLabel, scaledSize } from "./images"

test("a big photo is made smaller in the same shape, a small one is left alone", () => {
  expect(scaledSize(4032, 3024)).toEqual({ width: 2048, height: 1536, same: false })
  expect(scaledSize(3024, 4032)).toEqual({ width: 1536, height: 2048, same: false })
  expect(scaledSize(800, 600)).toEqual({ width: 800, height: 600, same: true })
  expect(scaledSize(100_000, 10)).toEqual({ width: 2048, height: 1, same: false })
})

test("a picture is named by its prompt, or its file", () => {
  expect(pictureLabel({ name: "a.png", prompt: "a\n red  fox" })).toBe("a red fox")
  expect(pictureLabel({ name: "a.png" })).toBe("a.png")
})
