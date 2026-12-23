// Skills from installed plugins: the list (from the gateway), the composer's `/skill` shortcut, and
// text the sidebar asks the composer to insert.
import { createRoot, createSignal } from "solid-js"
import { gateway, type InstalledSkill } from "./api"
export { skillPrompt } from "./skills-text"

/** `append` keeps what is in the box; `files` are attached. */
type Insert = { text: string; append?: boolean; files?: File[] }

const state = createRoot(() => {
  const [skills, setSkills] = createSignal<InstalledSkill[]>([])
  const [insert, setInsert] = createSignal<Insert & { n: number }>()
  return { skills, setSkills, insert, setInsert }
})

export const installedSkills = state.skills
export const setInstalledSkills = state.setSkills
export const refreshSkills = () => gateway.plugins().then((r) => state.setSkills(r.skills), () => {})
/** The composer puts this text in its box (the sidebar's Plugins → skill, the Preview tab's output). */
export const composerInsert = state.insert
let n = 0
export const insertIntoComposer = (text: string, more: Omit<Insert, "text"> = {}) => state.setInsert({ text, ...more, n: ++n })
