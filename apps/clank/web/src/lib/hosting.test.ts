import { expect, test } from "bun:test"
import { guessHosting } from "./hosting"

test("self-hosted: private addresses and Docker names; remote: public hosts", () => {
  for (const u of ["http://ollama_ollama_1:11434/v1", "http://umbrel.local:11434/v1", "http://192.168.1.5:8080", "http://localhost:11434", "http://ollama:11434"])
    expect(guessHosting(u)).toBe("self")
  for (const u of ["https://openrouter.ai/api/v1", "https://api.openai.com/v1", "http://8.8.8.8"]) expect(guessHosting(u)).toBe("remote")
  expect(guessHosting("")).toBe("self")
})
