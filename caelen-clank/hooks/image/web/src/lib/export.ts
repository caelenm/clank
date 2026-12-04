// "Share" in clank means a Markdown export of the transcript, downloaded in the browser.
import { opencode } from "./api"
import { formatCost, toolLabel } from "./format"
import { redact } from "./redact"

export async function sessionMarkdown(sessionID: string) {
  const session = await opencode.session.get({ sessionID } as never)
  const messages: any[] = []
  let cursor: string | undefined
  for (let i = 0; i < 50; i++) {
    const page = await opencode.message.list({ sessionID, order: "asc", limit: "200", cursor } as never)
    messages.push(...page.data)
    cursor = page.cursor.next ?? undefined
    if (!cursor || !page.data.length) break
  }
  const out = [`# ${session.title ?? "Untitled session"}`, "", `- Folder: \`${session.location.directory}\``, `- Exported: ${new Date().toISOString()}`]
  if (session.cost) out.push(`- Cost: ${formatCost(session.cost)}`)
  out.push("")
  for (const m of messages) {
    // A file that leaves the app: every secret in it is masked, as in the transcript.
    if (m.type === "user") out.push("## You", "", redact(m.text), "")
    else if (m.type === "assistant") {
      const parts: string[] = []
      for (const p of m.content ?? []) {
        if (p.type === "text" && p.text?.trim()) parts.push(redact(p.text))
        if (p.type === "tool") {
          const calls = p.name === "execute" && p.state?.metadata?.toolCalls ? p.state.metadata.toolCalls : [{ tool: p.name, input: p.state?.input }]
          for (const c of calls) {
            const l = toolLabel(c.tool, c.input)
            parts.push(`> **${l.verb}** ${l.target ? "`" + l.target.replace(/`/g, "'") + "`" : ""}`)
          }
        }
      }
      if (parts.length) out.push("## Assistant", "", parts.join("\n\n"), "")
    }
  }
  return { title: session.title ?? sessionID, text: out.join("\n") }
}

export async function exportMarkdown(sessionID: string) {
  const { title, text } = await sessionMarkdown(sessionID)
  const blob = new Blob([text], { type: "text/markdown" })
  const a = document.createElement("a")
  a.href = URL.createObjectURL(blob)
  a.download = `${title.replace(/[^\w.-]+/g, "-").slice(0, 60) || "session"}.md`
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 5000)
}
