// The agent's container allows so many processes. What the page says about it: a command that hit the
// limit counts as failed, and Settings → Internet & sandbox → Container shows and clears what is left over.
import type { Processes } from "./api"

/** What the server puts before such a command's output (patches/0023 ProcessLimit.MARK). */
const MARK = "[clank: the server is out of processes"
export const hitLimit = (output: string) => output.includes(MARK)

const n = (count: number, one: string, many = `${one}es`) => `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`

/** "403 of 2,048 in use"; undefined when the server doesn't say. */
export const usedText = (p: Processes | undefined) =>
  !p?.known || p.used === undefined ? undefined : `${p.used.toLocaleString("en-US")}${p.max ? ` of ${p.max.toLocaleString("en-US")}` : ""} in use`

/** "12 processes left running by 2 chats: chrome, node"; undefined when there are none. */
export function leftoverText(p: Processes | undefined) {
  if (!p?.leftovers.length) return undefined
  const names = [...new Set(p.leftovers.flatMap((l) => l.names))].slice(0, 4)
  const total = p.leftovers.reduce((sum, l) => sum + l.processes, 0)
  return `${n(total, "process")} left running by ${n(p.leftovers.length, "chat", "chats")}${names.length ? `: ${names.join(", ")}` : ""}`
}
