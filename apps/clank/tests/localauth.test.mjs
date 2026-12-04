// Local mode (the Windows, Mac and Linux apps): node --test apps/clank/tests/localauth.test.mjs
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createLocalAuth, hostAllowed, parseAllowedHosts, parseCookies, COOKIE, PAIR_TTL_MS, MAX_SESSIONS } from "../gateway/localauth.mjs"
import { createFolders, checkResources } from "../gateway/folders.mjs"

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "clank-auth-"))
const cookieOf = (setCookie) => ({ cookie: setCookie.split(";")[0] })

test("host allowlist: exact host:port only", () => {
  const allowed = parseAllowedHosts(" localhost:8517, 127.0.0.1:8517 ,")
  assert.deepEqual(allowed, ["localhost:8517", "127.0.0.1:8517"])
  assert.ok(hostAllowed({ host: "LOCALHOST:8517" }, allowed))
  assert.ok(!hostAllowed({ host: "localhost" }, allowed))
  assert.ok(!hostAllowed({ host: "evil.example:8517" }, allowed))
  assert.ok(!hostAllowed({}, allowed))
  assert.ok(!hostAllowed({ host: "localhost:8517" }, []))
})

test("cookies: the first of a name wins", () => {
  assert.deepEqual(parseCookies("a=1; b=2; a=3"), { a: "1", b: "2" })
  assert.deepEqual(parseCookies(undefined), {})
})

test("pairing: one token, once, and only before it expires", () => {
  let now = 1_000_000
  const auth = createLocalAuth({ stateDir: tmp(), now: () => now, log: {} })
  assert.equal(auth.pair("nothing pending"), undefined)

  const t = auth.issuePairing()
  const value = auth.pair(t)
  assert.ok(value)
  assert.ok(auth.authenticated(cookieOf(auth.cookie(value))))
  assert.equal(auth.pair(t), undefined, "a token works once")

  const wrong = auth.issuePairing()
  assert.equal(auth.pair(wrong + "x"), undefined)
  assert.equal(auth.pair(wrong), undefined, "a wrong guess uses the token up")

  const late = auth.issuePairing()
  now += PAIR_TTL_MS + 1
  assert.equal(auth.pair(late), undefined, "expired")
})

test("sessions: unknown, revoked and reset cookies are refused; tokens are stored hashed", () => {
  const dir = tmp()
  const auth = createLocalAuth({ stateDir: dir, log: {} })
  assert.ok(!auth.authenticated({}))
  assert.ok(!auth.authenticated({ cookie: `${COOKIE}=made-up` }))
  const a = auth.pair(auth.issuePairing())
  const b = auth.pair(auth.issuePairing())
  const stored = fs.readFileSync(path.join(dir, "sessions.json"), "utf8")
  assert.ok(!stored.includes(a) && !stored.includes(b))
  auth.revoke(cookieOf(auth.cookie(a)))
  assert.ok(!auth.authenticated(cookieOf(auth.cookie(a))))
  assert.ok(auth.authenticated(cookieOf(auth.cookie(b))))
  // `pair --reset` runs in another process: the gateway sees its write.
  createLocalAuth({ stateDir: dir, log: {} }).revokeAll()
  assert.ok(!auth.authenticated(cookieOf(auth.cookie(b))))
})

test("sessions: at most MAX_SESSIONS, oldest dropped", () => {
  const auth = createLocalAuth({ stateDir: tmp(), log: {} })
  const values = Array.from({ length: MAX_SESSIONS + 2 }, () => auth.pair(auth.issuePairing()))
  assert.ok(!auth.authenticated(cookieOf(auth.cookie(values[0]))))
  assert.ok(auth.authenticated(cookieOf(auth.cookie(values.at(-1)))))
})

test("cookie is HttpOnly and SameSite=Strict", () => {
  const c = createLocalAuth({ stateDir: tmp(), log: {} }).cookie("v")
  assert.match(c, /HttpOnly/)
  assert.match(c, /SameSite=Strict/)
})

test("folders: unavailable without a host helper; the helper's answers are cleaned", async () => {
  const none = createFolders({ url: "", token: "" })
  assert.deepEqual(await none.list(), { available: false, folders: [] })
  await assert.rejects(none.add("rw"), /Windows, Mac and Linux apps/)
  // Each desktop app names itself when its helper is down.
  const down = async () => { throw new Error("ECONNREFUSED") }
  const linux = createFolders({ url: "http://host.docker.internal:8518", token: "t", hostOS: "linux", fetchImpl: down, log: {} })
  await assert.rejects(linux.list(), /the Linux app isn't answering\. Open clank from your app menu/)
  const mac = createFolders({ url: "http://host.docker.internal:8518", token: "t", hostOS: "mac", fetchImpl: down, log: {} })
  await assert.rejects(mac.list(), /the Mac app isn't answering\. Open clank from Applications/)

  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push([String(url), init.method, init.headers.authorization, init.body])
    if (init.method === "GET") return Response.json({ folders: [{ name: "proj", path: "C:\\proj", mode: "rw" }, { name: "docs", path: "D:\\docs", mode: "weird" }] })
    if (init.method === "POST") return Response.json({ added: { name: "proj", path: "C:\\proj", mode: "rw" }, restarting: true })
    return Response.json({ error: "No such folder" }, { status: 404 })
  }
  const f = createFolders({ url: "http://host.docker.internal:8518", token: "tok", fetchImpl, log: {} })
  const listed = await f.list()
  assert.deepEqual(listed.folders.map((x) => [x.name, x.mode, x.mount]), [["proj", "rw", "/workspace/folders/proj"], ["docs", "ro", "/workspace/folders/docs"]])
  assert.equal(calls[0][2], "Bearer tok")
  await assert.rejects(f.add("/etc"), /ro or rw/)
  assert.deepEqual((await f.add("rw")).restarting, true)
  assert.equal(calls[1][3], JSON.stringify({ mode: "rw" }))
  await assert.rejects(f.remove("nope"), (e) => e.status === 404)
})

test("Settings → Resources: limits are checked before the helper writes them", async () => {
  assert.deepEqual(checkResources({ mem: "6g", cpus: "1.5", pids: "1024" }), { mem: "6g", cpus: "1.5", pids: "1024" })
  assert.deepEqual(checkResources({ mem: "8", cpus: 4 }), { mem: "8g", cpus: "4" }, "GB by default; numbers as text")
  assert.deepEqual(checkResources({ mem: "12GB" }), { mem: "12g" })
  for (const mem of ["0g", "1.5g", "6m", "-1", "6g; rm -rf /", ""]) assert.throws(() => checkResources({ mem }), /Memory/, mem)
  for (const cpus of ["0.2", "1.25", "two", "1e3", ""]) assert.throws(() => checkResources({ cpus }), /CPUs/, cpus)
  for (const pids of ["64", "20000", "5x0", ""]) assert.throws(() => checkResources({ pids }), /Processes/, pids)
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push([new URL(url).pathname, init.method, init.body])
    if (init.method === "GET") return Response.json({ mem: "4g", cpus: "2", pids: "512", max: { memGB: 16, cpus: 8 } })
    const b = JSON.parse(init.body)
    if (b.mem === "32g") return Response.json({ error: "Memory: whole gigabytes from 1g to 16g (this computer has 16 GB)" }, { status: 400 })
    return Response.json({ ...b, max: { memGB: 16, cpus: 8 }, restarting: true })
  }
  const f = createFolders({ url: "http://host.docker.internal:8518", token: "tok", fetchImpl, log: {} })
  assert.deepEqual(await f.resources(), { mem: "4g", cpus: "2", pids: "512", max: { memGB: 16, cpus: 8 } })
  const r = await f.setResources({ mem: "6", cpus: "2", pids: "600" })
  assert.equal(r.restarting, true)
  assert.deepEqual(calls[1], ["/resources", "PUT", JSON.stringify({ mem: "6g", cpus: "2", pids: "600" })])
  await assert.rejects(f.setResources({ mem: "32g" }), (e) => e.status === 400 && /16 GB/.test(e.message))
  await assert.rejects(f.setResources({ mem: "x" }), /Memory/)
  assert.equal(calls.length, 3, "a bad value never reaches the helper")
  await assert.rejects(createFolders({ url: "", token: "" }).resources(), (e) => e.status === 404)
})
