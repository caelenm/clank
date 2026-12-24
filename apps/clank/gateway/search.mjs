import { isIncognito } from "./incognito.mjs"

// Search: literal text (case-insensitive) in what you wrote and what the model replied, from the
// messages opencode stores. The per-session text index is reused until that session changes.
function messageText(m) {
  const direct = typeof m?.text === "string" ? m.text : ""
  const parts = Array.isArray(m?.content) ? m.content : []
  const text = parts.filter((p) => p?.type === "text" && typeof p.text === "string").map((p) => p.text).join("\n")
  return (direct || text).trim()
}

export function createSearch(serverApi) {
  const cache = new Map()
  // Share reads across overlapping queries. An older read must never overwrite
  // a newer revision, and a failed read must be retryable.
  function messages(s) {
    const prior = cache.get(s.id)
    if (prior && prior.updated === s.time.updated) return prior.read
    const read = load(s.id).catch(error => {
      if (cache.get(s.id)?.read === read) cache.delete(s.id)
      throw error
    })
    cache.set(s.id, { updated: s.time.updated, read })
    return read
  }

  async function load(id) {
    const entries = []
    let next
    for (let i = 0; i < 100; i++) {
      const page = await serverApi.request("GET", `/api/session/${id}/message`, {
        query: next ? { limit: 200, cursor: next } : { limit: 200, order: "asc" },
      })
      for (const m of page.data) {
        const text = messageText(m)
        if (text) entries.push({ role: m.type, text })
      }
      next = page.cursor?.next
      if (!next || page.data.length < 200) break
    }
    return entries
  }

  return async function searchSessions(query, cancelled = () => false) {
    const needle = String(query ?? "").trim().toLowerCase()
    if (!needle) return { results: [] }
    const sessions = []
    let cursor
    for (let i = 0; i < 50; i++) {
      if (cancelled()) return { results: [] }
      const page = await serverApi.request("GET", "/api/session", { query: { limit: 200, cursor } })
      sessions.push(...page.data)
      cursor = page.cursor?.next
      if (!cursor || page.data.length < 200) break
    }
    // Resolve privacy before reading any messages, even for children listed
    // before their parent. Stable sort keeps the original tie order.
    const hidden = new Set(sessions.filter(isIncognito).map(s => s.id))
    const visible = sessions.filter(s => !hidden.has(s.id) && !hidden.has(s.parentID))
    const ids = new Set(visible.map(s => s.id))
    for (const id of cache.keys()) if (!ids.has(id)) cache.delete(id)
    visible.sort((a, b) => b.time.updated - a.time.updated)
    const results = []
    // Keep a small number of reads outstanding. Consume in order, so once
    // we have 50 hits no older session can displace one.
    for (let i = 0; i < visible.length && !cancelled(); i += 6) {
      const batch = visible.slice(i, i + 6)
      const entries = await Promise.all(batch.map(messages))
      for (const [index, s] of batch.entries()) {
        for (const e of entries[index]) {
          const at = e.text.toLowerCase().indexOf(needle)
          if (at < 0) continue
          const start = Math.max(0, at - 70)
          const end = Math.min(e.text.length, at + needle.length + 110)
          results.push({
            id: s.parentID ?? s.id,
            parentID: s.parentID,
            title: s.title ?? "Untitled",
            directory: s.location?.directory,
            updated: s.time.updated,
            role: e.role,
            snippet: `${start > 0 ? "…" : ""}${e.text.slice(start, end).replace(/\s+/g, " ")}${end < e.text.length ? "…" : ""}`,
          })
          if (results.length === 50) return { results }
          break
        }
      }
    }
    return { results }
  }
}
