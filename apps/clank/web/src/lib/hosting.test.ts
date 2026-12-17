import { expect, test } from "bun:test"
import { guessHosting, presets } from "./hosting"

test("self-hosted: private addresses and Docker names; remote: public hosts", () => {
  for (const u of ["http://ollama_ollama_1:11434/v1", "http://umbrel.local:11434/v1", "http://192.168.1.5:8080", "http://localhost:11434", "http://ollama:11434"])
    expect(guessHosting(u)).toBe("self")
  for (const u of ["https://openrouter.ai/api/v1", "https://api.openai.com/v1", "http://8.8.8.8"]) expect(guessHosting(u)).toBe("remote")
  expect(guessHosting("")).toBe("self")
})
test("connection presets use compatible paths and preserve local defaults", () => {
  const ports: Record<string,string> = { Ollama:"11434", "LM Studio":"1234", "llama.cpp":"8080", vLLM:"8000" }
  expect(presets.length).toBe(5)
  for (const [name, url] of presets) {
    const parsed = new URL(url)
    expect(guessHosting(url)).toBe(name === "OpenRouter" ? "remote" : "self")
    if (name === "OpenRouter") expect(url).toBe("https://openrouter.ai/api/v1")
    else {
      expect(parsed.hostname).toBe("host.docker.internal")
      expect(parsed.port).toBe(ports[name])
      expect(parsed.pathname).toBe("/v1")
    }
  }
  expect(guessHosting("http://100.64.1.5:11434/v1")).toBe("self")
  expect(guessHosting("https://custom.example.org/openai/v1")).toBe("remote")
})
