// Skills from installed plugins: the list (from the gateway), the composer's `/skill` shortcut, and
// text the sidebar asks the composer to insert.
import { createRoot, createSignal } from "solid-js"
import { gateway, type InstalledSkill } from "./api"
export { skillPrompt } from "./skills-text"

const state = createRoot(() => {
  const [skills, setSkills] = createSignal<InstalledSkill[]>([])
  const [insert, setInsert] = createSignal<{ text: string; n: number }>()
  return { skills, setSkills, insert, setInsert }
})

export const installedSkills = state.skills
export const setInstalledSkills = state.setSkills
export const refreshSkills = () => gateway.plugins().then((r) => state.setSkills(r.skills), () => {})
/** The composer puts this text in its box (the sidebar's Plugins → skill). */
export const composerInsert = state.insert
let n = 0
export const insertIntoComposer = (text: string) => state.setInsert({ text, n: ++n })
