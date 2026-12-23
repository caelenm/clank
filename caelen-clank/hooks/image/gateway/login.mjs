// Username and password sign-in for local mode (CLANK_AUTH=local), next to the launcher's one-time
// links (localauth.mjs). Off until someone who is already signed in sets it up in Settings →
// Sign-in, so there is no "first visitor picks the password" page for the network to win.
//
// - One account (clank has one user). The password is stored only as a salted scrypt hash, in the
//   gateway's state folder, which no other container mounts.
// - A wrong username and a wrong password take the same work and get the same answer.
// - Guessing is slowed twice: per address, and over all addresses together, because behind a proxy
//   or Docker's NAT everyone can share one address, and an attacker can have many. X-Forwarded-For
//   is never believed. A sign-in link always works, so guessing can't lock the owner out.
// - Changing or removing it needs the current password, unless this session was opened with a
//   one-time link in the last few minutes: that proves control of the host, and is the way back in
//   when the password is forgotten.
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { promisify } from "node:util"
import { UserError } from "./settings.mjs"

const scrypt = promisify(crypto.scrypt)

// OWASP's scrypt settings for 32 MB per hash (the gateway's container has 384 MB in all).
const COST = { N: 2 ** 15, r: 8, p: 3 }
const KEY_BYTES = 32
const MAXMEM = 64 * 1024 * 1024

export const MIN_PASSWORD = 12
export const MAX_PASSWORD = 256
export const MAX_USERNAME = 64

/** Wrong guesses before waiting starts, and the longest wait. It doubles from one second. */
const LIMITS = { address: { free: 5, max: 5 * 60_000 }, all: { free: 20, max: 60_000 } }
const FORGET_MS = 60 * 60_000

const cleanUsername = (s) => (typeof s === "string" ? s.normalize("NFKC").trim() : "")
const sameName = (s) => cleanUsername(s).toLowerCase()
const sha256 = (s) => crypto.createHash("sha256").update(s).digest()

function checkUsername(s) {
  const name = cleanUsername(s)
  if (!name) throw new UserError("Enter a username")
  if (name.length > MAX_USERNAME) throw new UserError(`Username: at most ${MAX_USERNAME} characters`)
  if (/[\p{C}]/u.test(name)) throw new UserError("Username: letters, digits and punctuation only")
  return name
}

function checkPassword(s, username) {
  if (typeof s !== "string" || !s) throw new UserError("Enter a password")
  if (s.length > MAX_PASSWORD) throw new UserError(`Password: at most ${MAX_PASSWORD} characters`)
  const text = s.normalize("NFKC")
  if ([...text].length < MIN_PASSWORD) throw new UserError(`Password: at least ${MIN_PASSWORD} characters. A few random words work well.`)
  if (new Set(text).size < 5) throw new UserError("Password: too repetitive")
  const rest = text.toLowerCase().replaceAll(username.toLowerCase(), "")
  if (username.length >= 3 && [...rest].length < MIN_PASSWORD - 4) throw new UserError("Password: too close to the username")
  return text
}

/** Counts attempts per key and says how long a key has to wait. */
export function createThrottle({ now = () => Date.now() } = {}) {
  const seen = new Map()
  const limit = (key) => (key === "all" ? LIMITS.all : LIMITS.address)
  return {
    /** Milliseconds until every key may try again; 0 for now. */
    wait(keys) {
      for (const [k, v] of seen) if (now() - v.last > FORGET_MS) seen.delete(k)
      return Math.max(0, ...keys.map((k) => (seen.get(k)?.until ?? 0) - now()))
    },
    /** Counted before the password is checked, so parallel guesses can't slip through together. */
    begin(keys) {
      for (const k of keys) {
        const count = (seen.get(k)?.count ?? 0) + 1
        const { free, max } = limit(k)
        seen.set(k, { count, last: now(), until: count < free ? 0 : now() + Math.min(max, 1000 * 2 ** (count - free)) })
      }
    },
    /** The attempt was right: its address starts over; the shared count only takes this one back. */
    succeeded(keys) {
      for (const k of keys) {
        const v = seen.get(k)
        if (k === "all" && v && v.count > 1) seen.set(k, { ...v, count: v.count - 1, until: 0 })
        else seen.delete(k)
      }
    },
  }
}

export function createLogin({ stateDir, now = () => Date.now(), log = console, cost = COST }) {
  const file = path.join(stateDir, "login.json")
  const throttle = createThrottle({ now })

  const read = () => {
    try {
      const r = JSON.parse(fs.readFileSync(file, "utf8"))
      return r && typeof r.username === "string" && typeof r.hash === "string" && typeof r.salt === "string" ? r : undefined
    } catch {
      return undefined
    }
  }
  const write = (value) => {
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 })
    fs.renameSync(tmp, file)
  }

  // One hash at a time: a burst of attempts costs time, not memory.
  let last = Promise.resolve()
  const derive = (password, salt, { N, r, p }) => {
    const run = last.then(() => scrypt(password, salt, KEY_BYTES, { N, r, p, maxmem: MAXMEM }))
    last = run.catch(() => {})
    return run
  }

  /** Checks a guess against the throttle and then the stored hash. Throws a UserError unless it's right. */
  async function check({ username, password }, keys, wrong) {
    const wait = throttle.wait(keys)
    if (wait > 0) {
      const seconds = Math.ceil(wait / 1000)
      throw Object.assign(new UserError(`Too many tries. Wait ${seconds} second${seconds === 1 ? "" : "s"}, then try again.`, 429), { retryAfter: seconds })
    }
    throttle.begin(keys)
    const saved = read()
    const usable = typeof password === "string" && password.length <= MAX_PASSWORD
    const given = await derive(usable ? password.normalize("NFKC") : "", Buffer.from(saved?.salt ?? "", "base64"), saved ?? cost)
    const stored = Buffer.from(saved?.hash ?? "", "base64")
    const passwordOk = crypto.timingSafeEqual(sha256(given), sha256(stored))
    const nameOk = username === undefined || crypto.timingSafeEqual(sha256(sameName(username)), sha256(sameName(saved?.username)))
    // Read again: it may have been changed or removed while this was hashing.
    if (!saved || !usable || !passwordOk || !nameOk || read()?.hash !== saved.hash) throw new UserError(wrong, 401)
    throttle.succeeded(keys)
  }

  return {
    enabled: () => Boolean(read()),
    username: () => read()?.username ?? "",

    /** Resolves when the username and password are right; throws a UserError (401 or 429) otherwise. */
    async verify(input, address) {
      try {
        await check({ username: typeof input?.username === "string" ? input.username : "", password: input?.password }, [`address:${address}`, "all"], "Wrong username or password.")
      } catch (e) {
        log.warn?.(`password sign-in refused from ${address}: ${e.status === 429 ? "too many tries" : e.status === 401 ? "wrong username or password" : e.message}`)
        throw e
      }
    },

    /**
     * Sets or replaces the login. `trusted`: the session just came from a one-time link, so the
     * current password isn't asked for. Returns whether there was one before.
     */
    async set({ username, password, current } = {}, { trusted = false } = {}) {
      const name = checkUsername(username)
      const text = checkPassword(password, name)
      const had = read()
      if (had && !trusted) await check({ password: current }, ["change"], "The current password is wrong.")
      const salt = crypto.randomBytes(16)
      const hash = await derive(text, salt, cost)
      if (read()?.hash !== had?.hash) throw new UserError("The sign-in was changed somewhere else. Try again.", 409)
      write({ username: name, ...cost, salt: salt.toString("base64"), hash: hash.toString("base64"), changed: now() })
      log.info?.(had ? "password sign-in changed" : "password sign-in turned on")
      return Boolean(had)
    },

    async remove({ current } = {}, { trusted = false } = {}) {
      if (!read()) return
      if (!trusted) await check({ password: current }, ["change"], "The current password is wrong.")
      fs.rmSync(file, { force: true })
      log.info?.("password sign-in turned off")
    },
  }
}

/** What a page load without a session gets once a password is set (LOCKED_HTML otherwise). */
export const LOGIN_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>Sign in to clank</title><link rel="icon" href="/icon.svg"><link rel="manifest" href="/manifest.webmanifest">
<style>
body{background:#191919;color:#ddd;font:15px/1.5 system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0}
form{width:min(300px,calc(100vw - 40px));padding:24px 0}
h1{font-weight:600;text-align:center;margin:0 0 20px}
label{display:block;font-size:13px;color:#aaa;margin:0 0 14px}
input{display:block;box-sizing:border-box;width:100%;margin-top:5px;padding:10px;font:16px system-ui,sans-serif;color:#eee;background:#242424;border:1px solid #444;border-radius:8px}
button{width:100%;padding:10px;font:600 15px system-ui,sans-serif;color:#191919;background:#eee;border:0;border-radius:8px;cursor:pointer}
button:disabled{opacity:.6;cursor:default}
input:focus-visible,button:focus-visible{outline:2px solid #7aa7e0;outline-offset:2px}
p{font-size:13px;margin:14px 0 0;color:#aaa}#m{color:#f3c0bb;min-height:1.5em}#w{color:#f2d48f}
</style>
</head><body><form id="f" method="post"><h1>clank</h1>
<label>Username<input id="u" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" required autofocus></label>
<label>Password<input id="p" name="password" type="password" autocomplete="current-password" required></label>
<button id="b">Sign in</button>
<p id="m" role="alert"></p>
<p id="w" hidden>This page isn't encrypted (http). Others on the network could read your password.</p>
<p>Forgot it? Open clank from its app or with a new sign-in link.</p>
</form><script src="/clank/login.js"></script></body></html>`

export const LOGIN_JS = `(() => {
  const $ = (id) => document.getElementById(id)
  if (!window.isSecureContext) $("w").hidden = false
  $("f").addEventListener("submit", async (e) => {
    e.preventDefault()
    $("b").disabled = true
    $("m").textContent = ""
    const body = JSON.stringify({ username: $("u").value, password: $("p").value })
    const r = await fetch("/clank/auth/login", { method: "POST", headers: { "content-type": "application/json", "x-clank": "1" }, body, credentials: "same-origin" }).catch(() => undefined)
    if (r && r.ok) return location.reload()
    const j = r ? await r.json().catch(() => ({})) : {}
    $("m").textContent = j.error || "Could not reach clank. Try again."
    $("b").disabled = false
    $("p").value = ""
    $("p").focus()
  })
})()`
