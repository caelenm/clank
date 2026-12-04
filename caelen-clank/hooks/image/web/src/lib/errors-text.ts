// What a model error card says. opencode keeps the provider's HTTP status and response body on
// the error; gateways like OpenRouter answer "Provider returned error" and put the real reason in
// the body (error.metadata.raw, with the upstream provider's name). Pure, so it tests without Solid.

export type ModelError = { type?: string; message?: string; status?: number; response?: { body?: string }; retryAfterMs?: number }

const clip = (s: string, n = 400) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

/** The innermost human-readable message in a JSON (or plain) error body. */
function bodyReason(body: string | undefined): { reason?: string; provider?: string; code?: number } {
  if (!body?.trim()) return {}
  let json: any
  try {
    json = JSON.parse(body)
  } catch {
    return { reason: clip(body.trim()) }
  }
  const err = json?.error ?? json
  const meta = err?.metadata ?? {}
  let raw: any = meta.raw
  if (typeof raw === "string") {
    try {
      const inner = JSON.parse(raw)
      raw = inner?.error?.message ?? inner?.message ?? inner?.detail ?? raw
    } catch {}
  }
  const reason = [typeof raw === "string" ? raw : undefined, typeof err?.message === "string" ? err.message : undefined].find((s) => s && s.trim())
  return {
    reason: reason ? clip(String(reason).trim()) : undefined,
    provider: typeof meta.provider_name === "string" ? meta.provider_name : undefined,
    code: typeof err?.code === "number" ? err.code : undefined,
  }
}

/**
 * Whether the endpoint refused the request because it held an image the model can't read: Ollama
 * ("does not support images"), llama.cpp ("image input is not supported", no mmproj), OpenAI-style
 * servers ("image_url is only supported by certain models"), vLLM ("not a multimodal model"),
 * LM Studio ("Model does not support images"). clank then marks the model text-only and carries on.
 */
export function imageUnsupported(error: ModelError | undefined): boolean {
  if (!error) return false
  const { reason } = bodyReason(error.response?.body)
  const text = `${error.message ?? ""} ${reason ?? ""} ${error.response?.body ?? ""}`
  return /(does not|doesn't|do not|not) support(s)? (image|images|vision|multimodal)|image (input|inputs|content|parts?) (is |are )?not supported|image_url is only supported|not a multimodal model|vision is not supported|multimodal (input )?is not supported|mmproj|cannot (read|process|accept) images?/i.test(text)
}

/** One line for the error card: the reason, where it came from, and what to do for common cases. */
export function describeModelError(error: ModelError | undefined, model?: string): string {
  if (!error) return "The model call failed"
  const base = error.message?.trim() || "The model call failed"
  const { reason, provider, code } = bodyReason(error.response?.body)
  const status = error.status ?? code
  const parts = [base]
  const extra = [status ? String(status) : undefined, provider].filter(Boolean).join(", ")
  if (extra) parts[0] = `${base} (${extra})`
  if (reason && reason !== base) parts.push(reason)
  let hint = ""
  // Qwen-style chat templates refuse a prompt with no user message. clank always sends one, so the
  // server cut it: Ollama (and llama.cpp with a small -c) drop the oldest messages once the prompt
  // outgrows the window it runs, typically after a long tool result such as a search or wiki page.
  // OpenRouter: no provider for this model takes that many images in one request. clank sends at
  // most 8 (OPENCODE_MAX_IMAGES, patches/0005); older ones are replaced by a note.
  if (/accept \d+ input images/i.test(`${base} ${reason ?? ""}`))
    return [parts.join(": "), "Too many images in one request for this model's providers. clank now keeps only the newest few; retry, or start a new session."].join(" ")
  if (imageUnsupported(error))
    return [parts.join(": "), "This model can't read images: clank marks it text-only and carries on without them."].join(" ")
  if (/no user query found/i.test(`${base} ${reason ?? ""}`))
    return [
      parts.join(": "),
      "The model server dropped the start of the conversation, your question included, because it no longer fit the context window it runs. This usually happens after a long search or wiki result. Raise the window: for Ollama, set OLLAMA_CONTEXT_LENGTH (32768 or more), or num_ctx on the model; for llama.cpp, start it with a bigger -c. Then retry, or /compact.",
    ].join(" ")
  if (status === 429) {
    hint = model?.endsWith(":free")
      ? "Free models are rate-limited: wait a minute and retry, or pick a paid or local model."
      : `Rate-limited${error.retryAfterMs ? `: retry in about ${Math.ceil(error.retryAfterMs / 1000)} s` : ": wait a moment and retry"}.`
  } else if (status === 402) hint = "The endpoint says there's no credit left for this model."
  else if (status === 413 || /context|too long|maximum.*tokens/i.test(reason ?? "")) hint = "The conversation is too long for this model: /compact, or pick a model with a bigger context."
  else if (status && status >= 500) hint = "The provider had a problem on its side; retry, or pick another model."
  return [parts.join(": "), hint].filter(Boolean).join(" ")
}
