// The question before a repo's own opencode config is used (gateway/trust.mjs decides what counts).
import { confirm } from "../components/ui"
import { gateway } from "./api"
import { app, errorText } from "./state"

/**
 * A repo's own opencode config (MCP servers, plugins, rules) only applies once trusted. If this
 * repo has some that isn't, say exactly what it would run and let the user decide.
 */
export async function askTrust(directory: string) {
  const check = await gateway.trustCheck(directory).catch(() => undefined)
  if (!check?.needed || !check.hash) return
  const lines = check.findings.map((f) => `• ${f.name ? `${f.name}: ` : ""}${f.detail}  (${f.file})`)
  const ok = await confirm({
    title: check.changed ? "This repo's config changed" : "Trust this repo's config?",
    body:
      `${directory.split("/").slice(-2).join("/")} has its own opencode config. If you trust it, it applies to sessions here:\n\n` +
      lines.slice(0, 20).join("\n") +
      (lines.length > 20 ? `\n… and ${lines.length - 20} more` : "") +
      "\n\nMCP servers and plugins run as soon as a session opens, with the agent's access. Without trust the session starts with clank's own config only.",
    ok: "Trust and start",
    cancel: "Start without it",
  })
  if (ok) await gateway.trust(directory, check.hash).catch((e) => app.toast(errorText(e), true))
}
