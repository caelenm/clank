// What a comment on lines of a file puts in the message box.
import { redact } from "../lib/redact"

const LINES = 40

export type LineComment = { path: string; from: number; to: number; code: string; note: string; unsaved?: boolean }

export function commentText(c: LineComment) {
  const where = `\`${c.path}\` ${c.from === c.to ? `line ${c.from}` : `lines ${c.from}-${c.to}`}${c.unsaved ? " (with changes I haven't saved)" : ""}`
  const lines = redact(c.code).split("\n")
  const code = [...lines.slice(0, LINES), ...(lines.length > LINES ? [`… ${lines.length - LINES} more lines`] : [])].join("\n")
  // A fence longer than any in the code, so Markdown in it stays code.
  const fence = "`".repeat(Math.max(3, ...[...code.matchAll(/`+/g)].map((m) => m[0].length + 1)))
  return `${where}:\n${fence}${/\.(\w{1,10})$/.exec(c.path)?.[1] ?? ""}\n${code}\n${fence}\n${c.note.trim()}`
}
