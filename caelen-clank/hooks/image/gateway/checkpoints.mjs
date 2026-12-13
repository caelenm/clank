import { redact } from "./redact.mjs"
import { isIncognito } from "./incognito.mjs"

// The proxy only supplies a wake-up hint. Read all state from OpenCode.
export function checkpointWriter({ request, branches, log = console }) {
  const timers = new Map()
  const eligible = s => s?.metadata?.clankSurface === "code" && !s.parentID && !s.revert && !isIncognito(s) && s.location?.directory
  async function capture(id) {
    if (!/^ses_[\w-]{1,128}$/.test(id)) return
    const info = (await request("GET", `/api/session/${id}`)).data
    const directory = eligible(info)
    if (!directory) return
    const page = await request("GET", `/api/session/${id}/message`, { query: { limit: 40, order: "desc" } })
    const history = page.data
    const latest = history.find(m => m.type === "assistant" || m.type === "user")
    if (latest?.type !== "assistant" || !latest.time?.completed || latest.id === info.metadata.clankCheckpoint?.message) return
    const tools = history.flatMap(m => [...(m.content ?? [])].reverse().filter(p => p.type === "tool" && p.state?.status !== "streaming"))
    const tasks = tools.flatMap(p => [p, ...[...(p.state.metadata?.toolCalls ?? [])].reverse()])
      .find(p => (p.tool ?? p.name) === "todowrite")
    const list = tasks?.state?.input?.todos ?? tasks?.input?.todos ?? []
    const next = list.find(t => t.status === "in_progress") ?? list.find(t => t.status === "pending")
    const [branch, diff] = await Promise.all([branches(directory).catch(() => undefined), request("GET", `/api/session/${id}/diff`).catch(() => undefined)])
    const fresh = (await request("GET", `/api/session/${id}`)).data
    if (eligible(fresh) !== directory || fresh.time.updated !== info.time.updated) return
    const checkpoint = {
      directory, message: latest.id, at: Date.now(), branch: branch?.current ?? "", dirty: branch?.dirty ?? null,
      objective: redact(history.find(m => m.type === "user")?.text ?? info.metadata.clankCheckpoint?.objective ?? "").slice(0, 500),
      next: redact(String(next?.content ?? "")).slice(0, 300),
      notes: redact(latest.content.filter(p => p.type === "text").map(p => p.text).join("\n")).slice(-1200),
      failed: !!latest.error, files: (diff?.data ?? []).slice(0, 30).map(f => f.file),
    }
    await request("PATCH", `/api/session/${id}`, { body: { metadata: { ...fresh.metadata, clankCheckpoint: checkpoint } } })
  }
  function schedule(id) {
    if (!id || (!timers.has(id) && timers.size >= 64)) return
    clearTimeout(timers.get(id))
    timers.set(id, setTimeout(() => {
      timers.delete(id)
      void capture(id).catch(() => log.warn?.("Background checkpoint unavailable"))
    }, 4000).unref())
  }
  return { schedule, capture }
}
