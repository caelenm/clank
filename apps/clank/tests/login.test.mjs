// Username and password sign-in (local mode): node --test apps/clank/tests/login.test.mjs
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import http from "node:http"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { createLogin, createThrottle } from "../gateway/login.mjs"
import { createLocalAuth, overHttps, COOKIE, FRESH_PAIR_MS, PASSWORD_SESSION_TTL_MS } from "../gateway/localauth.mjs"

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "clank-login-"))
const cookieOf = (setCookie) => ({ cookie: setCookie.split(";")[0] })
const PASS = "correct horse battery"
const NEXT = "another long passphrase"
const cost = { N: 1024, r: 8, p: 1 } // quick; the end-to-end test below uses the real one
const status = (n) => (e) => e.status === n

test("the right username and password only, and nothing in the clear on disk", async () => {
  const dir = tmp()
  const login = createLogin({ stateDir: dir, log: {}, cost })
  assert.equal(login.enabled(), false)
  await assert.rejects(login.verify({ username: "ada", password: "" }, "a"), status(401), "nothing set: nothing signs in")
  assert.equal(await login.set({ username: " Ada ", password: PASS }), false)
  assert.equal(login.username(), "Ada")
  await login.verify({ username: "ada", password: PASS }, "a")
  const wrong = []
  for (const input of [{ username: "ada", password: PASS + "x" }, { username: "eve", password: PASS }, { password: PASS }, { username: "ada" }, { username: ["ada"], password: [PASS] }, null])
    await assert.rejects(login.verify(input, `ip${wrong.length}`), (e) => (wrong.push(`${e.status} ${e.message}`), true))
  assert.deepEqual([...new Set(wrong)], ["401 Wrong username or password."], "every failure reads the same")
  const file = path.join(dir, "login.json")
  assert.ok(!fs.readFileSync(file, "utf8").includes(PASS))
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
})

test("weak passwords and bad usernames are refused", async () => {
  const login = createLogin({ stateDir: tmp(), log: {}, cost })
  for (const [username, password] of [["", PASS], ["a".repeat(65), PASS], ["a\nb", PASS], ["ada", "short"], ["ada", "a".repeat(20)], ["ada", "x".repeat(300)], ["adalovelace", "adalovelace1"], ["ada", undefined]])
    await assert.rejects(login.set({ username, password }), status(400), `${username} / ${password}`)
  assert.equal(login.enabled(), false)
})

test("changing and removing need the current password, or a session fresh from a link", async () => {
  const login = createLogin({ stateDir: tmp(), log: {}, cost })
  await login.set({ username: "ada", password: PASS })
  await assert.rejects(login.set({ username: "ada", password: NEXT }), status(401))
  await assert.rejects(login.set({ username: "ada", password: NEXT, current: "wrong" }), status(401))
  await assert.rejects(login.remove({}), status(401))
  assert.equal(await login.set({ username: "ada", password: NEXT, current: PASS }), true)
  await assert.rejects(login.verify({ username: "ada", password: PASS }, "a"), status(401), "the old one is over")
  await login.set({ username: "ada", password: PASS }, { trusted: true })
  await login.verify({ username: "ada", password: PASS }, "a")
  await login.remove({ current: PASS })
  assert.equal(login.enabled(), false)
})

test("a change while a sign-in is being checked wins", async () => {
  const login = createLogin({ stateDir: tmp(), log: {}, cost })
  await login.set({ username: "ada", password: PASS })
  const pending = assert.rejects(login.verify({ username: "ada", password: PASS }, "a"), status(401))
  await login.remove({}, { trusted: true })
  await pending
})

test("throttle: per address, then over all addresses; waiting ends", async () => {
  let now = 1_000_000
  const login = createLogin({ stateDir: tmp(), now: () => now, log: {}, cost })
  await login.set({ username: "ada", password: PASS })
  // Sent together, so none has failed yet when the next one starts.
  const burst = await Promise.allSettled(Array.from({ length: 12 }, () => login.verify({ username: "ada", password: "nope" }, "1.1.1.1")))
  assert.deepEqual(burst.map((r) => r.reason.status), [401, 401, 401, 401, 401, 429, 429, 429, 429, 429, 429, 429])
  assert.ok(burst.at(-1).reason.retryAfter >= 1)
  await assert.rejects(login.verify({ username: "ada", password: PASS }, "1.1.1.1"), status(429), "the right one waits too")
  await login.verify({ username: "ada", password: PASS }, "2.2.2.2")
  now += 1001
  await login.verify({ username: "ada", password: PASS }, "1.1.1.1")

  const many = await Promise.allSettled(Array.from({ length: 40 }, (_, i) => login.verify({ username: "ada", password: "nope" }, `10.0.0.${i}`)))
  const checked = many.filter((r) => r.reason.status === 401).length
  assert.ok(checked <= 20, `${checked} guesses from many addresses`)
  now += 60_001
  await login.verify({ username: "ada", password: PASS }, "3.3.3.3")
})

test("throttle: waits double up to a limit, and are forgotten after an hour", () => {
  let now = 0
  const t = createThrottle({ now: () => now })
  const waits = []
  for (let i = 0; i < 20; i++) {
    t.begin(["address:x"])
    waits.push(t.wait(["address:x"]))
    now += t.wait(["address:x"])
  }
  assert.deepEqual(waits.slice(0, 8), [0, 0, 0, 0, 1000, 2000, 4000, 8000])
  assert.equal(waits.at(-1), 300_000)
  now += 3600_001
  assert.equal(t.wait(["address:x"]), 0)
  t.begin(["address:x"])
  assert.equal(t.wait(["address:x"]), 0)
})

test("sessions: password ones are shorter, never fresh, and end when others are revoked", () => {
  let now = 1_000_000
  const auth = createLocalAuth({ stateDir: tmp(), now: () => now, log: {} })
  const paired = cookieOf(auth.cookie(auth.pair(auth.issuePairing())))
  const typed = cookieOf(auth.cookie(auth.startPasswordSession()))
  assert.ok(auth.freshlyPaired(paired))
  assert.ok(auth.authenticated(typed) && !auth.freshlyPaired(typed))
  now += FRESH_PAIR_MS
  assert.ok(auth.authenticated(paired) && !auth.freshlyPaired(paired))
  now += PASSWORD_SESSION_TTL_MS
  assert.ok(auth.authenticated(paired) && !auth.authenticated(typed))
  const other = cookieOf(auth.cookie(auth.startPasswordSession()))
  auth.revokeOthers(paired)
  assert.ok(auth.authenticated(paired) && !auth.authenticated(other))
})

test("cookie: Secure over HTTPS only", () => {
  const auth = createLocalAuth({ stateDir: tmp(), log: {} })
  assert.match(auth.cookie("v", { secure: overHttps({ origin: "https://clank.example.com" }) }), /; Secure$/)
  assert.doesNotMatch(auth.cookie("v", { secure: overHttps({ origin: "http://nas:8517" }) }), /Secure/)
})

// The real gateway, in local mode, with nothing behind it.
const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)) }) })

test("the gateway: form, sign-in, change, sign-out", async (t) => {
  const root = tmp()
  const dirs = Object.fromEntries(["state", "config", "egress", "workspace", "speech", "packages", "memory", "policy", "web", "home", "cache"].map((d) => [d, path.join(root, d)]))
  for (const d of Object.values(dirs)) fs.mkdirSync(d)
  fs.writeFileSync(path.join(dirs.web, "index.html"), "<p>the app</p>")
  // Stands in for opencode: an event stream that never ends.
  const backend = http.createServer((req, res) => (res.writeHead(200, { "content-type": "text/event-stream" }), res.write("data: hi\n\n"))).listen(0, "127.0.0.1")
  await new Promise((r) => backend.on("listening", r))
  const port = await freePort()
  const child = spawn(process.execPath, [path.resolve(import.meta.dirname, "../gateway/gateway.mjs")], {
    env: { PATH: process.env.PATH, PORT: String(port), CLANK_AUTH: "local", CLANK_ALLOWED_HOSTS: `localhost:${port}`, CLANK_GATEWAY_TRUST_ALL: "1", CLANK_SANDBOX_URL: "", CLANK_SERVER_URL: `http://127.0.0.1:${backend.address().port}`, OPENCODE_SERVER_PASSWORD: "x",
      CLANK_STATE_DIR: dirs.state, CLANK_CONFIG_DIR: dirs.config, CLANK_EGRESS_DIR: dirs.egress, CLANK_WORKSPACE: dirs.workspace, CLANK_SPEECH_DIR: dirs.speech, CLANK_PACKAGES: dirs.packages, CLANK_MEMORY_DIR: dirs.memory, CLANK_POLICY_DIR: dirs.policy, CLANK_WEB_ROOT: dirs.web, CLANK_HOME_DIR: dirs.home, XDG_CACHE_HOME: dirs.cache },
    stdio: ["ignore", "pipe", "pipe"],
  })
  let output = ""
  child.stdout.on("data", (d) => (output += d))
  child.stderr.on("data", (d) => (output += d))
  t.after(() => (child.kill("SIGKILL"), backend.closeAllConnections(), backend.close()))

  const ask = (method, pathname, { body, cookie, headers = {}, raw } = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, method, path: pathname, headers: { host: `localhost:${port}`, ...(method === "GET" ? {} : { "x-clank": "1", origin: `http://localhost:${port}` }), ...(cookie ? { cookie } : {}), ...headers } }, (res) => {
        let text = ""
        res.on("data", (d) => (text += d))
        res.on("end", () => resolve({ status: res.statusCode, text, headers: res.headers, cookie: res.headers["set-cookie"]?.[0] }))
      })
      req.on("error", reject)
      req.end(raw ?? (body === undefined ? undefined : JSON.stringify(body)))
    })
  for (let i = 0; ; i++) {
    if (await ask("GET", "/clank/pair").then(() => true, () => false)) break
    if (i > 100) assert.fail(`the gateway didn't start: ${output}`)
    await new Promise((r) => setTimeout(r, 100))
  }
  const page = (cookie) => ask("GET", "/", { cookie, headers: { accept: "text/html" } })
  const signIn = (username, password, extra) => ask("POST", "/clank/auth/login", { body: { username, password }, ...extra })
  const first = (r) => r.cookie.split(";")[0]

  // Nothing set: no form, and nobody outside can set one.
  assert.match((await page()).text, /isn't signed in/)
  assert.equal((await signIn("ada", PASS)).status, 404)
  assert.equal((await ask("PUT", "/clank/api/login", { body: { username: "eve", password: PASS } })).status, 401)
  // Requests that aren't what's expected don't stop the gateway.
  assert.equal((await ask("POST", "/clank/auth/pair", { raw: "null" })).status, 401)
  assert.equal((await ask("GET", "//")).status, 400)

  const token = createLocalAuth({ stateDir: dirs.state, log: {} }).issuePairing()
  const paired = first(await ask("POST", "/clank/auth/pair", { body: { token } }))
  assert.deepEqual(JSON.parse((await ask("GET", "/clank/api/login", { cookie: paired })).text), { enabled: false, username: "", needsCurrent: false })
  const set = await ask("PUT", "/clank/api/login", { cookie: paired, body: { username: "ada", password: PASS } })
  assert.equal(set.status, 200, set.text)

  const form = await page()
  assert.match(form.text, /type="password"/)
  assert.match(form.headers["content-security-policy"], /form-action 'none'/)
  assert.ok(!form.text.includes("ada"))
  assert.equal((await signIn("ada", "wrong password")).status, 401)
  assert.equal((await signIn("ada", PASS, { headers: { origin: "https://evil.example" } })).status, 403)
  assert.equal((await signIn("ada", PASS, { headers: { "x-clank": "" } })).status, 403)
  assert.equal((await signIn("ada", PASS, { headers: { host: "evil.example" } })).status, 403)

  const ok = await signIn("ada", PASS)
  assert.equal(ok.status, 200, ok.text)
  assert.match(ok.cookie, new RegExp(`^${COOKIE}=[\\w-]{43}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000$`))
  const typed = first(ok)
  assert.match((await page(typed)).text, /the app/)
  assert.match((await signIn("ada", PASS, { headers: { origin: "https://localhost" } })).cookie, /; Secure$/)

  // This one didn't come from a link: it needs the current password.
  assert.equal(JSON.parse((await ask("GET", "/clank/api/login", { cookie: typed })).text).needsCurrent, true)
  assert.equal((await ask("PUT", "/clank/api/login", { cookie: typed, body: { username: "ada", password: NEXT } })).status, 401)

  // A change ends the other sessions, and their open streams.
  const ended = new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path: "/api/event", headers: { host: `localhost:${port}`, cookie: paired } }, (res) => {
      res.once("data", () => ask("PUT", "/clank/api/login", { cookie: typed, body: { username: "ada", password: NEXT, current: PASS } }).then((r) => assert.equal(r.status, 200, r.text)).catch(reject))
      res.on("error", () => {})
      res.on("close", resolve)
    }).on("error", reject)
  })
  await ended
  assert.equal((await ask("GET", "/clank/api/login", { cookie: paired })).status, 401)
  assert.equal((await ask("GET", "/clank/api/login", { cookie: typed })).status, 200)
  assert.equal((await signIn("ada", PASS)).status, 401)

  const out = await ask("POST", "/clank/auth/logout", { cookie: typed })
  assert.equal(out.status, 200)
  assert.equal((await ask("GET", "/clank/api/login", { cookie: typed })).status, 401)
  assert.equal(child.exitCode, null)
  assert.ok(!output.includes(PASS) && !output.includes(NEXT), "passwords are never logged")
})
