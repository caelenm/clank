// What happens when a conversation gets long, per model endpoint (Settings → Model endpoints):
//
//   mode         "summarize": at the limit a model reads the whole conversation and writes a summary;
//                the chat goes on from that, the user's own messages word for word, and the last
//                stretch of work as it was. Default for remote endpoints.
//                "trim": old tool output is shortened in place, with no model call. Default for
//                self-hosted ones, whose prompt cache it keeps.
//   limit        the most input tokens one request should carry. Every step of an agent loop sends
//                the conversation again, so this is what a long task costs per step. A model with a
//                smaller window stays inside that.
//   summarizer   "<providerID>/<model>" that writes the summaries; "" for the chat's own model.
//
// The summarizer gets the whole conversation, code included. Picking one on someone else's service
// needs a yes, kept as that service's address (`summarizerURL`): at another address it is asked
// again, and until then the chat's own model does the work. Secrets are masked on the way there
// (sandboxproxy.mjs), and a chat with replies from another endpoint stays with its own model.
//
// The server does all of it (patches/0007 and 0008), from the file `contextFile` writes.
import { REPLAY_MODES } from "./efficiency.mjs"
import { UserError, endpointHosting } from "./settings.mjs"

export const CONTEXT = {
  modes: ["summarize", "trim"],
  limit: { min: 16_000, max: 1_000_000, default: 64_000 },
  // 0 turns the pause off.
  pauseAfter: { min: 10, max: 1_000, default: 100 },
}

export const defaultContext = (endpoint) => ({
  mode: endpointHosting(endpoint) === "self" ? "trim" : "summarize",
  limit: CONTEXT.limit.default,
  summarizer: "",
  summarizerURL: "",
})

/** An endpoint's context settings from a save. `current` is undefined for a new endpoint. */
export function normalizeContext(input, current, endpoint) {
  const next = { ...defaultContext(endpoint), ...current }
  if (input?.mode !== undefined) {
    if (!CONTEXT.modes.includes(input.mode)) throw new UserError("When the conversation gets long: summarize or trim")
    next.mode = input.mode
  }
  if (input?.limit !== undefined) {
    const { min, max } = CONTEXT.limit
    const limit = input.limit === null || input.limit === "" ? NaN : Number(input.limit)
    if (!Number.isInteger(limit) || limit < min || limit > max)
      throw new UserError(`Context limit: ${min.toLocaleString("en-US")} to ${max.toLocaleString("en-US")} tokens`)
    next.limit = limit
  }
  if (input?.summarizer !== undefined) next.summarizer = String(input.summarizer ?? "").trim()
  if (input?.summarizerURL !== undefined) next.summarizerURL = String(input.summarizerURL ?? "").trim().replace(/\/+$/, "")
  if (!next.summarizer) next.summarizerURL = ""
  return next
}

/** What the settings before 0.4.37 held for this: a slider, savings modes, a helper with its own approval and prices. */
const OLD_FIELDS = ["efficiency", "retained", "remoteSince", "deviceGroup", "localProfile", "savingsMode", "helperMaxOutput", "compactor", "helperApproval", "helperPricing"]
/** The old slider, as tokens. 50% was what everyone got, so it becomes the new default; any other value was a choice. */
function oldTarget({ retained, models = [] }) {
  if (!Number.isInteger(retained) || retained === 50) return undefined
  const window = Math.max(0, ...models.map((m) => Number(m.context) || 0))
  if (retained >= 100) return window ? Math.min(CONTEXT.limit.max, Math.max(CONTEXT.limit.min, window)) : undefined
  return Math.max(CONTEXT.limit.min, Math.round((64_000 * retained) / 100))
}
const OLD_PROFILES = { light: 16_384, balanced: 32_768, fast: 131_072 }

/** A stored endpoint with context settings, made from the old ones when it has none. */
export function migrateContext(endpoint, endpoints) {
  const next = Object.fromEntries(Object.entries(endpoint).filter(([key]) => !OLD_FIELDS.includes(key)))
  if (next.context) return next
  const context = defaultContext(endpoint)
  if (context.mode === "trim") context.limit = OLD_PROFILES[endpoint.localProfile] ?? context.limit
  else context.limit = oldTarget(endpoint) ?? context.limit
  // The old approval was for excerpts. A summarizer on the user's own machine stays; another service is asked for again.
  const target = endpoint.compactor && endpoints.find(({ providerID }) => endpoint.compactor.startsWith(`${providerID}/`))
  if (context.mode === "summarize" && target && endpointHosting(target.endpoint) === "self") context.summarizer = endpoint.compactor
  return { ...next, context }
}

/**
 * Whether the picked summarizer can be used now: undefined when it can (or none is picked), else why the chat's own
 * model does it instead: "gone", "approval" or "offline".
 */
export function summarizerProblem({ providerID, endpoint }, endpoints, offline) {
  const ref = endpoint.context?.summarizer
  if (!ref) return undefined
  const target = endpoints.find((e) => ref.startsWith(`${e.providerID}/`))
  const model = target && ref.slice(target.providerID.length + 1)
  if (!target?.endpoint.baseURL || !(target.endpoint.models ?? []).some((m) => m.id === model)) return "gone"
  if (target.providerID === providerID || endpointHosting(target.endpoint) === "self") return undefined
  if (endpoint.context.summarizerURL !== target.endpoint.baseURL) return "approval"
  return offline ? "offline" : undefined
}

/** What the server reads (OPENCODE_CONTEXT_TRIM_FILE, patches/0008). `endpoints`: `{ providerID, endpoint }`. */
export function contextFile({ pauseAfter = CONTEXT.pauseAfter.default } = {}, endpoints = [], offline = false) {
  const used = endpoints.filter(({ endpoint }) => endpoint?.baseURL)
  const local = used.filter(({ endpoint }) => endpointHosting(endpoint) === "self").map(({ providerID }) => providerID)
  const policy = Object.fromEntries(
    used.map((e) => {
      const { mode, limit, summarizer } = e.endpoint.context ?? defaultContext(e.endpoint)
      const model = mode === "summarize" && summarizer && !summarizerProblem(e, endpoints, offline) ? { model: summarizer } : {}
      return [e.providerID, { mode, limit, ...model }]
    }),
  )
  // What each remote model takes in place of earlier steps' reasoning (efficiency.mjs probeReasoning).
  const replay = Object.fromEntries(
    used
      .filter(({ providerID }) => !local.includes(providerID))
      .flatMap(({ providerID, endpoint }) =>
        Object.entries(endpoint.replay ?? {})
          .filter(([, r]) => REPLAY_MODES.includes(r?.mode))
          .map(([model, r]) => [`${providerID}/${model}`, r.mode]),
      ),
  )
  return JSON.stringify({ local, pauseAfter, policy, replay }) + "\n"
}

/** Settings that hold for every endpoint: how many steps one message may take before the agent stops to ask. */
export function normalizeCompaction(input, current) {
  const next = { pauseAfter: current?.pauseAfter ?? CONTEXT.pauseAfter.default }
  if (input?.pauseAfter !== undefined) {
    const { min, max } = CONTEXT.pauseAfter
    const steps = input.pauseAfter === null || input.pauseAfter === "" ? NaN : Number(input.pauseAfter)
    if (!Number.isInteger(steps) || (steps !== 0 && (steps < min || steps > max))) throw new UserError(`Pause after: 0 (never) or ${min} to ${max} steps`)
    next.pauseAfter = steps
  }
  return next
}
