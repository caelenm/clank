import { expect, test } from "bun:test"
import { parseImageCommand, placeImages } from "./image-command"

test("/image: prompt and options; other text is not the command", () => {
  expect(parseImageCommand("/image a red fox")).toEqual({ prompt: "a red fox", n: 1 })
  expect(parseImageCommand("  /image --n 2 --size=1024x1536 a fox ")).toEqual({ prompt: "a fox", n: 2, size: "1024x1536" })
  expect(parseImageCommand("/imagine x")).toBeUndefined()
  expect(parseImageCommand("please /image x")).toBeUndefined()
})

test("generated images sit after the last message made before them", () => {
  const t = 1_765_000_000_000
  const placed = placeImages([t + 1000, t + 2000, t + 3000], [{ time: t + 500 }, { time: t + 2500 }, { time: t + 2600 }, { time: t + 9000 }])
  expect(placed.get(-1)).toEqual([{ time: t + 500 }])
  expect(placed.get(0)).toBeUndefined()
  expect(placed.get(1)).toEqual([{ time: t + 2500 }, { time: t + 2600 }])
  expect(placed.get(2)).toEqual([{ time: t + 9000 }])
  // Message times in seconds are compared as milliseconds.
  expect(placeImages([1_765_000_000], [{ time: t + 1 }]).get(0)).toEqual([{ time: t + 1 }])
})
