// node apps/clank/dev/bench-search.mjs [module exporting createSearch]
import assert from "node:assert/strict"
import { setTimeout as delay } from "node:timers/promises"
const { createSearch } = await import(process.argv[2] ?? "../gateway/search.mjs")
const sessions = Array.from({ length: 500 }, (_, i) => ({ id: String(i), time: { updated: i } }))
for (const query of ["hello", "rare", "absent"]) {
  const times = []
  let reads
  for (let run = 0; run < 5; run++) {
    reads = 0
    const search = createSearch({
      async request(method, path, { query }) {
        if (path === "/api/session") {
          const start = Number(query.cursor ?? 0)
          return { data: sessions.slice(start, start + 200), cursor: { next: start + 200 } }
        }
        reads++
        await delay(2)
        return { data: [{ type: "user", text: path.includes("/123/") ? "hello rare" : "hello" }] }
      },
    })
    const start = performance.now()
    const { results } = await search(query)
    times.push(performance.now() - start)
    const expected = query === "hello" ? sessions.slice(-50).reverse().map(s => s.id) : query === "rare" ? ["123"] : []
    assert.deepEqual(results.map(r => r.id), expected)
  }
  console.log(query, reads, "message reads, median ms", times.sort((a,b) => a-b)[2].toFixed(1))
}
