// Where a model endpoint runs: "self" (your own hardware: green) or "remote" (someone else's
// service: yellow). The gateway guesses the same way (gateway/settings.mjs endpointHosting).

/** A private address or a Docker/Umbrel name means self-hosted; anything else remote. */
export function guessHosting(url: string): "self" | "remote" {
  let host = ""
  try {
    host = new URL(url.trim()).hostname.replace(/^\[|\]$/g, "")
  } catch {
    return "self"
  }
  if (!host) return "self"
  if (host === "localhost" || !host.includes(".") || host.includes("_") || /\.(local|internal|lan)$/.test(host)) return "self"
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host)
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])]
    if (a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)) return "self"
    return "remote"
  }
  if (host === "::1" || /^f[cd]/i.test(host) || /^fe80/i.test(host)) return "self"
  return "remote"
}

/** A colored marker for <option> text, where CSS can't style part of the label. */
export const hostingMark = (hosting?: "self" | "remote") => (hosting === "remote" ? "🟡" : "🟢")
export const presets = [
  ["Ollama", "http://host.docker.internal:11434/v1"],
  ["LM Studio", "http://host.docker.internal:1234/v1"],
  ["llama.cpp", "http://host.docker.internal:8080/v1"],
  ["vLLM", "http://host.docker.internal:8000/v1"],
  ["OpenRouter", "https://openrouter.ai/api/v1"],
]
