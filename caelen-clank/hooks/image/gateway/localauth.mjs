// Local mode (CLANK_AUTH=local): clank on a desktop, with no Umbrel login in front.
//
// Same idea as a desktop app: nothing on the network can reach clank, other programs can't drive it,
// and everything is controlled from its own window.
//
// - Only the Host names in CLANK_ALLOWED_HOSTS are served (localhost:8517 and the like). Docker
//   publishes the port on 127.0.0.1 only, and checking Host also stops DNS rebinding: a page on
//   evil.example whose name later resolves to 127.0.0.1 still sends Host: evil.example.
// - Every API, Settings route and socket needs a session cookie. A browser gets one by
//   pairing: the launcher asks the gateway (docker exec ... pair) for a one-time token, then opens
//   clank's window at /clank/pair#<token>. The token is in the fragment, so it never shows up in a
//   request line or a log. It works once and expires after a minute.
// - Or by username and password, once that's set up in Settings → Sign-in (login.mjs).
// - The cookie is HttpOnly and SameSite=Strict, so no other site's page can send it, and Secure
//   when the browser came over HTTPS.
// - The web UI itself (HTML, scripts, icons, manifest) is public: it's the same for everyone and
//   holds no data. Without a session, a page load gets the sign-in form when a password is set, or
//   else a short "open the clank app again" page.
//
// Tokens and sessions are kept only as SHA-256 hashes, in the gateway's state folder, which no
// other container mounts.
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"

export const COOKIE = "clank_session"
export const PAIR_TTL_MS = 60_000
export const SESSION_TTL_MS = 400 * 24 * 3600_000
/** A password sign-in lasts less long: it's easy to repeat, and may be on a borrowed computer. */
export const PASSWORD_SESSION_TTL_MS = 30 * 24 * 3600_000
/** How long a session opened with a one-time link may reset the password without knowing it. */
export const FRESH_PAIR_MS = 10 * 60_000
export const MAX_SESSIONS = 10

const sha256 = (s) => crypto.createHash("sha256").update(String(s)).digest("hex")
const token = () => crypto.randomBytes(32).toString("base64url")

/** Hostnames with their port, lowercased: "localhost:8517". An empty list allows nothing. */
export function parseAllowedHosts(text) {
  return String(text ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean)
}

export function hostAllowed(headers, allowed) {
  const host = String(headers.host ?? "").trim().toLowerCase()
  return Boolean(host) && allowed.includes(host)
}

export function parseCookies(header) {
  const out = {}
  for (const part of String(header ?? "").split(";")) {
    const i = part.indexOf("=")
    if (i < 1) continue
    const k = part.slice(0, i).trim()
    if (!(k in out)) out[k] = part.slice(i + 1).trim()
  }
  return out
}

function equalHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false
  return crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"))
}

export function createLocalAuth({ stateDir, now = () => Date.now(), log = console }) {
  const pairFile = path.join(stateDir, "pairing.json")
  const sessionsFile = path.join(stateDir, "sessions.json")

  const read = (file, fallback) => {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"))
    } catch {
      return fallback
    }
  }
  const write = (file, value) => {
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 })
    fs.renameSync(tmp, file)
  }

  // Read on every check (the file is tiny): the launcher's `pair --reset` runs in another process.
  let sessions = []
  const live = () => {
    const s = read(sessionsFile, [])
    sessions = Array.isArray(s) ? s : []
    return sessions.filter((s) => s && typeof s.hash === "string" && s.expires > now())
  }

  const ofRequest = (headers) => {
    const value = parseCookies(headers.cookie)[COOKIE]
    if (!value || value.length > 200) return undefined
    const hash = sha256(value)
    return live().find((s) => equalHex(s.hash, hash))
  }
  const start = (via, ttl) => {
    const value = token()
    sessions = [...live(), { hash: sha256(value), created: now(), expires: now() + ttl, via }].slice(-MAX_SESSIONS)
    write(sessionsFile, sessions)
    return value
  }

  return {
    /** A new one-time pairing token (the launcher's `pair` command). Replaces any unused one. */
    issuePairing() {
      const t = token()
      write(pairFile, { hash: sha256(t), expires: now() + PAIR_TTL_MS })
      return t
    },

    /**
     * Trades a pairing token for a session. Returns the session cookie's value, or undefined when
     * the token is wrong, used or expired. Any attempt uses up the pending token, right or wrong,
     * so it can't be guessed at.
     */
    pair(given) {
      const pending = read(pairFile, undefined)
      try {
        fs.rmSync(pairFile, { force: true })
      } catch {}
      if (!pending || typeof given !== "string" || given.length > 200) return undefined
      if (!(pending.expires > now()) || !equalHex(sha256(given), pending.hash)) {
        log.warn?.("pairing refused: wrong or expired token")
        return undefined
      }
      return start("pair", SESSION_TTL_MS)
    },

    /** A session for a password login.mjs has checked. Returns the cookie's value. */
    startPasswordSession: () => start("password", PASSWORD_SESSION_TTL_MS),

    /** True when the request carries a live session cookie. */
    authenticated: (headers) => Boolean(ofRequest(headers)),

    /** True when the request's session was opened with a one-time link in the last few minutes. */
    freshlyPaired(headers) {
      const s = ofRequest(headers)
      return s?.via === "pair" && now() - s.created < FRESH_PAIR_MS
    },

    /** Ends the session the request carries (Sign out). */
    revoke(headers) {
      const value = parseCookies(headers.cookie)[COOKIE]
      if (!value) return
      const hash = sha256(value)
      sessions = live().filter((s) => !equalHex(s.hash, hash))
      write(sessionsFile, sessions)
    },

    /** Ends every session but the request's own (the password changed). */
    revokeOthers(headers) {
      const own = ofRequest(headers)
      sessions = own ? [own] : []
      write(sessionsFile, sessions)
    },

    /** Ends every session (the launcher's `pair --reset`). */
    revokeAll() {
      sessions = []
      write(sessionsFile, sessions)
    },

    cookie(value, { secure = false, ttl = SESSION_TTL_MS } = {}) {
      return `${COOKIE}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(ttl / 1000)}${secure ? "; Secure" : ""}`
    },
    clearCookie: () => `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`,
  }
}

/** The browser reached clank over HTTPS (a reverse proxy in front): its own Origin says so. */
export const overHttps = (headers) => String(headers.origin ?? "").toLowerCase().startsWith("https://")

/** The page /clank/pair serves: its script (pair.js, below) posts the fragment's token. */
export const PAIR_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>clank</title><link rel="icon" href="/icon.svg">
<style>body{background:#191919;color:#ddd;font:15px system-ui,sans-serif;display:grid;place-items:center;height:100vh;margin:0}</style>
</head><body><p id="m">Opening clank…</p><script src="/clank/pair.js"></script></body></html>`

export const PAIR_JS = `(async () => {
  const t = new URLSearchParams(location.hash.slice(1)).get("t") || ""
  history.replaceState(null, "", "/clank/pair")
  const r = await fetch("/clank/auth/pair", { method: "POST", headers: { "content-type": "application/json", "x-clank": "1" }, body: JSON.stringify({ token: t }), credentials: "same-origin" }).catch(() => undefined)
  if (r && r.ok) return location.replace("/")
  document.getElementById("m").textContent = "This link has expired. Open the clank app again to sign in."
})()`

/** What a page load without a session gets. */
export const LOCKED_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>clank</title><link rel="icon" href="/icon.svg"><link rel="manifest" href="/manifest.webmanifest">
<style>body{background:#191919;color:#ddd;font:15px/1.5 system-ui,sans-serif;display:grid;place-items:center;height:100vh;margin:0;text-align:center}</style>
</head><body><div><h1 style="font-weight:600">clank</h1><p>This window isn't signed in. Open the clank app again to sign in.</p></div></body></html>`
