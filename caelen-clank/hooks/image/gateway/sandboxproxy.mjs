// The gateway's sandbox-side port: how the agent's container uses the model endpoints and git
// remotes without ever holding their keys and tokens.
//
//   /llm/<providerID>/<path>   -> that endpoint's URL + <path>, with its API key and headers; the
//                                 OpenAI-compatible model calls only (chat/completions,
//                                 completions, embeddings, models), not the rest of what the key
//                                 can do (files, fine-tunes, batches, account settings)
//   /git/<remoteID>/<path>     -> that remote's URL + <path>, with its token; git's smart HTTP
//                                 and Git LFS only (info/refs, git-upload-pack, git-receive-pack,
//                                 info/lfs/...), not the host's web pages or API
//   /mcp/<id>/<path>           -> that remote MCP server's origin + <path>, with its saved headers
//                                 and its OAuth token (mcp.mjs, mcpoauth.mjs); its own host only
//
// opencode's provider blocks point at /llm/ (settings.mjs providerBlock), and git reaches
// remotes through /git/ (gitconfig url.insteadOf), so the keys stay in the gateway's state volume,
// which the agent's container doesn't mount. The agent can still use them, through this port, for
// what they're for (a model call, a push); it can't read them, so it can't take them anywhere else.
//
// Only clank's server container may connect (by its address on the sandbox network), not the
// other containers there: the mcp container runs third-party MCP servers, which must not spend the
// model key or push with the git token. Requests go out with the gateway's own fetch, so the
// network kill switch (killswitch.mjs) applies.
import http from "node:http"
import { Readable } from "node:stream"
import { normalizeAddress } from "./netguard.mjs"
import { endpointHosting, parseUrl } from "./settings.mjs"
import { createCompactor } from "./compact.mjs"
import { meter } from "./usage.mjs"
import { inputBreakdown, requestCopy } from "./efficiency.mjs"

const HOP = new Set(["connection", "keep-alive", "proxy-connection", "proxy-authorization", "transfer-encoding", "upgrade", "te", "trailer", "host", "content-length"])
// Never forwarded from the sandbox: credentials are the gateway's to add.
const DROP = new Set([...HOP, "x-clank-trimmed-input", "authorization", "cookie", "x-api-key", "api-key"])

/** git's smart HTTP and Git LFS, relative to the remote's URL (owner/repo(.git)/...). */
export function gitPathAllowed(rest, search) {
  if (/(^|\/)info\/refs$/.test(rest)) return /^\?service=git-(upload|receive)-pack$/.test(search)
  if (/(^|\/)git-(upload|receive)-pack$/.test(rest)) return search === ""
  return /(^|\/)info\/lfs\/(objects\/batch|locks(\/.*)?)$/.test(rest)
}

/** The model calls an OpenAI-compatible endpoint takes, relative to its URL (.../v1). */
export function llmPathAllowed(rest) {
  return /^(chat\/completions|completions|embeddings|models(\/.+)?)$/.test(rest)
}

/**
 * Where a sandbox request goes, or a [status, message] refusal. `endpoints` are settings'
 * public endpoints, `remote(id)` a saved git remote.
 */
export function route(url, { endpoints, remote, mcp = () => undefined }) {
  const m = /^\/(llm|git|mcp)\/([\w.-]{1,100})\/(.*)$/.exec(url.pathname)
  if (!m) return [404, "not found"]
  const [, kind, id, rest] = m
  // URL parsing already resolved ./ and ../, so `rest` stays under the base path.
  if (rest.split("/").some((seg) => seg === ".." || seg === "." || /%2e/i.test(seg) || /%2f/i.test(seg))) return [400, "bad path"]
  if (kind === "llm") {
    const e = endpoints.find((x) => x.providerID === id)
    const base = e && parseUrl(e.baseURL)
    if (!base) return [404, `no model endpoint ${id}`]
    if (!llmPathAllowed(rest)) return [403, "only model calls go through here"]
    return { kind, target: new URL(`${base.href.replace(/\/+$/, "")}/${rest}${url.search}`), endpoint: e }
  }
  if (kind === "mcp") {
    const server = mcp(id)
    const base = server && parseUrl(server.url)
    if (!base) return [404, `no remote MCP server ${id}`]
    // The server's own host only: <path> is a path on it (its MCP endpoint, a legacy SSE message URL).
    return { kind, target: new URL(`${base.origin}/${rest}${url.search}`), server }
  }
  const r = remote(id)
  const base = r && parseUrl(r.baseURL)
  if (!base) return [404, `no git remote ${id}`]
  if (!gitPathAllowed(rest, url.search)) return [403, "only git's own requests go through here"]
  return { kind, target: new URL(`${base.href.replace(/\/+$/, "")}/${rest}${url.search}`), remote: r }
}

/** `fromServer(address)` says whether a connection comes from clank's server container. */
/** Model calls whose responses carry token usage. */
const METERED = /\/(chat\/completions|completions)$/

// Keep schemas and permissions intact for tool-capable models. Only adjust
// optional calls, never silently drop a required tool or break a tool pair.
export function adaptLocalRequest(endpoint, payload) {
  if (endpointHosting(endpoint) !== "self" || !Array.isArray(payload?.messages) || !payload.tools?.length) return false
  const facts = endpoint.models?.find(m => m.id === payload.model)
  if (facts?.tools === false) {
    if (payload.tool_choice && !["auto","none"].includes(payload.tool_choice)) return false
    if (payload.messages.some(m => m.role === "tool" || m.tool_calls?.length)) return false
    delete payload.tools
    delete payload.tool_choice
    delete payload.parallel_tool_calls
    return true
  }
  if (endpoint.localProfile !== "light" && !(facts?.context > 0 && facts.context < 8192)) return false
  payload.parallel_tool_calls = false
  const guidance = "Use one tool at a time. Outline files before reading targeted ranges. Make small changes, check each result and change approach after a failed call."
  const first = payload.messages[0]
  if (first?.role === "system" && typeof first.content === "string") first.content += "\n" + guidance
  else payload.messages.unshift({role:"system",content:guidance})
  return true
}

/** `usage` (usage.mjs) records the input tokens each model call used. */
export function createSandboxProxy({ port = 8090, settings, mcp, oauth, usage, store, helper, instructions, checkpoints, fromServer, log = console, fetchImpl = (...a) => globalThis.fetch(...a) }) {
  const compactor = helper ?? createCompactor({ settings, usage, fetchImpl, store })
  const server = http.createServer(async (req, res) => {
    const fail = (status, message) => {
      if (!res.headersSent) res.writeHead(status, { "content-type": "text/plain; charset=utf-8" })
      res.end(message)
    }
    if (!(await Promise.resolve().then(() => fromServer(req.socket.remoteAddress)).catch(() => false))) {
      log.warn?.(`sandbox port: refused ${req.method} from ${normalizeAddress(req.socket.remoteAddress)}`)
      return fail(403, "forbidden")
    }
    let url
    try {
      url = new URL(req.url ?? "/", "http://sandbox")
    } catch {
      return fail(400, "bad request")
    }
    const r = route(url, { endpoints: settings.endpoints(), remote: settings.remote, mcp: (id) => mcp?.remote(id) })
    if (Array.isArray(r)) return fail(...r)

    const headers = {}
    for (const [k, v] of Object.entries(req.headers)) if (!DROP.has(k) && v !== undefined) headers[k] = Array.isArray(v) ? v.join(", ") : v
    if (r.kind === "llm") {
      for (const [k, v] of Object.entries(r.endpoint.headers ?? {})) headers[k.toLowerCase()] = v
      const key = settings.apiKey(r.endpoint.id)
      if (key) headers.authorization = `Bearer ${key}`
    } else if (r.kind === "mcp") {
      for (const [k, v] of Object.entries(r.server.headers ?? {})) headers[k] = v
      const bearer = oauth ? await oauth.token(r.server.id).catch((error) => (log.warn?.(`sandbox port: MCP ${r.server.id} sign-in: ${error.message}`), undefined)) : undefined
      if (bearer) headers.authorization = `Bearer ${bearer}`
    } else {
      const token = settings.token(r.remote)
      if (token) headers.authorization = "Basic " + Buffer.from(`${r.remote.username || "git"}:${token}`).toString("base64")
    }

    const controller = new AbortController()
    res.on("close", () => controller.abort())
    let up, savings, started
    const sid = req.headers["x-opencode-session-id"]
    const session = typeof sid === "string" && /^ses_[a-zA-Z0-9_-]{1,128}$/.test(sid) ? sid : undefined
    const llm = r.kind === "llm" && req.method === "POST" && /\/chat\/completions$/.test(r.target.pathname)
    if (llm && session && checkpoints) res.once("finish", () => checkpoints.schedule(session))
    if (llm && endpointHosting(r.endpoint) === "self") res.once("close", compactor.primaryStarted(r.endpoint))
    const hasBody = req.method !== "GET" && req.method !== "HEAD"
    // A model call's request is copied as it goes, so its input can be split up (efficiency.mjs) once the usage is in.
    const copy = usage && r.kind === "llm" && hasBody && METERED.test(r.target.pathname) ? requestCopy() : undefined
    try {
      let input = req
      const adapt = llm && endpointHosting(r.endpoint) === "self" && (r.endpoint.localProfile === "light" ||
        r.endpoint.models?.some(m => m.tools === false || (m.context > 0 && m.context < 8192)))
      if (llm && !headers["content-encoding"] && (adapt || (r.endpoint.efficiency && (r.endpoint.compactor || r.endpoint.hosting !== "self")))) {
        const chunks = []
        let size = 0
        const iterator = req.iterator({ destroyOnReturn: false })
        for await (const chunk of iterator) {
          chunks.push(chunk)
          size += chunk.length
          if (size > 4 * 1024 * 1024) break
        }
        if (size > 4 * 1024 * 1024) {
          input = Readable.from((async function* () { yield* chunks; yield* req })())
        } else {
          let raw = Buffer.concat(chunks)
          try {
            const payload = JSON.parse(raw.toString())
            const changed = adapt && adaptLocalRequest(r.endpoint, payload)
            savings = await compactor.prepare(r.endpoint, payload, controller.signal, session)
            if (changed || savings.avoided) raw = Buffer.from(JSON.stringify(payload))
            const trimmed = Number(req.headers["x-clank-trimmed-input"])
            if (r.endpoint.efficiency && Number.isSafeInteger(trimmed) && trimmed > 0 && trimmed <= 10000000) {
              savings.trimmed = trimmed
              savings.avoided += trimmed
            }
            if (savings.avoided > 0) {
              const model = r.endpoint.models?.find(m => m.id === payload.model)
              if (endpointHosting(r.endpoint) !== "self" && model?.ratesSource === "endpoint" && Number.isFinite(model.rates?.input))
                savings.estimatedUSD = savings.avoided * model.rates.input / 1e6
            }
          } catch { /* Invalid or unsupported requests pass through unchanged. */ }
          input = Readable.from([raw])
        }
      }
      started = Date.now()
      up = await fetchImpl(r.target, {
        method: req.method,
        headers,
        body: hasBody ? Readable.toWeb(copy ? input.pipe(copy.stream) : input) : undefined,
        duplex: hasBody ? "half" : undefined,
        redirect: "manual",
        signal: controller.signal,
      })
    } catch (error) {
      log.warn?.(`sandbox port: ${r.kind} ${r.target.host}: ${error.message}`)
      return fail(502, `${r.target.host} can't be reached: ${error.message}`)
    }
    const out = {}
    up.headers.forEach((v, k) => {
      if (!HOP.has(k) && k !== "set-cookie" && k !== "content-encoding") out[k] = v
    })
    // A redirect must not carry the key to wherever it points: the client sees it as is.
    res.writeHead(up.status, out)
    if (!up.body) return res.end()
    const body = Readable.fromWeb(up.body).on("error", () => res.destroy())
    if (usage && r.kind === "llm" && up.status < 300 && METERED.test(r.target.pathname)) {
      // Counted as it streams by: nothing is held back or kept but the usage numbers.
      const kind = /event-stream/.test(up.headers.get("content-type") ?? "") ? "sse" : "json"
      const local = endpointHosting(r.endpoint) === "self"
      let firstByte, firstToken
      const counted = meter(kind, (u, model) => {
        const request = u && copy ? copy.body() : undefined
        if (llm && session) instructions?.observe(session, request)
        usage.record({ providerID: r.endpoint.providerID, model, local, usage: u, ...(session && { session, elapsed: Date.now() - started, firstByte, firstToken }), ...(savings && { savings }), breakdown: request ? inputBreakdown(request, u.input, mcp?.ids?.() ?? []) : undefined })
      }, () => { firstToken = Date.now() - started })
      counted.once("data", () => { firstByte = Date.now() - started })
      return body.pipe(counted).on("error", () => res.destroy()).pipe(res)
    }
    body.pipe(res)
  })
  server.requestTimeout = 0
  server.headersTimeout = 60_000
  return {
    start: () => new Promise((resolve) => server.listen(port, "0.0.0.0", () => (log.info?.(`sandbox port :${server.address().port} (model endpoints, git and remote MCP; keys added here)`), resolve(server.address().port)))),
    close: () => server.close(),
  }
}
