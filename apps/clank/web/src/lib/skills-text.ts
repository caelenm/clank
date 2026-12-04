// Pure helpers for skills (tested without node_modules).

/**
 * `/name rest` for an installed skill becomes an instruction to load it; anything else is
 * returned unchanged. The model loads the skill with opencode's `skill` tool.
 */
export function skillPrompt(text: string, names: string[]): string {
  const m = /^\/([\w.-]+)(?:\s+([\s\S]*))?$/.exec(text.trim())
  if (!m || !names.includes(m[1])) return text
  const rest = (m[2] ?? "").trim()
  return `Use the ${m[1]} skill: load it with the skill tool first, then follow it.${rest ? `\n\n${rest}` : ""}`
}
