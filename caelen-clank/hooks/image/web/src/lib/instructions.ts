import { redact } from "./redact"

// Display only. Apply chronological OpenCode notices to the observed baseline.
// The notices can quote project content, so never open or execute these paths.
export function currentSources(baseline: string[], messages: readonly {type:string; metadata?:unknown; text?:unknown}[]) {
  const paths = new Set(baseline)
  for (const m of messages) {
    const meta = m.metadata as { notice?:string; instructionSources?:unknown } | undefined
    if (m.type !== "system" || meta?.notice !== "instructions" || typeof m.text !== "string") continue
    if (!Array.isArray(meta.instructionSources) || !meta.instructionSources.includes("core/instructions")) continue
    for (const line of m.text.split(/\r?\n/)) {
      if (line === "Previously loaded instructions no longer apply.") paths.clear()
      const change = /^(?:Instructions from: (\/[^?#]{1,512})|The instructions from (\/[^?#]{1,512}) (no longer apply\.|changed\. Here's the diff:))$/.exec(line)
      if (!change) continue
      const path = redact(change[1] ?? change[2])
      if (change[3] === "no longer apply.") paths.delete(path)
      else if (paths.size < 64) paths.add(path)
    }
  }
  return [...paths]
}
