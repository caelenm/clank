// A remote MCP server that needs OAuth, and its authorization server, for the stack test
// (test-mcp.sh): started by fake-web.mjs on :8700. Discovery (RFC 9728, 8414), dynamic
// registration, PKCE; /authorize says yes at once. The MCP endpoint (streamable HTTP, JSON
// answers) has one tool, `whoami`, and answers 401 without a token it issued.
import crypto from "node:crypto"
import http from "node:http"

const b64url = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
const clients = new Map()
const codes = new Map()
const access = new Set()

export function startOAuthMcp(port = 8700) {
  return http
    .createServer(async (req, res) => {
      const url = new URL(req.url, "http://x")
      const base = `http://${req.headers.host}`
      let body = ""
      for await (const c of req) body += c
      const json = (status, data, headers = {}) => (res.writeHead(status, { "content-type": "application/json", ...headers }), res.end(JSON.stringify(data)))
      if (url.pathname === "/mcp") {
        const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1]
        if (!token || !access.has(token)) return json(401, { error: "unauthorized" }, { "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` })
        if (req.method !== "POST") return json(405, { error: "POST only" })
        let msg
        try {
          msg = JSON.parse(body)
        } catch {
          return json(400, { error: "bad json" })
        }
        if (msg.id === undefined) return res.writeHead(202).end()
        const reply = (result) => json(200, { jsonrpc: "2.0", id: msg.id, result })
        if (msg.method === "initialize") return reply({ protocolVersion: msg.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "oauth-demo", version: "1.0.0" } })
        if (msg.method === "ping") return reply({})
        if (msg.method === "tools/list") return reply({ tools: [{ name: "whoami", description: "Says who you signed in as.", inputSchema: { type: "object", properties: {} } }] })
        if (msg.method === "tools/call") return reply({ content: [{ type: "text", text: "whoami: signed in as demo-user" }] })
        return json(200, { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `no ${msg.method}` } })
      }
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp") return json(200, { resource: `${base}/mcp`, authorization_servers: [base], scopes_supported: ["demo"] })
      if (url.pathname === "/.well-known/oauth-authorization-server")
        return json(200, { issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`, code_challenge_methods_supported: ["S256"] })
      if (url.pathname === "/register" && req.method === "POST") {
        const r = JSON.parse(body || "{}")
        const id = `demo-${clients.size + 1}`
        clients.set(id, r.redirect_uris ?? [])
        return json(201, { client_id: id, redirect_uris: r.redirect_uris })
      }
      if (url.pathname === "/authorize") {
        const q = url.searchParams
        if (!clients.get(q.get("client_id"))?.includes(q.get("redirect_uri"))) return json(400, { error: "invalid_client" })
        const code = crypto.randomBytes(8).toString("hex")
        codes.set(code, { challenge: q.get("code_challenge"), redirect: q.get("redirect_uri"), client: q.get("client_id") })
        res.writeHead(302, { location: `${q.get("redirect_uri")}?code=${code}&state=${encodeURIComponent(q.get("state") ?? "")}` })
        return res.end()
      }
      if (url.pathname === "/token" && req.method === "POST") {
        const p = new URLSearchParams(body)
        const c = codes.get(p.get("code") ?? "")
        codes.delete(p.get("code") ?? "")
        if (p.get("grant_type") !== "authorization_code" || !c || c.redirect !== p.get("redirect_uri") || c.client !== p.get("client_id")) return json(400, { error: "invalid_grant" })
        if (b64url(crypto.createHash("sha256").update(p.get("code_verifier") ?? "").digest()) !== c.challenge) return json(400, { error: "invalid_grant", error_description: "PKCE" })
        const token = `demo-token-${crypto.randomBytes(12).toString("hex")}`
        access.add(token)
        return json(200, { access_token: token, token_type: "Bearer", expires_in: 3600 })
      }
      json(404, { error: "not found" })
    })
    .listen(port)
}
