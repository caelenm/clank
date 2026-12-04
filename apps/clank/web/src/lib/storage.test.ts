import { expect, test } from "bun:test"
import { TOP, bytesOf, topBySize } from "./storage"

const o = (id: string, size: number) => ({ id, size })
const list = [o("cache:pip", 50), o("pack:android", 900), o("cache:uv", 500), o("library:python", 400)]

test("topBySize shows the biggest first, and only k of them", () => {
  expect(topBySize(list, 2).map((x) => x.id)).toEqual(["pack:android", "cache:uv"])
  expect(topBySize(list).map((x) => x.id)).toEqual(["pack:android", "cache:uv", "library:python", "cache:pip"])
  expect(topBySize(list, 0)).toEqual([])
  expect(TOP).toBe(10)
})

test("topBySize leaves the list it was given alone", () => {
  const given = [o("a", 1), o("b", 2)]
  topBySize(given, 1)
  expect(given.map((x) => x.id)).toEqual(["a", "b"])
})

test("bytesOf adds up only what is selected", () => {
  expect(bytesOf(list, ["cache:pip", "cache:uv"])).toBe(550)
  expect(bytesOf(list, new Set(["pack:android"]))).toBe(900)
  expect(bytesOf(list, [])).toBe(0)
  expect(bytesOf(list, ["cache:gone"])).toBe(0)
})
