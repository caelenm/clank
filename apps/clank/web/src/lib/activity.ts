// What the side panel shows: the agent's commands, the files it read and changed, and its browser
// use, taken from a session's messages (tool calls, including those made inside Code Mode).
export type Diff = { file: string; patch: string; additions: number; deletions: number; status: string }
export type Activity =
  | { kind: "shell"; id: string; time: number; status: string; command: string; output: string }
  | { kind: "file"; id: string; time: number; status: string; action: "read" | "edit" | "write"; path: string; diff?: Diff }
  | { kind: "browser"; id: string; time: number; status: string; action: string; url?: string }

import { redact } from "./redact"

const str = (v: unknown) => (typeof v === "string" ? v : "")

/** Command and output as the panel shows them: a credential in either is masked. */
function output(state: any): string {
  return redact(rawOutput(state))
}

function rawOutput(state: any): string {
  if (!state) return ""
  if (state.status === "error") return [state.error?.message, ...(state.content ?? []).map((c: any) => c.text ?? "")].filter(Boolean).join("\n")
  if (state.status !== "completed") return ""
  const text = (state.content ?? []).map((c: any) => (c.type === "text" ? c.text ?? "" : "")).join("\n")
  try {
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed.output === "string") return parsed.output
  } catch {}
  return text
}

const absolute = (p: string, dir?: string) => (!p || p.startsWith("/") || !dir ? p : `${dir.replace(/\/+$/, "")}/${p.replace(/^\.\//, "")}`)
const sameFile = (a: string, b: string) => a === b || a.endsWith("/" + b) || b.endsWith("/" + a)

/** One tool call (or a call inside Code Mode) as activity, or nothing. */
function fromCall(tool: string, input: any, state: any, base: { id: string; time: number; status: string }, dir: string | undefined, diffs: Diff[]): Activity[] {
  const name = tool.replace(/^clank_/, "")
  if (name === "shell" || name === "bash") return [{ kind: "shell", ...base, command: redact(str(input?.command)), output: output(state) }]
  if (name === "read") return [{ kind: "file", ...base, action: "read", path: absolute(str(input?.path ?? input?.filePath), dir) }]
  if (name === "edit" || name === "write" || name === "patch" || name === "apply_patch") {
    const p = str(input?.path ?? input?.filePath)
    const mine = p ? diffs.filter((d) => sameFile(d.file, p)) : diffs
    if (!mine.length && p) return [{ kind: "file", ...base, action: name === "write" ? "write" : "edit", path: absolute(p, dir) }]
    return mine.map((d, i) => ({ kind: "file" as const, ...base, id: `${base.id}:${i}`, action: name === "write" ? ("write" as const) : ("edit" as const), path: absolute(d.file, dir), diff: d }))
  }
  if (/^playwright_browser_/.test(name) || /^browser_/.test(name)) return [{ kind: "browser", ...base, action: name.replace(/^playwright_/, "").replace(/^browser_/, "").replace(/_/g, " "), url: str(input?.url) || undefined }]
  return []
}

export function activities(messages: any[], dir?: string): Activity[] {
  const out: Activity[] = []
  for (const m of messages ?? []) {
    if (m.type === "shell") {
      out.push({ kind: "shell", id: m.id, time: m.time?.created ?? 0, status: m.status === "running" ? "running" : "completed", command: redact(str(m.command)), output: redact(str(m.output?.output)) })
      continue
    }
    if (m.type !== "assistant") continue
    for (const part of m.content ?? []) {
      if (part.type !== "tool" || part.state?.status === "streaming") continue
      const base = { id: part.id, time: part.time?.created ?? m.time?.created ?? 0, status: part.state?.status ?? "running" }
      const meta = part.state?.metadata ?? {}
      const diffs: Diff[] = Array.isArray(meta.files) ? meta.files.filter((f: any) => f && typeof f.file === "string") : []
      if (part.name === "execute") {
        const calls = Array.isArray(meta.toolCalls) ? meta.toolCalls : []
        const seen = new Set<Diff>()
        calls.forEach((c: any, i: number) => {
          const acts = fromCall(String(c.tool ?? ""), c.input, undefined, { ...base, id: `${part.id}#${i}`, status: c.status ?? base.status }, dir, diffs)
          for (const a of acts) if (a.kind === "file" && a.diff) seen.add(a.diff)
          out.push(...acts)
        })
        // Changes the script made without a matching call.
        diffs.filter((d) => !seen.has(d)).forEach((d, i) => out.push({ kind: "file", ...base, id: `${part.id}~${i}`, action: "edit", path: absolute(d.file, dir), diff: d }))
        continue
      }
      out.push(...fromCall(part.name, part.state?.input, part.state, base, dir, diffs))
    }
  }
  return out.sort((a, b) => a.time - b.time)
}
