// What each model of an endpoint can do and costs, from the endpoint's own metadata: never a model
// call, so finding out costs nothing. Sources, in order (each fills what the earlier ones left):
//
//   /models list    OpenRouter: architecture.input_modalities, pricing (USD per token), context_length;
//                   NanoGPT (?detailed=true): the same, prices per million tokens, max_output_tokens
//   /model/info     LiteLLM: model_info.supports_vision, input/output_cost_per_token, max_*_tokens
//   /api/show       Ollama (POST, per model): capabilities ["vision", ...], <arch>.context_length
//   /api/v0/models  LM Studio: type "vlm" | "llm", max_context_length
//   /props          llama.cpp server: modalities.vision, default_generation_settings.n_ctx
//   the model id    a last guess (llava, -vl, vision, pixtral, gemma-3, ...), marked "guess"
//
// Result per id: { vision?: boolean, visionSource?, context?, contextSource?, output?, rates?, ratesSource? }.
// contextSource "runtime" means the window the server actually runs, which beats any stored size.
// Rates are USD per million tokens, as opencode's config wants them.

const VISION_NAME = /(^|[^a-z])(llava|bakllava|vl|vlm|vision|pixtral|moondream|minicpm-?v|internvl|cogvlm|idefics|smolvlm|paligemma|molmo|gemma-?3n?(?![-:_]?(270m|1b))|gemma-?4|llama-?4|llama3\.2-vision|mistral-small-3\.[12]|gpt-4o|gpt-4\.1|gpt-5|claude|gemini|omni|kimi-vl|glm-4\.?\dv)([^a-z]|$)/i
/** NanoGPT's plain list has only ids; sizes, images and prices are in the detailed one (1.8 MB, so only there). */
export const isNanoGPT = (hostname) => hostname === "nano-gpt.com" || hostname.endsWith(".nano-gpt.com")
export const modelsPath = (hostname) => (isNanoGPT(hostname) ? "/models?detailed=true" : "/models")

const perMillion = (v) => {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? Math.round(n * 1e6 * 1e6) / 1e6 : 0
}

/** true / false from the id alone, or undefined when it says nothing. */
export function guessVision(id) {
  return VISION_NAME.test(String(id)) ? true : undefined
}

/**
 * @param list  the endpoint's /models entries (data[] or models[])
 * @param get   (url, init?) => parsed JSON or undefined, with the endpoint's headers; never throws
 * @param base  the endpoint's base URL (e.g. http://host:11434/v1)
 */
export async function modelInfo(list, { get, base, maxProbes = 40 }) {
  const info = new Map()
  const at = (id) => info.get(id) ?? (info.set(id, {}), info.get(id))
  const ids = []
  for (const m of list ?? []) {
    const id = m?.id ?? m?.name
    if (!id || info.has(id)) continue
    ids.push(id)
    const x = at(id)
    if (Array.isArray(m.supported_parameters)) {
      x.tools = m.supported_parameters.includes("tools")
      x.parallel = m.supported_parameters.includes("parallel_tool_calls")
      x.structured = m.supported_parameters.some(k => k === "response_format" || k === "structured_outputs")
    }
    const mods = m.architecture?.input_modalities ?? m.input_modalities ?? m.modalities?.input
    if (Array.isArray(mods)) (x.vision = mods.includes("image")), (x.visionSource = "endpoint")
    else if (typeof m.architecture?.modality === "string") (x.vision = /image/.test(m.architecture.modality.split("->")[0])), (x.visionSource = "endpoint")
    // NanoGPT: { vision: true, tool_calling: true, … }
    if (m.capabilities && !Array.isArray(m.capabilities) && typeof m.capabilities === "object") {
      const c = m.capabilities
      if (typeof c.vision === "boolean") (x.vision = c.vision), (x.visionSource = "endpoint")
      if (typeof c.tool_calling === "boolean") x.tools = c.tool_calling
      if (typeof c.parallel_tool_calls === "boolean") x.parallel = c.parallel_tool_calls
      if (typeof c.structured_output === "boolean") x.structured = c.structured_output
    }
    if (Array.isArray(m.capabilities)) (x.vision = m.capabilities.includes("vision")), (x.visionSource = "endpoint")
    if (Number(m.context_length) > 0) x.context = Number(m.context_length)
    if (Number(m.top_provider?.max_completion_tokens) > 0) x.output = Number(m.top_provider.max_completion_tokens)
    else if (Number(m.max_output_tokens) > 0) x.output = Number(m.max_output_tokens)
    const p = m.pricing
    if (p && (p.prompt !== undefined || p.completion !== undefined)) {
      // Per token (OpenRouter), or per million tokens where the entry says so (NanoGPT).
      if (p.unit === "per_million_tokens") x.rates = { input: Number(p.prompt) || 0, output: Number(p.completion) || 0, cacheRead: Math.round((Number(p.cacheReadInputPer1kTokens) || 0) * 1e9) / 1e6, cacheWrite: Math.round((Number(p.cacheWriteInputPer1kTokens) || 0) * 1e9) / 1e6 }
      else x.rates = { input: perMillion(p.prompt), output: perMillion(p.completion), cacheRead: perMillion(p.input_cache_read), cacheWrite: perMillion(p.input_cache_write) }
      x.ratesSource = "endpoint"
    }
  }
  const root = String(base).replace(/\/+$/, "")
  const origin = root.replace(/\/(api\/)?v\d+$/, "")
  const missing = () => ids.filter((id) => info.get(id).vision === undefined)

  // LiteLLM
  if (missing().length) {
    const j = await get(`${root}/model/info`)
    for (const row of Array.isArray(j?.data) ? j.data : []) {
      const x = info.get(row.model_name)
      const mi = row.model_info ?? {}
      if (!x) continue
      if (typeof mi.supports_vision === "boolean" && x.vision === undefined) (x.vision = mi.supports_vision), (x.visionSource = "endpoint")
      if (!x.context && Number(mi.max_input_tokens) > 0) x.context = Number(mi.max_input_tokens)
      if (!x.output && Number(mi.max_output_tokens) > 0) x.output = Number(mi.max_output_tokens)
      if (!x.rates && (mi.input_cost_per_token || mi.output_cost_per_token))
        (x.rates = { input: perMillion(mi.input_cost_per_token), output: perMillion(mi.output_cost_per_token), cacheRead: perMillion(mi.cache_read_input_token_cost), cacheWrite: perMillion(mi.cache_creation_input_token_cost) }),
          (x.ratesSource = "endpoint")
    }
  }
  // LM Studio
  if (missing().length) {
    const j = await get(`${origin}/api/v0/models`)
    for (const row of Array.isArray(j?.data) ? j.data : []) {
      const x = info.get(row.id)
      if (!x || x.vision !== undefined || !row.type) continue
      x.vision = row.type === "vlm"
      x.visionSource = "endpoint"
      if (!x.context && Number(row.max_context_length) > 0) x.context = Number(row.max_context_length)
    }
  }
  // Ollama: one cheap metadata call per model (no generation).
  // <arch>.context_length is what the weights allow, not the window Ollama runs (num_ctx, often 4-8k).
  // Past that window Ollama silently drops the oldest messages, the user's question among them, so
  // clank uses the window it runs: the model's num_ctx parameter, else the loaded model's context in
  // /api/ps. Neither known: no context at all, rather than a size Ollama won't honour.
  if (missing().length && (await get(`${origin}/api/version`))?.version) {
    const loaded = (await get(`${origin}/api/ps`))?.models ?? []
    for (const id of missing().slice(0, maxProbes)) {
      const j = await get(`${origin}/api/show`, { method: "POST", body: JSON.stringify({ model: id }) })
      if (!j) continue
      const x = info.get(id)
      if (Array.isArray(j.capabilities)) x.tools = j.capabilities.includes("tools")
      if (Array.isArray(j.capabilities)) (x.vision = j.capabilities.includes("vision")), (x.visionSource = "endpoint")
      else if (j.projector_info || /clip|mllama/.test(JSON.stringify(j.details?.families ?? []))) (x.vision = true), (x.visionSource = "endpoint")
      const native = Number(Object.entries(j.model_info ?? {}).find(([k]) => k.endsWith(".context_length"))?.[1]) || 0
      const param = Number(/(?:^|\n)\s*num_ctx\s+(\d+)/.exec(String(j.parameters ?? ""))?.[1]) || 0
      const ps = Number(loaded.find((m) => m?.name === id || m?.model === id)?.context_length) || 0
      const runtime = param || ps
      if (!x.context && runtime > 0) (x.context = native ? Math.min(native, runtime) : runtime), (x.contextSource = "runtime")
    }
  }
  // llama.cpp serves one model: its /props applies to every id it lists.
  if (missing().length) {
    const j = await get(`${origin}/props`)
    if (j && typeof j.modalities?.vision === "boolean")
      for (const id of missing()) {
        const x = info.get(id)
        x.vision = j.modalities.vision
        x.visionSource = "endpoint"
        const n = Number(j.default_generation_settings?.n_ctx)
        if (!x.context && n > 0) x.context = n
      }
  }
  for (const id of missing()) {
    const g = guessVision(id)
    const x = info.get(id)
    x.vision = g ?? false
    x.visionSource = "guess"
  }
  return Object.fromEntries(info)
}
