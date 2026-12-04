// The session's task list (opencode's todowrite tool) and the user's edits to it. The agent owns
// the list; the user can tick, untick, add and remove tasks, and those edits travel to the agent
// with the next message (or right away with "Send now"), which adopts them with todowrite.
import { createRoot, createSignal } from "solid-js"

import type { Todo } from "./tasks-text"
export { draftMessage, latestTodos, type Todo } from "./tasks-text"

const [drafts, setDrafts] = createRoot(() => createSignal<Record<string, Todo[]>>({}))

export const taskDraft = (sessionID: string | undefined) => (sessionID ? drafts()[sessionID] : undefined)
export function setTaskDraft(sessionID: string, todos: Todo[] | undefined) {
  setDrafts((d) => {
    const next = { ...d }
    if (todos) next[sessionID] = todos
    else delete next[sessionID]
    return next
  })
}

