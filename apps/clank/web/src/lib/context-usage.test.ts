import { expect, test } from "bun:test"
import { bars, contextView, lastRequest, ORDER, rawJSON, total } from "./context-usage"

const bucket = (id: string, tokens: number, items: { id: string; label: string; tokens: number }[] = []) => ({ id, tokens, count: items.length || 1, items: items.map((i) => ({ ...i, chars: 1 })) })
const step = (prompt: number, delta: number, cacheRead: number, primary?: string) => ({ seq: 1, messageID: "m", prompt, input: prompt - cacheRead, output: 1, reasoning: 0, cacheRead, cacheWrite: 0, delta, primary, label: "app.ts" })
const info = (over: Record<string, unknown> = {}) =>
  ({
    compactionCount: 0,
    estimatedTotal: 900,
    window: { measured: 1_000, limit: 64_000, compactionTrigger: 64_000, model: { providerID: "clank", id: "m" } },
    cache: { last: { input: 100, cacheRead: 900, cacheWrite: 0 }, session: { input: 500, cacheRead: 1_500, cacheWrite: 0 }, misses: 0 },
    buckets: [bucket("files", 600, [{ id: "a", label: "app.ts", tokens: 600 }]), bucket("baseline", 200), bucket("skills", 100)],
    steps: [step(400, 400, 0, "baseline"), step(1_000, 600, 900, "files")],
    ...over,
  }) as unknown as Parameters<typeof contextView>[0]

test("the parts add up to what the model counted, more or less than the estimate", () => {
  const under = contextView(info())
  expect(under.used).toBe(1_000)
  expect(total(under.session) + total(under.setup)).toBe(1_000)
  expect(under.session.find((r) => r.id === "uncounted")?.tokens).toBe(100)
  const over = contextView(info({ buckets: [bucket("files", 3_000, [{ id: "a", label: "app.ts", tokens: 3_000 }]), bucket("baseline", 1_000)] }))
  expect(over.session[0]).toMatchObject({ id: "files", tokens: 750, items: [{ tokens: 750 }] })
  expect(total(over.session) + total(over.setup)).toBe(1_000)
  expect(over.parts.reduce((n, p) => n + p.tokens, 0)).toBe(1_000)
})

test("says when the parts can't be trusted: far more is stored than was sent", () => {
  expect(contextView(info()).unsure).toBe(false)
  expect(contextView(info({ buckets: [bucket("files", 1_200)] })).unsure).toBe(false)
  expect(contextView(info({ buckets: [bucket("cm_catalog", 2_500), bucket("chat", 50)] })).unsure).toBe(false)
  expect(contextView(info({ buckets: [bucket("files", 4_000)] })).unsure).toBe(true)
  expect(contextView(info({ window: { measured: 0, limit: 0 }, buckets: [bucket("files", 4_000)] })).unsure).toBe(false)
})

test("before the first answer it shows the estimate, and says so", () => {
  const view = contextView(info({ window: { measured: 0, limit: 64_000 }, steps: [], cache: { session: { input: 0, cacheRead: 0, cacheWrite: 0 } } }))
  expect(view).toMatchObject({ used: 900, measured: false, trigger: undefined, cached: undefined })
})

test("setup is apart from the session, and parts keep their order whatever their size", () => {
  const view = contextView(info())
  expect(view.setup.map((r) => r.id)).toEqual(["baseline", "skills"])
  expect(view.cached).toBe(0.75)
  const order = view.parts.map((p) => ORDER.indexOf(p.id))
  expect(order).toEqual([...order].sort((a, b) => a - b))
})

test("a kind of content this version doesn't know is not lost from the total", () => {
  const view = contextView(info({ buckets: [bucket("files", 400), bucket("something_new", 500)] }))
  expect(view.session.map((r) => [r.id, r.tokens])).toEqual([["uncounted", 600], ["files", 400]].sort((a, b) => Number(b[1]) - Number(a[1])) as never)
})

test("bars: what was added, the size, the cache; a request that lost older work has no height", () => {
  const steps = contextView(info({ steps: [step(400, 400, 0), step(1_000, 600, 900), step(300, -700, 0)] })).steps
  expect(bars(steps, "added").bars.map((b) => b.height)).toEqual([400 / 600, 1, 0])
  expect(bars(steps, "total").bars.map((b) => b.value)).toEqual([400, 1_000, 300])
  expect(bars(steps, "cache").bars.map((b) => b.value)).toEqual([0, 90, 0])
  expect(bars(steps, "added", 2).bars).toHaveLength(2)
  expect(bars([], "added").bars).toEqual([])
})

test("the ring reads the newest answer that has a count", () => {
  const messages = [
    { type: "assistant", model: { providerID: "clank", id: "m" }, tokens: { input: 1_000, cache: { read: 31_000, write: 0 } } },
    { type: "user" },
    { type: "assistant", model: { providerID: "clank", id: "m" } },
  ]
  expect(lastRequest(messages, () => 64_000)).toEqual({ used: 32_000, limit: 64_000, share: 0.5 })
  expect(lastRequest(messages, () => 16_000)?.share).toBe(1)
  expect(lastRequest(messages, () => undefined)?.share).toBeUndefined()
  expect(lastRequest([{ type: "user" }], () => 1)).toBeUndefined()
})

test("secrets are masked in labels and in the raw file, which stays valid JSON", () => {
  const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789"
  const view = contextView(info({ buckets: [bucket("shell", 10, [{ id: "a", label: `curl -H "x: ${secret}"`, tokens: 10 }])] }))
  expect(JSON.stringify(view)).not.toContain(secret)
  const raw = rawJSON({ parts: [{ text: `TOKEN=${secret}\nPASSWORD="hunter22x"` }] } as never)
  expect(raw).not.toContain(secret)
  expect(raw).not.toContain("hunter22x")
  expect(JSON.parse(raw).parts).toHaveLength(1)
})
