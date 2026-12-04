// Settings → Tools → Sign in: OAuth for remote MCP servers, done by the gateway so the agent never
// holds a token. The MCP authorization spec, in order:
//
//   1. protected-resource metadata (RFC 9728): the server's 401 WWW-Authenticate resource_metadata,
//      else /.well-known/oauth-protected-resource[/<path>] on its origin; it names the
//      authorization server. Servers from before that spec: their own origin is the server.
//   2. authorization-server metadata (RFC 8414, then OpenID discovery)
//   3. a client: dynamic registration (RFC 7591) as a public client, or a client ID you paste
//      (for providers without registration; you register clank's redirect URI with them)
//   4. the authorization code flow with PKCE (S256) and the resource indicator (RFC 8707), in a
//      popup; the provider sends the browser back to /clank/oauth/callback, a page that hands the
//      code to the gateway with the window's own session (see CALLBACK_HTML)
//   5. tokens kept in /state/oauth/<id>.json (0600), refreshed before they expire; sandboxproxy.mjs
//      adds `Authorization: Bearer` on /mcp/<id>/, to that server's own origin only
//
// Every request goes out with the gateway's fetch, so the network kill switch (killswitch.mjs)
// blocks sign-in and refreshes while it's on.
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { UserError, writeFileAtomic } from "./settings.mjs"

const PENDING_MS = 10 * 60_000
const EARLY_MS = 60_000
const b64url = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")

/** PKCE: a verifier and its S256 challenge. */
export function pkce() {
  const verifier = b64url(crypto.randomBytes(32))
  return { verifier, challenge: b64url(crypto.createHash("sha256").update(verifier).digest()) }
}

/** The resource_metadata URL from a WWW-Authenticate header, if it names one. */
export function resourceMetadataFrom(header) {
  const m = /resource_metadata\s*=\s*"([^"]+)"/i.exec(String(header ?? "")) ?? /resource_metadata\s*=\s*([^\s,]+)/i.exec(String(header ?? ""))
  return m?.[1]
}

/** RFC 8414 / 9728 well-known URLs: the suffix goes between the origin and the path. */
export function wellKnown(base, suffix) {
  const u = new URL(base)
  const p = u.pathname.replace(/\/+$/, "")
  return [`${u.origin}/.well-known/${suffix}${p}`, ...(p ? [`${u.origin}/.well-known/${suffix}`] : [])]
}

/**
 * Where the gateway may send codes, secrets and tokens: https, or the MCP server's own host (a
 * server on your network that speaks plain http). Never a script URL or another scheme.
 */
export function endpointAllowed(url, mcpUrl) {
  let u
  try {
    u = new URL(url)
  } catch {
    return false
  }
  if (u.username || u.password) return false
  if (u.protocol === "https:") return true
  return u.protocol === "http:" && u.hostname === new URL(mcpUrl).hostname
}

export function createMcpOAuth({ stateDir, server, log = console, now = () => Date.now(), fetchImpl = (...a) => globalThis.fetch(...a) }) {
  const dir = path.join(stateDir, "oauth")
  const pending = new Map() // state -> { id, verifier, redirectUri, at }
  const refreshing = new Map() // id -> Promise<string | undefined>
  const fileOf = (id) => {
    if (!/^[a-z][a-z0-9_]{0,30}$/.test(id)) throw new UserError("No such server", 404)
    return path.join(dir, `${id}.json`)
  }
  function load(id) {
    try {
      return JSON.parse(fs.readFileSync(fileOf(id), "utf8"))
    } catch {
      return undefined
    }
  }
  function save(id, data) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileAtomic(fileOf(id), JSON.stringify(data, null, 2) + "\n", 0o600)
  }
  /** The remote server `id` (mcp.mjs): its URL. */
  function entryOf(id) {
    const e = server(id)
    if (!e || e.type !== "remote") throw new UserError("No such remote MCP server", 404)
    return e
  }

  async function getJson(url, init = {}) {
    const res = await fetchImpl(url, { ...init, redirect: init.method ? "error" : "follow", signal: AbortSignal.timeout(15_000), headers: { accept: "application/json", ...(init.headers ?? {}) } })
    const text = await res.text()
    let data
    try {
      data = JSON.parse(text)
    } catch {
      data = undefined
    }
    return { res, data }
  }

  /** Steps 1 and 2: the authorization server's metadata for an MCP server, and its scopes. */
  async function discover(mcpUrl) {
    let prm
    const candidates = []
    // An unauthenticated MCP request: a 401 names the metadata (the spec's preferred way).
    try {
      const res = await fetchImpl(mcpUrl, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "clank", version: "1" } } }),
      })
      await res.body?.cancel().catch(() => {})
      const named = resourceMetadataFrom(res.headers.get("www-authenticate"))
      if (named) candidates.push(new URL(named, mcpUrl).href)
    } catch (error) {
      log.warn?.(`MCP sign-in: ${new URL(mcpUrl).host}: ${error.message}`)
    }
    candidates.push(...wellKnown(mcpUrl, "oauth-protected-resource"))
    for (const url of candidates) {
      if (!endpointAllowed(url, mcpUrl)) continue
      const { res, data } = await getJson(url).catch(() => ({}))
      if (res?.ok && data && Array.isArray(data.authorization_servers) && data.authorization_servers.length) {
        prm = data
        break
      }
    }
    const issuer = prm?.authorization_servers[0] ?? new URL(mcpUrl).origin
    if (!endpointAllowed(issuer, mcpUrl)) throw new UserError(`The server's sign-in (${issuer}) isn't https`, 502)
    let as
    for (const url of [...wellKnown(issuer, "oauth-authorization-server"), ...wellKnown(issuer, "openid-configuration")]) {
      const { res, data } = await getJson(url).catch(() => ({}))
      if (res?.ok && data?.authorization_endpoint && data?.token_endpoint) {
        as = data
        break
      }
    }
    if (!as) throw new UserError(`${new URL(mcpUrl).host} doesn't offer OAuth sign-in (no authorization server metadata)`, 502)
    for (const k of ["authorization_endpoint", "token_endpoint", ...(as.registration_endpoint ? ["registration_endpoint"] : [])]) {
      if (!endpointAllowed(as[k], mcpUrl)) throw new UserError(`The server's ${k.replace(/_/g, " ")} isn't https`, 502)
    }
    if (as.code_challenge_methods_supported && !as.code_challenge_methods_supported.includes("S256"))
      throw new UserError(`${new URL(mcpUrl).host}'s sign-in doesn't support PKCE (S256)`, 502)
    return {
      issuer: as.issuer ?? issuer,
      authorization_endpoint: as.authorization_endpoint,
      token_endpoint: as.token_endpoint,
      registration_endpoint: as.registration_endpoint,
      scope: (prm?.scopes_supported ?? []).join(" "),
      resource: prm?.resource ?? mcpUrl,
    }
  }

  /** Step 3: the client for this redirect URI (registered once per address clank is opened by). */
  async function client(id, meta, redirectUri, pasted) {
    if (pasted?.clientId) return { id: pasted.clientId, secret: pasted.clientSecret || undefined, redirectUri, pasted: true }
    const saved = load(id)?.client
    if (saved && !saved.pasted && saved.redirectUri === redirectUri && saved.issuer === meta.issuer) return saved
    if (saved?.pasted && saved.redirectUri === redirectUri) return saved
    if (!meta.registration_endpoint)
      throw new UserError(`${meta.issuer} doesn't let apps register themselves. Register an OAuth app there with the redirect URI ${redirectUri}, then paste its client ID here.`, 409)
    const { res, data } = await getJson(meta.registration_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "clank",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        ...(meta.scope ? { scope: meta.scope } : {}),
      }),
    })
    if (!res.ok || !data?.client_id) throw new UserError(`Registering clank with ${meta.issuer} failed (${res.status}${data?.error ? `: ${data.error}` : ""})`, 502)
    return { id: data.client_id, secret: data.client_secret || undefined, redirectUri, issuer: meta.issuer }
  }

  /** Token endpoint call (code or refresh), with the client's secret if it has one. */
  async function tokenRequest(meta, c, params) {
    const body = new URLSearchParams({ ...params, client_id: c.id, resource: meta.resource })
    const headers = { "content-type": "application/x-www-form-urlencoded" }
    if (c.secret) headers.authorization = "Basic " + Buffer.from(`${encodeURIComponent(c.id)}:${encodeURIComponent(c.secret)}`).toString("base64")
    const { res, data } = await getJson(meta.token_endpoint, { method: "POST", headers, body: body.toString() })
    if (!res.ok || !data?.access_token) {
      const err = new UserError(`Sign-in failed at ${new URL(meta.token_endpoint).host}: ${data?.error_description ?? data?.error ?? res.status}`, 502)
      err.oauthError = data?.error
      throw err
    }
    return data
  }
  const tokensOf = (data, previous) => ({
    access_token: data.access_token,
    refresh_token: data.refresh_token ?? previous?.refresh_token,
    expires_at: data.expires_in ? now() + Number(data.expires_in) * 1000 : undefined,
    scope: data.scope ?? previous?.scope,
  })

  async function refresh(id) {
    const saved = load(id)
    if (!saved?.tokens?.refresh_token) return undefined
    try {
      const data = await tokenRequest(saved.meta, saved.client, { grant_type: "refresh_token", refresh_token: saved.tokens.refresh_token })
      save(id, { ...saved, tokens: tokensOf(data, saved.tokens), error: undefined })
      return data.access_token
    } catch (error) {
      log.warn?.(`MCP ${id}: refreshing its sign-in: ${error.message}`)
      // A refused refresh token means signing in again; anything else (offline, a 5xx) may pass.
      if (error.oauthError === "invalid_grant") save(id, { ...saved, tokens: undefined, error: "Signed out by the server: sign in again" })
      else save(id, { ...saved, error: error.message })
      return undefined
    }
  }

  return {
    /** Starts signing in to `id`: the URL to open in a popup. */
    async start(id, { redirectUri, clientId, clientSecret } = {}) {
      const e = entryOf(id)
      if (!redirectUri || !/^https?:\/\/[^/]+\/clank\/oauth\/callback$/.test(redirectUri)) throw new UserError("Bad redirect URI")
      const meta = await discover(e.url)
      const c = await client(id, meta, redirectUri, clientId ? { clientId: String(clientId).trim(), clientSecret: clientSecret ? String(clientSecret).trim() : "" } : undefined)
      const { verifier, challenge } = pkce()
      const state = b64url(crypto.randomBytes(24))
      for (const [k, p] of pending) if (now() - p.at > PENDING_MS) pending.delete(k)
      pending.set(state, { id, verifier, redirectUri, meta, client: c, at: now() })
      const u = new URL(meta.authorization_endpoint)
      u.searchParams.set("response_type", "code")
      u.searchParams.set("client_id", c.id)
      u.searchParams.set("redirect_uri", redirectUri)
      u.searchParams.set("code_challenge", challenge)
      u.searchParams.set("code_challenge_method", "S256")
      u.searchParams.set("state", state)
      u.searchParams.set("resource", meta.resource)
      if (meta.scope) u.searchParams.set("scope", meta.scope)
      return { url: u.href }
    },
    /** The callback page hands back the provider's answer; the state must be one we started. */
    async complete({ state, code, error, error_description } = {}) {
      const p = pending.get(String(state ?? ""))
      if (!p || now() - p.at > PENDING_MS) throw new UserError("This sign-in has expired or wasn't started here. Try again from Settings → Tools.", 400)
      pending.delete(String(state))
      if (error) throw new UserError(`Sign-in was refused: ${String(error_description || error).slice(0, 200)}`, 400)
      if (!code) throw new UserError("The server sent no authorization code", 400)
      const data = await tokenRequest(p.meta, p.client, { grant_type: "authorization_code", code: String(code), redirect_uri: p.redirectUri, code_verifier: p.verifier })
      save(p.id, { meta: p.meta, client: p.client, tokens: tokensOf(data), connectedAt: new Date(now()).toISOString() })
      log.info?.(`MCP ${p.id}: signed in`)
      return { id: p.id, connected: true }
    },
    /** For sandboxproxy.mjs: a current access token, refreshed if it's about to expire. */
    async token(id) {
      const saved = load(id)
      const t = saved?.tokens
      if (!t?.access_token) return undefined
      if (!t.expires_at || t.expires_at - EARLY_MS > now()) return t.access_token
      if (!refreshing.has(id)) refreshing.set(id, refresh(id).finally(() => refreshing.delete(id)))
      return refreshing.get(id)
    },
    status(id) {
      const saved = load(id)
      const t = saved?.tokens
      const expired = Boolean(t?.expires_at && t.expires_at <= now() && !t.refresh_token)
      return {
        connected: Boolean(t?.access_token) && !expired,
        since: saved?.connectedAt,
        expiresAt: t?.expires_at ? new Date(t.expires_at).toISOString() : undefined,
        issuer: saved?.meta?.issuer,
        pastedClient: Boolean(saved?.client?.pasted),
        error: expired ? "The sign-in has expired: sign in again" : saved?.error,
      }
    },
    /** Signs out: the tokens and the client go (the provider's grant stays until you revoke it there). */
    forget(id) {
      try {
        fs.rmSync(fileOf(id), { force: true })
      } catch {}
      for (const [k, p] of pending) if (p.id === id) pending.delete(k)
    },
  }
}

/** /clank/oauth/callback: the page the provider sends the popup back to. No session needed to load it. */
export const CALLBACK_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>clank: signing in</title><link rel="icon" href="/icon.svg">
<style>body{background:#1f1f1f;color:#ddd;font:15px/1.5 system-ui,sans-serif;display:grid;place-items:center;height:100vh;margin:0;text-align:center}</style>
</head><body><div><h1 style="font-weight:600">clank</h1><p id="m">Signing in…</p></div><script src="/clank/oauth/callback.js"></script></body></html>`

// The provider's redirect is a cross-site navigation, so the session cookie (SameSite=Strict) isn't
// sent with it; this page's own request is same-site, so it is. Only a sign-in this window's
// session started (its state) can complete.
export const CALLBACK_JS = `(async () => {
  const q = new URLSearchParams(location.search)
  history.replaceState(null, "", "/clank/oauth/callback")
  const body = { state: q.get("state") || "", code: q.get("code") || "", error: q.get("error") || "", error_description: q.get("error_description") || "" }
  const r = await fetch("/clank/api/mcp/oauth/complete", { method: "POST", headers: { "content-type": "application/json", "x-clank": "1" }, body: JSON.stringify(body), credentials: "same-origin" }).catch(() => undefined)
  const data = r ? await r.json().catch(() => ({})) : {}
  const ok = Boolean(r && r.ok)
  try { if (window.opener) window.opener.postMessage({ type: "clank-mcp-oauth", ok, id: data.id, error: data.error }, location.origin) } catch {}
  document.getElementById("m").textContent = ok ? "Signed in. You can close this window." : (data.error || "Sign-in failed.") + " You can close this window."
  if (ok && window.opener) setTimeout(() => window.close(), 600)
})()`
