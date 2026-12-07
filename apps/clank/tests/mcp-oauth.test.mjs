// Sign-in for remote MCP servers (gateway/mcpoauth.mjs) against a fake OAuth provider and MCP
// server, and the sandbox port adding the token: node --test apps/clank/tests/mcp-oauth.test.mjs
import test from "node:test"
import assert from "node:assert/strict"
import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { createMcpOAuth, endpointAllowed, pkce, resourceMetadataFrom, wellKnown } from "../gateway/mcpoauth.mjs"
import { createMcp } from "../gateway/mcp.mjs"
import { createSandboxProxy } from "../gateway/sandboxproxy.mjs"

const REDIRECT = "http://clank.local:8517/clank/oauth/callback"
const b64url = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")

/** A provider and an MCP server on one port: /mcp needs a bearer token it issued. */
async function fakeProvider({ registration = true, expiresIn = 3600 } = {}) {
  const st = { clients: new Map(), codes: new Map(), access: new Set(), refresh: new Map(), seen: [], tokenCalls: 0 }
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x")
    let body = ""
    for await (const c of req) body += c
    st.seen.push({ method: req.method, path: url.pathname, auth: req.headers.authorization })
    const json = (status, data, headers = {}) => (res.writeHead(status, { "content-type": "application/json", ...headers }), res.end(JSON.stringify(data)))
    const base = `http://127.0.0.1:${server.address().port}`
    if (url.pathname === "/mcp") {
      const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1]
      if (!token || !st.access.has(token)) return json(401, { error: "unauthorized" }, { "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` })
      return json(200, { jsonrpc: "2.0", id: 1, result: { ok: true } })
    }
    if (url.pathname === "/.well-known/oauth-protected-resource/mcp") return json(200, { resource: `${base}/mcp`, authorization_servers: [`${base}/auth`], scopes_supported: ["read", "write"] })
    if (url.pathname === "/.well-known/oauth-authorization-server/auth")
      return json(200, {
        issuer: `${base}/auth`,
        authorization_endpoint: `${base}/auth/authorize`,
        token_endpoint: `${base}/auth/token`,
        ...(registration ? { registration_endpoint: `${base}/auth/register` } : {}),
        code_challenge_methods_supported: ["S256"],
      })
    if (url.pathname === "/auth/register" && registration) {
      const r = JSON.parse(body)
      const id = `client-${st.clients.size + 1}`
      st.clients.set(id, r.redirect_uris)
      return json(201, { client_id: id, redirect_uris: r.redirect_uris })
    }
    if (url.pathname === "/auth/authorize") {
      // The user said yes: back to the redirect URI with a code tied to the PKCE challenge.
      const q = url.searchParams
      const known = st.clients.get(q.get("client_id"))
      if (!known?.includes(q.get("redirect_uri")) && q.get("client_id") !== "pasted-id") return json(400, { error: "invalid_client" })
      const code = crypto.randomBytes(8).toString("hex")
      st.codes.set(code, { challenge: q.get("code_challenge"), redirect: q.get("redirect_uri"), client: q.get("client_id"), resource: q.get("resource"), scope: q.get("scope") })
      res.writeHead(302, { location: `${q.get("redirect_uri")}?code=${code}&state=${encodeURIComponent(q.get("state"))}` })
      return res.end()
    }
    if (url.pathname === "/auth/token") {
      st.tokenCalls++
      const p = new URLSearchParams(body)
      const issue = () => {
        const access = crypto.randomBytes(12).toString("hex")
        const refresh = crypto.randomBytes(12).toString("hex")
        st.access.add(access)
        st.refresh.set(refresh, true)
        return json(200, { access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: expiresIn })
      }
      if (p.get("grant_type") === "authorization_code") {
        const c = st.codes.get(p.get("code"))
        st.codes.delete(p.get("code"))
        if (!c || c.redirect !== p.get("redirect_uri") || c.client !== p.get("client_id")) return json(400, { error: "invalid_grant" })
        if (b64url(crypto.createHash("sha256").update(p.get("code_verifier") ?? "").digest()) !== c.challenge) return json(400, { error: "invalid_grant", error_description: "PKCE" })
        st.lastResource = p.get("resource")
        return issue()
      }
      if (p.get("grant_type") === "refresh_token") {
        if (!st.refresh.delete(p.get("refresh_token"))) return json(400, { error: "invalid_grant" })
        return issue()
      }
      return json(400, { error: "unsupported_grant_type" })
    }
    json(404, { error: "not found" })
  })
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  const base = `http://127.0.0.1:${server.address().port}`
  return { st, base, mcpUrl: `${base}/mcp`, close: () => server.close() }
}

/** Follows the authorization URL as the browser would and returns the callback's query. */
async function authorize(url) {
  const res = await fetch(url, { redirect: "manual" })
  assert.equal(res.status, 302, await res.text())
  const back = new URL(res.headers.get("location"))
  assert.equal(`${back.origin}${back.pathname}`, REDIRECT)
  return Object.fromEntries(back.searchParams)
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "clank-oauth-"))

test("helpers: PKCE, WWW-Authenticate, well-known URLs, where tokens may go", () => {
  const { verifier, challenge } = pkce()
  assert.equal(challenge, b64url(crypto.createHash("sha256").update(verifier).digest()))
  assert.equal(resourceMetadataFrom('Bearer error="invalid_token", resource_metadata="https://a.example/.well-known/x"'), "https://a.example/.well-known/x")
  assert.equal(resourceMetadataFrom("Bearer"), undefined)
  assert.deepEqual(wellKnown("https://a.example/v1/mcp", "oauth-protected-resource"), ["https://a.example/.well-known/oauth-protected-resource/v1/mcp", "https://a.example/.well-known/oauth-protected-resource"])
  assert.deepEqual(wellKnown("https://a.example", "oauth-authorization-server"), ["https://a.example/.well-known/oauth-authorization-server"])
  assert.ok(endpointAllowed("https://auth.example/token", "https://mcp.example/mcp"))
  assert.ok(endpointAllowed("http://nas.lan:9000/token", "http://nas.lan:8000/mcp"), "the MCP server's own host may be plain http")
  assert.ok(!endpointAllowed("http://clank-gateway:8080/x", "https://mcp.example/mcp"), "another plain-http host may not")
  assert.ok(!endpointAllowed("javascript:alert(1)", "https://mcp.example/mcp"))
  assert.ok(!endpointAllowed("https://u:p@auth.example/", "https://mcp.example/mcp"))
})

test("sign in: discovery, registration, PKCE, the callback; the token reaches only the server", async (t) => {
  const p = await fakeProvider()
  t.after(p.close)
  const stateDir = tmp()
  const servers = { linear: { id: "linear", type: "remote", url: p.mcpUrl, enabled: true, secrets: [] } }
  const oauth = createMcpOAuth({ stateDir, server: (id) => servers[id], log: {} })
  assert.deepEqual(oauth.status("linear").connected, false)
  assert.equal(await oauth.token("linear"), undefined)

  const { url } = await oauth.start("linear", { redirectUri: REDIRECT })
  const q = new URL(url).searchParams
  assert.equal(q.get("code_challenge_method"), "S256")
  assert.equal(q.get("resource"), p.mcpUrl)
  assert.equal(q.get("scope"), "read write")
  assert.equal(p.st.clients.size, 1, "registered itself")
  const back = await authorize(url)
  await assert.rejects(oauth.complete({ state: "forged", code: back.code }), /expired or wasn't started here/)
  assert.deepEqual(await oauth.complete(back), { id: "linear", connected: true })
  await assert.rejects(oauth.complete(back), /expired or wasn't started here/, "a state completes once")
  assert.equal(p.st.lastResource, p.mcpUrl)

  const status = oauth.status("linear")
  assert.equal(status.connected, true)
  assert.match(status.issuer, /\/auth$/)
  const file = path.join(stateDir, "oauth", "linear.json")
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  const token = await oauth.token("linear")
  assert.ok(token && p.st.access.has(token))

  // A second sign-in from the same address reuses the registered client.
  await oauth.start("linear", { redirectUri: REDIRECT })
  assert.equal(p.st.clients.size, 1)

  // The sandbox port adds the token; opencode's config never has it.
  const configDir = tmp()
  let saved = { mcp: { linear: { ...servers.linear, title: "Linear", source: "custom", agents: ["build"], environment: {} } } }
  const settings = { get: () => saved, setMcp: (m) => (saved = { ...saved, mcp: m }), setMcpHosts: () => {}, endpoints: () => [], remote: () => undefined }
  const mcp = createMcp({ settings, configDir, stateDir, sandboxUrl: "http://clank-gateway:8090", oauth, request: async () => ({ data: [] }), reload: async () => {}, log: {} })
  mcp.writeConfig()
  const opencodeJson = fs.readFileSync(path.join(configDir, "opencode", "opencode.json"), "utf8")
  assert.ok(!opencodeJson.includes(token), "no token in opencode.json")
  assert.match(JSON.parse(opencodeJson).mcp.servers.linear.url, /^http:\/\/clank-gateway:8090\/mcp\/linear\/mcp$/)
  const proxy = createSandboxProxy({ port: 0, settings, mcp, oauth, fromServer: async (a) => a.replace(/^::ffff:/, "") === "127.0.0.1", log: {} })
  const port = await proxy.start()
  t.after(proxy.close)
  const viaProxy = await fetch(`http://127.0.0.1:${port}/mcp/linear/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer stolen" }, body: "{}" })
  assert.equal(viaProxy.status, 200, "the proxy signed the request")
  assert.equal(p.st.seen.at(-1).auth, `Bearer ${token}`, "with the gateway's token, not the sandbox's header")

  // Signing out (or removing the server) forgets the tokens.
  oauth.forget("linear")
  assert.equal(fs.existsSync(file), false)
  assert.equal((await fetch(`http://127.0.0.1:${port}/mcp/linear/mcp`, { method: "POST", body: "{}" })).status, 401)
})

test("tokens are refreshed before they expire, once for concurrent requests; a refused refresh signs out", async (t) => {
  const p = await fakeProvider({ expiresIn: 120 })
  t.after(p.close)
  let clock = 1_000_000
  const servers = { s: { id: "s", type: "remote", url: p.mcpUrl } }
  const oauth = createMcpOAuth({ stateDir: tmp(), server: (id) => servers[id], log: {}, now: () => clock })
  await oauth.complete(await authorize((await oauth.start("s", { redirectUri: REDIRECT })).url))
  const first = await oauth.token("s")
  assert.equal(p.st.tokenCalls, 1)
  // It expires in 120 s and is refreshed from 60 s before.
  clock += 70_000
  const [a, b] = await Promise.all([oauth.token("s"), oauth.token("s")])
  assert.equal(a, b)
  assert.notEqual(a, first)
  assert.equal(p.st.tokenCalls, 2, "one refresh for both")
  // The provider forgets the refresh token: the next refresh is refused, and the UI says sign in again.
  p.st.refresh.clear()
  clock += 120_000
  assert.equal(await oauth.token("s"), undefined)
  assert.equal(oauth.status("s").connected, false)
  assert.match(oauth.status("s").error, /sign in again/)
})

test("a provider without registration needs a pasted client ID; refusals and bad redirects are errors", async (t) => {
  const p = await fakeProvider({ registration: false })
  t.after(p.close)
  const servers = { gh: { id: "gh", type: "remote", url: p.mcpUrl }, loc: { id: "loc", type: "local" } }
  const oauth = createMcpOAuth({ stateDir: tmp(), server: (id) => servers[id], log: {} })
  await assert.rejects(oauth.start("gh", { redirectUri: REDIRECT }), (e) => e.status === 409 && e.message.includes(REDIRECT))
  const { url } = await oauth.start("gh", { redirectUri: REDIRECT, clientId: "pasted-id" })
  assert.equal(new URL(url).searchParams.get("client_id"), "pasted-id")
  assert.equal((await oauth.complete(await authorize(url))).connected, true)
  assert.equal(oauth.status("gh").pastedClient, true)
  const again = await oauth.start("gh", { redirectUri: REDIRECT })
  await assert.rejects(oauth.complete({ state: new URL(again.url).searchParams.get("state"), error: "access_denied" }), /refused: access_denied/)
  await assert.rejects(oauth.start("gh", { redirectUri: "https://evil.example/steal" }), /Bad redirect URI/)
  await assert.rejects(oauth.start("loc", { redirectUri: REDIRECT }), (e) => e.status === 404)
  await assert.rejects(oauth.start("../x", { redirectUri: REDIRECT }), (e) => e.status === 404)
})
