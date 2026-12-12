import { expect, test } from "bun:test"
import { pollVisible } from "./poll"

test("hidden tabs suspend timers, resume once and detach listeners on cleanup", () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document")
  const page = Object.assign(new EventTarget(), { hidden: true })
  Object.defineProperty(globalThis, "document", { configurable: true, value: page })
  let calls = 0
  const stop = pollVisible(() => ++calls, 10000)
  try {
    expect(calls).toBe(0)
    page.hidden = false
    page.dispatchEvent(new Event("visibilitychange"))
    expect(calls).toBe(1)
    page.hidden = true
    page.dispatchEvent(new Event("visibilitychange"))
    expect(calls).toBe(1)
    stop()
    page.hidden = false
    page.dispatchEvent(new Event("visibilitychange"))
    expect(calls).toBe(1)
  } finally {
    stop()
    if (previous) Object.defineProperty(globalThis, "document", previous)
    else Reflect.deleteProperty(globalThis, "document")
  }
})
