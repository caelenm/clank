// Settings → Agents (subagents), Search and compaction: what they change in the user's
// opencode.json, and the files the server reads.
//
//   subagents   off: the `subagent` tool is denied for every agent. On: opencode's General and
//               Explore subagents may run, with their own model if one is picked, at most `max`
//               at once per session (OPENCODE_SUBAGENT_LIMIT_FILE, read by patches/0003).
//   search      builtin: opencode's own web search (needs internet on). searxng: the user's
//               SearXNG instance, through clank's `web_search` tool; its host is always reachable
//               and opencode's own search is turned off.
//   compaction  opencode's own: `buffer` is the room kept free, so a model whose window is smaller than
//               its endpoint's context limit compacts once its history is 90% full. When and how
//               a conversation is shortened otherwise is context.mjs.
import { UserError, parseUrl } from "./settings.mjs"

export const SUBAGENT_AGENTS = ["general", "explore"]
export const SUBAGENT_LIMITS = { min: 1, max: 8, default: 4 }
const COMPACTION = { buffer: "10%", keep: 20000 }

const DENY_SUBAGENT = { action: "subagent", resource: "*", effect: "deny" }
const DENY_SEARXNG = { action: "clank_web_search", resource: "*", effect: "deny" }
/** 0.4.31 to 0.4.36 let explore run with subagents off, on a self-hosted reader: taken back. */
const ALLOW_EXPLORE = { action: "subagent", resource: "explore", effect: "allow" }
/**
 * clank's own tools a coding turn rarely needs. 0.4.31 denied them to the Code agents here; since
 * 0.4.32 requests to remote endpoints leave them out (patches/0008), and a deny from before is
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
export function featureConfig(config, { subagents, search, endpoint, providerID, refs = [] }) {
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
  // Code agents: 0.4.31's denies of CODE_DROPPED taken back (requests to remote endpoints leave them out).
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
  const wanted = subagents.enabled ? resolve(subagents.model) : undefined
  for (const id of SUBAGENT_AGENTS) {
    const a = { ...(agents[id] ?? {}) }
    const explore = subagents.enabled && known.has(subagents.explore) ? subagents.explore : undefined
    const pick = id === "explore" && explore ? explore : wanted
    if (pick) a.model = pick
    else if (clanks(a.model)) delete a.model
    if (Object.keys(a).length) agents[id] = a
    else delete agents[id]
  }
  // Compaction: opencode's own. The summary model is per endpoint now (context.mjs), so clank's pick
  // from before goes; a model of another provider, set by hand in Permissions, stays.
  next.compaction = { ...(config.compaction ?? {}), auto: true, buffer: COMPACTION.buffer, keep: { ...(config.compaction?.keep ?? {}), tokens: COMPACTION.keep } }
  if (clanks(agents.compaction?.model)) {
    const { model: _, ...rest } = agents.compaction
    if (Object.keys(rest).length) agents.compaction = rest
    else delete agents.compaction
  }
  if (Object.keys(agents).length) next.agents = agents
  else delete next.agents

  if (searxng) next.websearch = false
  else if (next.websearch === false) delete next.websearch
  return next
}

/** What the server's subagent limit file holds. */
export const subagentLimitFile = (subagents) => JSON.stringify({ max: subagents.enabled ? subagents.max : 0 }) + "\n"
