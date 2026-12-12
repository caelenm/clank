// The task list's pure helpers (no Solid, so they test without node_modules).
export type Todo = { id?: string; acceptance?: string; content: string; status: "pending" | "in_progress" | "completed" | "cancelled" }

const mark = (s: Todo["status"]) => (s === "completed" ? "[x]" : s === "in_progress" ? "[~]" : s === "cancelled" ? "[-]" : "[ ]")

/** The first line of the block sent when the user removed every task (see latestTodos). */
export const CLEARED = "Task list: I removed every task."

/** The block appended to the user's message: the list as they left it. */
export function draftMessage(todos: Todo[]) {
  // An empty list said as a list gets ignored, and the old one comes back: say it plainly.
  if (!todos.length) return `${CLEARED} Call todowrite with an empty list (todos: []) and don't add them back unless I ask.`
  return [
    "Task list (edited by me; adopt it with todowrite, keeping these statuses, and carry on):",
    ...todos.map((t) => `${mark(t.status)} ${t.content}${t.acceptance ? ` (Done when: ${t.acceptance})` : ""}`),
  ].join("\n")
}

/**
 * The newest todowrite in a session's messages: called directly, or from inside Code Mode. A user
 * message that cleared the list hides every todowrite before it, even if the model never wrote
 * the empty list back.
 */
export function latestTodos(messages: any[]): Todo[] | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.type === "user" && typeof m.text === "string" && m.text.includes(CLEARED)) return undefined
    if (m.type !== "assistant") continue
    for (let j = (m.content?.length ?? 0) - 1; j >= 0; j--) {
      const p = m.content[j]
      if (p.type !== "tool" || p.state.status === "streaming") continue
      if (p.name === "todowrite" && Array.isArray(p.state.input?.todos)) return p.state.input.todos
      const calls = p.state.metadata?.toolCalls as { tool: string; input?: { todos?: Todo[] } }[] | undefined
      const call = calls?.findLast((c) => c.tool === "todowrite" && Array.isArray(c.input?.todos))
      if (call) return call.input!.todos
    }
  }
  return undefined
}
