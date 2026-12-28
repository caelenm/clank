// The words around deleting every chat (Settings → Internet & sandbox → Chats).
import type { ChatCount, ChatKind, ChatRemoval } from "./api"

const n = (count: number, one: string) => `${count.toLocaleString("en-US")} ${one}${count === 1 ? "" : "s"}`

/** "12 chats and 3 Code sessions"; empty when there is nothing of that kind. */
export const counted = (kind: ChatKind, c: ChatCount) =>
  [kind !== "code" && c.chat ? n(c.chat, "chat") : "", kind !== "chat" && c.code ? n(c.code, "Code session") : ""].filter(Boolean).join(" and ")

/** What goes, what stays, and that it can't be undone. */
export const deleteWarning = (kind: ChatKind) =>
  [
    "Their messages can't be brought back, and their cost leaves Settings → Usage. A reply that is being written is stopped.",
    kind === "chat" ? "" : "A session's own copy of a repo (its worktree) goes too, unless it has work that isn't committed and pushed.",
    "Repos, files, attachments, memories, settings and automations stay.",
  ]
    .filter(Boolean)
    .join(" ")

export function deletedText({ deleted, failed, kept }: ChatRemoval) {
  const parts = [`Deleted ${deleted.length.toLocaleString("en-US")}`]
  if (failed.length) parts.push(`${failed.length} couldn't be deleted (${failed[0].error})`)
  if (kept.length) parts.push(`kept ${n(kept.length, "worktree")} with unsaved work, listed in Storage below`)
  return parts.join(", ")
}
