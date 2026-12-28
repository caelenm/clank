// Settings → Internet & sandbox → Chats: deletes every chat, every Code session, or both.
//
// - Deleting is opencode's own: a running one is stopped first, and subagents go with their session.
// - A session's worktree goes when nothing in it would be lost, as when you delete one session
//   (server-api.mjs worktreeRemove). One with work that isn't pushed stays.
// - Left alone: automations' runs (they go with their automation) and an open incognito session
//   (deleted when you leave it). Repos, files, attachments, memories and settings aren't touched.
import { taskOfRun } from "./automations.mjs"
import { isIncognito } from "./incognito.mjs"
import { WORKTREES } from "./server-api.mjs"
import { UserError } from "./settings.mjs"

const PAGE = 200
/** Deleted at a time: each may have to stop a running turn first. */
const AT_ONCE = 4
export const KINDS = ["chat", "code", "all"]

/** Chat or Code, as the sidebar decides it (web/src/lib/state.ts surfaceOf). */
export function surfaceOf(s, workspace) {
  const tagged = s?.metadata?.clankSurface
  if (tagged === "chat" || tagged === "code") return tagged
  const chats = `${workspace}/.chats`
  const dir = s?.location?.directory ?? ""
  return dir === chats || dir.startsWith(`${chats}/`) ? "chat" : "code"
}

/**
 * @param request         (method, path, opts) => opencode server API
 * @param worktreeRemove  (dir) => { removed, reason }: only when nothing in it would be lost
 */
export function createSessions({ request, worktreeRemove, workspace, log = console }) {
  let running = false

  /** Every session, archived ones and subagents included. */
  async function every() {
    const found = new Map()
    let cursor
    for (;;) {
      const page = await request("GET", "/api/session", { query: { limit: PAGE, cursor } })
      const before = found.size
      for (const s of page.data) found.set(s.id, s)
      cursor = page.cursor?.next
      // A page with nothing new would go round for ever.
      if (!cursor || page.data.length < PAGE || found.size === before) return [...found.values()]
    }
  }
  const deletable = (sessions) => sessions.filter((s) => !s.parentID && !isIncognito(s) && !taskOfRun(s.id))

  async function count() {
    const roots = deletable(await every())
    const chat = roots.filter((s) => surfaceOf(s, workspace) === "chat").length
    return { chat, code: roots.length - chat }
  }

  async function removeAll(kind) {
    // Nothing is assumed: a request that doesn't say what to delete deletes nothing.
    if (!KINDS.includes(kind)) throw new UserError("Say what to delete: chat, code or all")
    if (running) throw new UserError("Chats are being deleted already", 409)
    running = true
    try {
      const wanted = deletable(await every()).filter((s) => kind === "all" || surfaceOf(s, workspace) === kind)
      const deleted = []
      const failed = []
      const queue = [...wanted]
      const work = async () => {
        for (let s; (s = queue.shift()); ) {
          try {
            await request("DELETE", `/api/session/${encodeURIComponent(s.id)}`)
            deleted.push(s)
          } catch (e) {
            failed.push({ id: s.id, error: e.message })
            log.warn?.(`sessions: delete ${s.id}: ${e.message}`)
          }
        }
      }
      await Promise.all(Array.from({ length: AT_ONCE }, work))

      const kept = []
      const mine = `${workspace}/${WORKTREES}/`
      const dirs = new Set(deleted.map((s) => s.location?.directory).filter((d) => d?.startsWith(mine)))
      if (dirs.size) {
        // Asked again rather than worked out: a session started meanwhile, or one that couldn't be deleted, keeps its folder.
        const used = new Set((await every()).map((s) => s.location?.directory))
        for (const dir of dirs) {
          if (used.has(dir)) continue
          // One at a time: git locks the repo they share.
          const r = await worktreeRemove(dir).catch((e) => ({ removed: false, reason: e.message }))
          if (!r.removed) kept.push({ name: dir.slice(mine.length), reason: r.reason })
        }
      }
      return { deleted: deleted.map((s) => s.id), failed, kept, left: await count() }
    } finally {
      running = false
    }
  }

  return { count, removeAll }
}
