import { expect, test } from "bun:test"
import { enqueue, keyAction, modifiers, pagePoint, showsServer, type PreviewAction } from "./preview"

const key = (key: string, extra: Record<string, unknown> = {}) => ({ key, code: "", keyCode: 65, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, ...extra })

test("keys: characters carry text, shortcuts don't, and the browser keeps its own", () => {
  expect(keyAction("down", key("a"))).toMatchObject({ t: "key", key: "a", text: "a", mods: 0 })
  expect(keyAction("up", key("a"))).not.toHaveProperty("text")
  expect(keyAction("down", key("Enter"))).toMatchObject({ text: "\r" })
  expect(keyAction("down", key("ArrowDown"))).not.toHaveProperty("text")
  expect(keyAction("down", key("a", { ctrlKey: true }))).toEqual({ t: "key", type: "down", key: "a", code: "", keyCode: 65, mods: 2 })
  expect(keyAction("down", key("v", { ctrlKey: true }))).toBeUndefined()
  expect(keyAction("down", key("F12"))).toBeUndefined()
  expect(keyAction("down", key("Unidentified"))).toBeUndefined()
  expect(keyAction("down", key("a", { keyCode: 229 }))).toBeUndefined()
})

test("keys: a Mac's ⌘ and Option, and AltGr", () => {
  expect(modifiers(key("a", { metaKey: true }), true)).toBe(2)
  expect(modifiers(key("a", { metaKey: true }))).toBe(4)
  expect(keyAction("down", key("å", { altKey: true }), true)).toMatchObject({ text: "å", mods: 0 })
  expect(keyAction("down", key("€", { altKey: true, ctrlKey: true, getModifierState: (k: string) => k === "AltGraph" }))).toMatchObject({ text: "€", mods: 0 })
})

test("points: scaled to the page and kept on it", () => {
  const picture = { left: 100, top: 50, width: 400, height: 200 }
  expect(pagePoint({ clientX: 300, clientY: 150 }, picture, { width: 800, height: 400 })).toEqual({ x: 400, y: 200 })
  expect(pagePoint({ clientX: 0, clientY: 900 }, picture, { width: 800, height: 400 })).toEqual({ x: 0, y: 400 })
  expect(pagePoint({ clientX: 0, clientY: 0 }, { ...picture, width: 0, height: 0 }, { width: 800, height: 400 })).toEqual({ x: 0, y: 0 })
})

test("queue: moves and wheel turns merge, presses keep their place", () => {
  const move = (x: number): PreviewAction => ({ t: "mouse", type: "move", x, y: 0 })
  let q: PreviewAction[] = []
  for (const a of [move(1), move(2), { t: "mouse", type: "down", x: 2, y: 0 } as const, move(3), { t: "wheel", x: 0, y: 0, dx: 0, dy: 5 } as const, { t: "wheel", x: 0, y: 0, dx: 1, dy: 7 } as const]) q = enqueue(q, a)
  expect(q).toEqual([move(2), { t: "mouse", type: "down", x: 2, y: 0 }, move(3), { t: "wheel", x: 0, y: 0, dx: 1, dy: 12 }])
})

test("tabs: which show the project's server", () => {
  expect(showsServer("http://127.0.0.1:5173/x", [5173])).toBe(true)
  expect(showsServer("http://localhost:3000/", [5173])).toBe(false)
  expect(showsServer("https://example.com:5173/", [5173])).toBe(false)
  expect(showsServer("about:blank", [5173])).toBe(false)
})
