// Which of a script's changes belongs to which of its calls. opencode reports them apart: the calls, and one diff for
// each change in the order they were made. Three edits of one file are three diffs of that file, one for each call.

type Call = { tool: string; status: string; input?: Record<string, unknown> }
type Changed = { file: string }

const EDITS = new Set(["edit", "write", "patch", "apply_patch"])
const nameOf = (tool: string) => tool.split(".").at(-1) ?? tool
const sameFile = (a: string, b: string) => a === b || a.endsWith("/" + b) || b.endsWith("/" + a)

/** The files a call says it changes: its path, or those a patch names. */
function filesOf(call: Call): string[] {
  const path = call.input?.path ?? call.input?.filePath
  if (typeof path === "string" && path) return [path]
  const patch = call.input?.patchText
  return typeof patch === "string" ? [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((m) => m[1].trim()) : []
}

/** For each call, its own changes; and the ones no call accounts for (a script that wrote a file by other means). */
export function pairDiffs<T extends Changed>(calls: readonly Call[], files: readonly T[]): { of: T[][]; rest: T[] } {
  const rest = [...files]
  const of = calls.map((call) => {
    // One that failed changed nothing, so the next change is the next call's.
    if (!EDITS.has(nameOf(call.tool)) || call.status === "error" || call.status === "failed") return []
    return filesOf(call).flatMap((path) => {
      const at = rest.findIndex((f) => sameFile(f.file, path))
      return at < 0 ? [] : rest.splice(at, 1)
    })
  })
  return { of, rest }
}
