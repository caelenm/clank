// Settings → Agents (subagents), Search and compaction: what they change in the user's
// opencode.json, and the files the server reads.
//
//   subagents   off: the `subagent` tool is denied for every agent. On: opencode's General and
//               Explore subagents may run, with their own model if one is picked, at most `max`
//               at once per session (OPENCODE_SUBAGENT_LIMIT_FILE, read by patches/0003).
//   search      builtin: opencode's own web search (needs internet on). searxng: the user's
//               SearXNG instance, through clank's `web_search` tool; its host is always reachable
//               and opencode's own search is turned off.
//   compaction  opencode's own: `buffer` is the room kept free, so 90% (buffer "10%") compacts
//               once the model's history is 90% full, and `keep` is the most tail it keeps verbatim.
//               What is left (summary and tail) stays under 25% of the model's window, or 16k
//               tokens when the window is unknown (OPENCODE_COMPACTION_TARGET, patches/0004).
//               The summary model is opencode's `compaction` agent's model, picked here (the
//               cheapest by input rate) unless the user picks one.
//   strategy    how history is kept short. "trim" drops and shortens old turns with no model call
//               and keeps the prompt's start unchanged between trims, so a local server reuses
//               its prompt cache (patches/0007, after hdoer/opencode-context-trimmer, MIT);
//               "summarize" is the compaction above; "auto" trims self-hosted endpoints and
//               summarizes remote ones. The server reads it from OPENCODE_CONTEXT_TRIM_FILE.
//   efficiency  input token efficiency mode, an opt-in per endpoint (`endpoint.efficiency`), for APIs
//               that bill input tokens and give output away. Off, an endpoint works as before 0.4.31
//               (remote ones summarized under "auto"). On (patches/0011, with 0008 to 0010):
//   budget      the most input tokens one request to the endpoint may carry (patches/0008). "auto"
//               trims it every request to stay under, and fresh tool output is sized to it
//               (patches/0010): every step of an agent loop resends the whole conversation, so on
//               an API billed per input token this is what a prompt costs. 0 = off.
//   promptBudget  the most input tokens all the steps of one prompt may use; past it the model
//               answers with tools off and the user says "continue" (patches/0009).
//   reader      a self-hosted model that reads big tool results first and runs explore (0011).
//   replay      what each model of the endpoint takes in place of earlier steps' reasoning, asked by
//               the gateway (efficiency.mjs probeReasoning) and stored on the endpoint; "full" until asked.
import { REPLAY_MODES } from "./efficiency.mjs"
import { UserError, endpointHosting, llmProxyUrl, parseUrl } from "./settings.mjs"

export const SUBAGENT_AGENTS = ["general", "explore"]
export const SUBAGENT_LIMITS = { min: 1, max: 8, default: 4 }
export const COMPACTION = {
  percent: { min: 50, max: 99, default: 90 },
  keep: 20000,
  minContext: 60000,
  strategies: ["auto", "trim", "summarize"],
  // 0 turns either off.
  budget: { min: 8000, max: 1000000, default: 24000 },
  promptBudget: { min: 20000, max: 20000000, default: 300000 },
}

const DENY_SUBAGENT = { action: "subagent", resource: "*", effect: "deny" }
const DENY_SEARXNG = { action: "clank_web_search", resource: "*", effect: "deny" }
/** With subagents off, explore still runs when it is on the self-hosted reader (efficiency mode). */
const ALLOW_EXPLORE = { action: "subagent", resource: "explore", effect: "allow" }
/**
 * clank's own tools a coding turn rarely needs. 0.4.31 denied them to the Code agents here; since
 * 0.4.32 only endpoints in efficiency mode leave them out (patches/0011), and a deny from before is
 * taken back.
 */
export const CODE_DROPPED = ["clank_kiwix_search", "clank_kiwix_list", "clank_render_preview", "clank_pack_list", "clank_doctor"]
const CODE_AGENTS = ["build", "plan"]
const OUR_ACTIONS = new Set([DENY_SUBAGENT.action, DENY_SEARXNG.action, ...CODE_DROPPED])
const ours = (r) =>
  (r?.effect === "deny" && r?.resource === "*" && OUR_ACTIONS.has(r.action)) ||
  (r?.effect === ALLOW_EXPLORE.effect && r?.action === ALLOW_EXPLORE.action && r?.resource === ALLOW_EXPLORE.resource)

export function normalizeSubagents(input, current) {
  const next = { ...current }
  if (input.enabled !== undefined) next.enabled = Boolean(input.enabled)
  if (input.max !== undefined) {
    const max = Number(input.max)
    if (!Number.isInteger(max) || max < SUBAGENT_LIMITS.min || max > SUBAGENT_LIMITS.max) throw new UserError(`At most ${SUBAGENT_LIMITS.min} to ${SUBAGENT_LIMITS.max} subagents at once`)
    next.max = max
  }
  for (const role of ["explore", "reviewer"]) {
    if (input[role] === undefined) continue
    const pick = String(input[role]).trim()
    if (pick.length > 200 || /[\s"{}]/.test(pick)) throw new UserError("Pick a model from the list")
    next[role] = pick
  }
  if (input.model !== undefined) {
    const model = String(input.model).trim()
    if (model.length > 200 || /[\s"{}]/.test(model)) throw new UserError("Pick a model from the list")
    next.model = model
  }
  return next
}

export function normalizeCompaction(input, current, models = [], selfRefs = []) {
  const next = { ...current }
  if (input.auto !== undefined) next.auto = Boolean(input.auto)
  if (input.strategy !== undefined) {
    if (!COMPACTION.strategies.includes(input.strategy)) throw new UserError("Strategy must be auto, trim or summarize")
    next.strategy = input.strategy
  }
  if (input.percent !== undefined) {
    const percent = Number(input.percent)
    const { min, max } = COMPACTION.percent
    if (!Number.isInteger(percent) || percent < min || percent > max) throw new UserError(`Compact at ${min}% to ${max}% of the model's context`)
    next.percent = percent
  }
  for (const key of ["budget", "promptBudget"]) {
    if (input[key] === undefined) continue
    const n = input[key] === null || input[key] === "" ? NaN : Number(input[key])
    const { min, max } = COMPACTION[key]
    const what = key === "budget" ? "Input per request" : "Input per prompt"
    if (!Number.isInteger(n) || (n !== 0 && (n < min || n > max)))
      throw new UserError(`${what}: 0 (off) or ${min.toLocaleString("en-US")} to ${max.toLocaleString("en-US")} tokens`)
    next[key] = n
  }
  if (input.model !== undefined) {
    const model = String(input.model).trim()
    if (model.length > 200 || /[\s"{}]/.test(model)) throw new UserError("Pick a model from the list")
    // A "<providerID>/<model>" of any endpoint, or a bare id of the first one.
    if (model && !models.some((m) => m.id === model || m.ref === model)) throw new UserError("Pick a model from the list")
    next.model = model
  }
  if (input.reader !== undefined) {
    const reader = String(input.reader ?? "").trim()
    if (reader && !selfRefs.includes(reader)) throw new UserError("Reader: pick a model of a self-hosted endpoint")
    next.reader = reader
  }
  return next
}

/**
 * The self-hosted model that reads big tool results for endpoints in efficiency mode and runs
 * the explore subagent: `{ ref, providerID, model, baseURL, context }`, or undefined when none is
 * picked, no endpoint is in the mode, or the pick isn't a self-hosted endpoint's model any more.
 */
export function readerModel(compaction, endpoints = [], sandboxUrl = "") {
  const ref = String(compaction?.reader ?? "")
  if (!ref || !endpoints.some(({ endpoint }) => endpoint?.baseURL && endpoint.efficiency)) return undefined
  const host = endpoints.find(({ providerID }) => ref.startsWith(`${providerID}/`))
  if (!host?.endpoint?.baseURL || endpointHosting(host.endpoint) !== "self") return undefined
  const model = ref.slice(host.providerID.length + 1)
  const info = (host.endpoint.models ?? []).find((m) => m.id === model)
  if (!info) return undefined
  const baseURL = sandboxUrl ? llmProxyUrl(sandboxUrl, host.providerID) : host.endpoint.baseURL
  return { ref, providerID: host.providerID, model, baseURL, context: Number(info.context) || 0 }
}

/**
 * The summary model automatic compaction uses: the cheapest by input rate ($/M), then the small
 * model, then the default one. A model whose context window is known to be under
 * COMPACTION.minContext is skipped for the next one that fits the summary request.
 */
export function compactionModel(endpoint) {
  const models = (endpoint?.models ?? []).filter((m) => m.id)
  const rate = (m) => (m.ratesSource === "endpoint" && Number(m.rates?.input) > 0 ? Number(m.rates.input) : Infinity)
  const priced = models.filter((m) => rate(m) < Infinity).sort((a, b) => rate(a) - rate(b))
  const order = []
  for (const id of [...priced.map((m) => m.id), endpoint?.smallModel, endpoint?.defaultModel, ...models.map((m) => m.id)]) {
    if (id && !order.includes(id)) order.push(id)
  }
  if (!order.length) return ""
  const fits = (id) => Number(models.find((m) => m.id === id)?.context) >= COMPACTION.minContext
  const first = order[0]
  const window = Number(models.find((m) => m.id === first)?.context)
  if (window > 0 && window < COMPACTION.minContext) return order.slice(1).find(fits) ?? first
  return first
}

export function normalizeSearch(input, current) {
  const next = { ...current }
  if (input.provider !== undefined) {
    if (!["builtin", "searxng"].includes(input.provider)) throw new UserError("provider must be builtin or searxng")
    next.provider = input.provider
  }
  if (input.searxngURL !== undefined) {
    const text = String(input.searxngURL).trim()
    if (text) {
      const url = parseUrl(text)
      if (!url) throw new UserError("SearXNG URL must be an http(s) URL, e.g. http://searxng_web_1:8080")
      next.searxngURL = url.href.replace(/\/+$/, "")
    } else next.searxngURL = ""
  }
  if (next.provider === "searxng" && !next.searxngURL) throw new UserError("Enter your SearXNG URL first")
  return next
}

/** opencode.json with clank's subagent, search and compaction settings applied; the rest is kept. */
export function featureConfig(config, { subagents, search, compaction, endpoint, providerID, refs = [], reader }) {
  const models = endpoint?.models ?? []
  // Picks are "<providerID>/<model>" of any endpoint (or, from before, a bare id of the first one).
  const known = new Set(refs)
  const clanks = (ref) => String(ref ?? "").startsWith(`${providerID}/`) || String(ref ?? "").startsWith(`${providerID}-`)
  const resolve = (pick) => (!pick ? undefined : known.has(pick) || (clanks(pick) && !models.some((m) => m.id === pick)) ? pick : `${providerID}/${pick}`)
  const next = { ...config }
  const searxng = search.provider === "searxng" && Boolean(search.searxngURL)
  const top = (config.permissions ?? []).filter((r) => !ours(r))
  if (!subagents.enabled) top.push(DENY_SUBAGENT)
  // The last matching rule wins: explore alone stays allowed when it runs on the reader.
  if (!subagents.enabled && reader) top.push(ALLOW_EXPLORE)
  if (!searxng) top.push(DENY_SEARXNG)
  if (top.length) next.permissions = top
  else delete next.permissions

  const agents = { ...(config.agents ?? {}) }
  // Chat allows clank_* in its own rules, so it needs its own deny for web_search.
  for (const id of ["chat"]) {
    const kept = (agents[id]?.permissions ?? []).filter((r) => !ours(r))
    const list = searxng ? kept : [...kept, DENY_SEARXNG]
    if (list.length) agents[id] = { ...(agents[id] ?? {}), permissions: list }
    else if (agents[id]) {
      const { permissions: _, ...rest } = agents[id]
      if (Object.keys(rest).length) agents[id] = rest
      else delete agents[id]
    }
  }
  // Code agents: 0.4.31's denies of CODE_DROPPED taken back (efficiency mode drops them per request now).
  for (const id of CODE_AGENTS) {
    if (!agents[id]?.permissions) continue
    const kept = agents[id].permissions.filter((r) => !ours(r))
    if (kept.length) agents[id] = { ...agents[id], permissions: kept }
    else {
      const { permissions: _, ...rest } = agents[id]
      if (Object.keys(rest).length) agents[id] = rest
      else delete agents[id]
    }
  }
  // The subagents' model: set when picked, removed when clank set it before and it isn't any more.
  // Explore runs on the self-hosted reader when there is one: reading code costs no paid input there.
  const wanted = subagents.enabled ? resolve(subagents.model) : undefined
  for (const id of SUBAGENT_AGENTS) {
    const a = { ...(agents[id] ?? {}) }
    const explore = subagents.enabled && known.has(subagents.explore) ? subagents.explore : reader?.ref
    const pick = id === "explore" && explore ? explore : wanted
    if (pick) a.model = pick
    else if (clanks(a.model)) delete a.model
    if (Object.keys(a).length) agents[id] = a
    else delete agents[id]
  }
  // Compaction: opencode's own; its summary model is the compaction agent's.
  if (compaction) {
    const percent = compaction.percent ?? COMPACTION.percent.default
    const keep = { ...(config.compaction?.keep ?? {}), tokens: COMPACTION.keep }
    next.compaction = { ...(config.compaction ?? {}), auto: compaction.auto !== false, buffer: `${100 - percent}%`, keep }
    const auto = compactionModel(endpoint)
    const summary = resolve(compaction.model) ?? (auto ? `${providerID}/${auto}` : undefined)
    const a = { ...(agents.compaction ?? {}) }
    // Clank's own pick (a model of one of its endpoints, or none) is updated and taken back again;
    // a model set by hand in Permissions stays.
    const theirs = Boolean(a.model) && !clanks(a.model)
    if (summary && !theirs) a.model = summary
    else if (!summary && !theirs) delete a.model
    if (Object.keys(a).length) agents.compaction = a
    else delete agents.compaction
  }
  if (Object.keys(agents).length) next.agents = agents
  else delete next.agents

  if (searxng) next.websearch = false
  else if (next.websearch === false) delete next.websearch
  return next
}

/**
 * What the server's context strategy file holds: the strategy, and the provider ids of
 * self-hosted endpoints (the ones "auto" trims).
 */
export function contextTrimFile(compaction, endpoints = [], reader) {
  const strategy = COMPACTION.strategies.includes(compaction?.strategy) ? compaction.strategy : "auto"
  const local = endpoints.filter(({ endpoint }) => endpoint?.baseURL && endpointHosting(endpoint) === "self").map(({ providerID }) => providerID)
  const count = (value, fallback) => (Number.isInteger(value) && value >= 0 ? value : fallback)
  const budget = count(compaction?.budget, COMPACTION.budget.default)
  const promptBudget = count(compaction?.promptBudget, COMPACTION.promptBudget.default)
  // Input token efficiency mode (patches/0011): its endpoints, what each takes in place of earlier reasoning, and the reader.
  const inMode = endpoints.filter(({ endpoint }) => endpoint?.baseURL && endpoint.efficiency)
  const efficient = inMode.map(({ providerID }) => providerID)
  const profiles = Object.fromEntries(endpoints.filter(({ providerID, endpoint }) => local.includes(providerID) && ["light", "balanced", "fast"].includes(endpoint.localProfile))
    .map(({ providerID, endpoint }) => [providerID, endpoint.localProfile]))
  const savings = Object.fromEntries(inMode.filter(({ endpoint }) => endpoint.retained || ["high", "max"].includes(endpoint.savingsMode))
    .map(({ providerID, endpoint }) => [providerID, endpoint.retained ?? endpoint.savingsMode]))
  const replay = Object.fromEntries(
    inMode.flatMap(({ providerID, endpoint }) =>
      Object.entries(endpoint.replay ?? {})
        .filter(([, r]) => REPLAY_MODES.includes(r?.mode))
        .map(([model, r]) => [`${providerID}/${model}`, r.mode]),
    ),
  )
  const read = reader ? { reader: { baseURL: reader.baseURL, model: reader.model, context: reader.context } } : {}
  return JSON.stringify({ strategy, local, budget, promptBudget, efficient, replay, ...(Object.keys(profiles).length && { profiles }), ...(Object.keys(savings).length && { savings }), ...read }) + "\n"
}

/** What the server's subagent limit file holds. */
/** With subagents off, `exploreOnly` (explore on the reader) still lets two run at once. */
export const subagentLimitFile = (subagents, exploreOnly = false) =>
  JSON.stringify({ max: subagents.enabled ? subagents.max : exploreOnly ? 2 : 0 }) + "\n"
