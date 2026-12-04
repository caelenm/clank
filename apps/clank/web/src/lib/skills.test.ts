import { expect, test } from "bun:test"
import { skillPrompt } from "./skills-text"

test("skillPrompt: /skill for an installed skill becomes an instruction to load it", () => {
  expect(skillPrompt("/brainstorming a todo app", ["brainstorming"])).toBe("Use the brainstorming skill: load it with the skill tool first, then follow it.\n\na todo app")
  expect(skillPrompt("/brainstorming", ["brainstorming"])).toBe("Use the brainstorming skill: load it with the skill tool first, then follow it.")
  expect(skillPrompt("/compact", ["brainstorming"])).toBe("/compact")
  expect(skillPrompt("hello /brainstorming", ["brainstorming"])).toBe("hello /brainstorming")
})
