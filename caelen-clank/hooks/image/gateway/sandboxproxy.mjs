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
import { endpointHosting, parseUrl, USER_AGENT } from "./settings.mjs"
import { meter } from "./usage.mjs"
import { inputBreakdown, MAX_REQUEST, requestCopy } from "./efficiency.mjs"
import { redactChat } from "./redact.mjs"

const HOP = new Set(["connection", "keep-alive", "proxy-connection", "proxy-authorization", "transfer-encoding", "upgrade", "te", "trailer", "host", "content-length"])
// Never forwarded from the sandbox: credentials are the gateway's to add.
const DROP = new Set([...HOP, "x-clank-outside-summary", "authorization", "cookie", "x-api-key", "api-key"])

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
const small = (endpoint) => endpoint.context?.limit > 0 && endpoint.context.limit <= 16_384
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
  if (!small(endpoint) && !(facts?.context > 0 && facts.context < 8192)) return false
  payload.parallel_tool_calls = false
  const guidance = "Use one tool at a time. Outline files before reading targeted ranges. Make small changes, check each result and change approach after a failed call."
  const first = payload.messages[0]
  if (first?.role === "system" && typeof first.content === "string") first.content += "\n" + guidance
  else payload.messages.unshift({role:"system",content:guidance})
  return true
}

/** `usage` (usage.mjs) records the input tokens each model call used. */
export function createSandboxProxy({ port = 8090, settings, mcp, oauth, usage, automations, instructions, checkpoints, fromServer, log = console, fetchImpl = (...a) => globalThis.fetch(...a) }) {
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
      // Not opencode's name. NanoGPT, for one, answers a client called opencode without the text a model
      // writes before a tool call, so the agent worked in silence. An endpoint's own headers still win.
      headers["user-agent"] = USER_AGENT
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
    let up, started
    const sid = req.headers["x-opencode-session-id"]
    const session = typeof sid === "string" && /^ses_[a-zA-Z0-9_-]{1,128}$/.test(sid) ? sid : undefined
    const llm = r.kind === "llm" && req.method === "POST" && /\/chat\/completions$/.test(r.target.pathname)
    // A scheduled task's model calls: over its spending limit, none is made (automations.mjs).
    const parentHeader = req.headers["x-opencode-parent-session-id"]
    const parent = typeof parentHeader === "string" && /^ses_[a-zA-Z0-9_-]{1,128}$/.test(parentHeader) ? parentHeader : undefined
    const task = automations && r.kind === "llm" && req.method === "POST" && session && automations.owns({ session, parent }) ? { session, parent, endpoint: r.endpoint } : undefined
    const refused = task && automations.refuse(task)
    if (refused) {
      req.resume()
      res.writeHead(403, { "content-type": "application/json" })
      return res.end(JSON.stringify({ error: { message: refused, type: "clank_automation_limit" } }))
    }
    if (llm && session && checkpoints) res.once("finish", () => checkpoints.schedule(session))
    const hasBody = req.method !== "GET" && req.method !== "HEAD"
    // A model call's request is copied as it goes, so its input can be split up (efficiency.mjs) once the usage is in.
    const copy = usage && r.kind === "llm" && hasBody && METERED.test(r.target.pathname) ? requestCopy() : undefined
    try {
      let input = req
      const adapt = llm && endpointHosting(r.endpoint) === "self" && (small(r.endpoint) ||
        r.endpoint.models?.some(m => m.tools === false || (m.context > 0 && m.context < 8192)))
      if (llm && req.headers["x-clank-outside-summary"]) {
        // A conversation on its way to a summarizer on another service (patches/0008): secrets are masked. What can't be
        // read whole is refused, and the server has the chat's own model write the summary.
        const chunks = []
        let size = 0
        for await (const chunk of req) {
          if ((size += chunk.length) > MAX_REQUEST) return fail(413, "too large to check for secrets")
          chunks.push(chunk)
        }
        let body
        try {
          body = headers["content-encoding"] ? undefined : JSON.parse(Buffer.concat(chunks).toString("utf8"))
        } catch {}
        if (!Array.isArray(body?.messages)) return fail(400, "couldn't check this request for secrets")
        input = Readable.from([Buffer.from(JSON.stringify(redactChat(body)))])
      } else if (adapt && !headers["content-encoding"]) {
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
            if (adaptLocalRequest(r.endpoint, payload)) raw = Buffer.from(JSON.stringify(payload))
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
    // Counted once, when the reply ends or is cut off: what was sent is paid for either way.
    let sent = Number(req.headers["content-length"]) || 0
    let taskCounted = !task || up.status >= 300
    const countTask = (u) => {
      if (taskCounted) return
      taskCounted = true
      const asked = copy?.body()
      automations.record({ ...task, model: asked?.model, usage: u, size: sent || (asked ? JSON.stringify(asked).length : 0) })
    }
    res.once("close", () => countTask(undefined))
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
        countTask(u)
        const request = u && copy ? copy.body() : undefined
        if (llm && session) instructions?.observe(session, request)
        usage.record({ providerID: r.endpoint.providerID, model, local, usage: u, ...(session && { session, elapsed: Date.now() - started, firstByte, firstToken }), breakdown: request ? inputBreakdown(request, u.input, mcp?.ids?.() ?? []) : undefined })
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
