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
import { UserError, endpointHosting, parseUrl } from "./settings.mjs"

export const SUBAGENT_AGENTS = ["general", "explore"]
export const SUBAGENT_LIMITS = { min: 1, max: 8, default: 4 }
// "Pay per input token" endpoints (NanoGPT's subscription, most API plans): every agent step
// re-sends the whole conversation, so a long session costs steps × context. These are trimmed
// like a local model's, to at most `contextCap` tokens a request (0: the model's own window).
export const BUDGET = { min: 8000, max: 1_000_000, default: 48000 }

/** An endpoint's payPerInput and contextCap, from the form (kept from `current` when left out). */
export function normalizeBudget(raw, current = {}) {
  const payPerInput = raw.payPerInput !== undefined ? Boolean(raw.payPerInput) : Boolean(current.payPerInput)
  let cap = raw.contextCap !== undefined ? raw.contextCap : current.contextCap
  if (cap === undefined || cap === null || cap === "") cap = payPerInput ? BUDGET.default : 0
  cap = Number(cap)
  if (!Number.isInteger(cap) || (cap !== 0 && (cap < BUDGET.min || cap > BUDGET.max)))
    throw new UserError(`Context cap: 0 (the model's window) or ${BUDGET.min} to ${BUDGET.max} tokens`)
  return payPerInput ? { payPerInput, contextCap: cap } : {}
}

export const COMPACTION = { percent: { min: 50, max: 99, default: 90 }, keep: 20000, minContext: 60000, strategies: ["auto", "trim", "summarize"] }

const DENY_SUBAGENT = { action: "subagent", resource: "*", effect: "deny" }
const DENY_SEARXNG = { action: "clank_web_search", resource: "*", effect: "deny" }
const ours = (r) => r?.effect === "deny" && r?.resource === "*" && (r.action === DENY_SUBAGENT.action || r.action === DENY_SEARXNG.action)

export function normalizeSubagents(input, current) {
  const next = { ...current }
  if (input.enabled !== undefined) next.enabled = Boolean(input.enabled)
  if (input.max !== undefined) {
    const max = Number(input.max)
    if (!Number.isInteger(max) || max < SUBAGENT_LIMITS.min || max > SUBAGENT_LIMITS.max) throw new UserError(`At most ${SUBAGENT_LIMITS.min} to ${SUBAGENT_LIMITS.max} subagents at once`)
    next.max = max
  }
  if (input.model !== undefined) {
    const model = String(input.model).trim()
    if (model.length > 200 || /[\s"{}]/.test(model)) throw new UserError("Pick a model from the list")
    next.model = model
  }
  return next
}

export function normalizeCompaction(input, current, models = []) {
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
  if (input.model !== undefined) {
    const model = String(input.model).trim()
    if (model.length > 200 || /[\s"{}]/.test(model)) throw new UserError("Pick a model from the list")
    // A "<providerID>/<model>" of any endpoint, or a bare id of the first one.
    if (model && !models.some((m) => m.id === model || m.ref === model)) throw new UserError("Pick a model from the list")
    next.model = model
  }
  return next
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
export function featureConfig(config, { subagents, search, compaction, endpoint, providerID, refs = [] }) {
  const models = endpoint?.models ?? []
  // Picks are "<providerID>/<model>" of any endpoint (or, from before, a bare id of the first one).
  const known = new Set(refs)
  const clanks = (ref) => String(ref ?? "").startsWith(`${providerID}/`) || String(ref ?? "").startsWith(`${providerID}-`)
  const resolve = (pick) => (!pick ? undefined : known.has(pick) || (clanks(pick) && !models.some((m) => m.id === pick)) ? pick : `${providerID}/${pick}`)
  const next = { ...config }
  const searxng = search.provider === "searxng" && Boolean(search.searxngURL)
  const top = (config.permissions ?? []).filter((r) => !ours(r))
  if (!subagents.enabled) top.push(DENY_SUBAGENT)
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
  // The subagents' model: set when picked, removed when clank set it before and it isn't any more.
  const wanted = subagents.enabled ? resolve(subagents.model) : undefined
  for (const id of SUBAGENT_AGENTS) {
    const a = { ...(agents[id] ?? {}) }
    if (wanted) a.model = wanted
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
 * What the server's context strategy file holds: the strategy, the provider ids of self-hosted
 * endpoints (always trimmed, never summarized: patches/0008), and the local small model.
 */
export function contextTrimFile(compaction, endpoints = [], smallLocal = "") {
  const strategy = COMPACTION.strategies.includes(compaction?.strategy) ? compaction.strategy : "auto"
  const local = endpoints.filter(({ endpoint }) => endpoint?.baseURL && endpointHosting(endpoint) === "self").map(({ providerID }) => providerID)
  // The server titles local sessions with this model only if it is itself on a local endpoint.
  const localSmall = smallLocal && local.some((id) => smallLocal.startsWith(`${id}/`)) ? smallLocal : ""
  // Pay-per-input endpoints: trimmed whatever the strategy, to their cap (patches/0009).
  const budget = Object.fromEntries(
    endpoints.filter(({ endpoint }) => endpoint?.baseURL && endpoint.payPerInput).map(({ providerID, endpoint }) => [providerID, Number(endpoint.contextCap) || 0]),
  )
  return JSON.stringify({ strategy, local, localSmall, budget }) + "\n"
}

/** What the server's subagent limit file holds. */
export const subagentLimitFile = (subagents) => JSON.stringify({ max: subagents.enabled ? subagents.max : 0 }) + "\n"
