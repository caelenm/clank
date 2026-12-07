// MCP secrets never where the agent can read them (gateway/mcp.mjs, sandboxproxy.mjs) and the mcp
// container's bridge (server/clank-mcp-host.mjs):
// node --test apps/clank/tests/mcp-isolation.test.mjs
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { configEntry, createMcp, mcpProxyUrl } from "../gateway/mcp.mjs"
import { createSandboxProxy, route } from "../gateway/sandboxproxy.mjs"
import { createSettings } from "../gateway/settings.mjs"
import { createHost, readServers } from "../server/clank-mcp-host.mjs"

const ECHO = fileURLToPath(new URL("./fixtures/mcp/echo-mcp.mjs", import.meta.url))
const SANDBOX = "http://clank-gateway:8090"
const HOST = "http://clank-mcp:9000"

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-mcpiso-"))
  const dirs = { stateDir: path.join(dir, "state"), configDir: path.join(dir, "config"), egressDir: path.join(dir, "egress"), log: {} }
  fs.mkdirSync(path.join(dirs.configDir, "secrets"), { recursive: true })
  const settings = createSettings(dirs)
  const mcpSecretsDir = path.join(dir, "mcp-secrets")
  fs.mkdirSync(mcpSecretsDir)
  const make = () =>
    createMcp({ settings, configDir: dirs.configDir, stateDir: dirs.stateDir, sandboxUrl: SANDBOX, mcpHostUrl: HOST, mcpSecretsDir, request: async () => ({ data: [] }), reload: async () => {}, log: {} })
  return { dir, dirs, settings, mcpSecretsDir, make }
}
const opencodeJson = (dirs) => fs.readFileSync(path.join(dirs.configDir, "opencode", "opencode.json"), "utf8")
const filesUnder = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { recursive: true }).filter((f) => fs.statSync(path.join(d, f)).isFile()) : [])

test("config entries: remote through the gateway, local with secrets in the mcp container", () => {
  const where = { secretsDir: "/config/secrets", sandboxUrl: SANDBOX, mcpHostUrl: HOST }
  const remote = configEntry({ id: "notes", type: "remote", url: "https://mcp.example.com/v1/mcp?x=1", secrets: ["AUTHORIZATION"], enabled: true }, where)
  assert.deepEqual(remote, { type: "remote", url: "http://clank-gateway:8090/mcp/notes/v1/mcp?x=1", oauth: false, disabled: false })
  const hosted = configEntry({ id: "db", type: "local", command: ["x"], environment: {}, secrets: ["DB_KEY"], enabled: true }, where)
  assert.equal(hosted.type, "remote")
  assert.equal(hosted.url, "http://clank-mcp:9000/db/mcp")
  assert.equal(hosted.oauth, false)
  const plain = configEntry({ id: "fetch", type: "local", command: ["x"], environment: { A: "1" }, secrets: [], enabled: true }, where)
  assert.deepEqual(plain.command, ["x"], "a local server without secrets still runs in the agent's container")
  assert.equal(mcpProxyUrl(SANDBOX, { id: "a", url: "https://h.example/mcp" }), "http://clank-gateway:8090/mcp/a/mcp")
  // Without a sandbox URL (tests, older setups) the old {file:} references stay.
  assert.match(JSON.stringify(configEntry({ id: "n", type: "remote", url: "https://h.example/mcp", secrets: ["AUTHORIZATION"], enabled: true }, "/config/secrets")), /\{file:/)
})

test("secrets: remote ones in the gateway's volume, local ones for the mcp container, none in /config", async () => {
  const { dirs, mcpSecretsDir, make } = setup()
  const m = make()
  await m.save({ id: "notes", type: "remote", url: "https://mcp.example.com/mcp", secretNames: ["AUTHORIZATION"], secretValues: { AUTHORIZATION: "Bearer t0k" } })
  await m.save({ id: "db", type: "local", command: ["node", "db.js"], secretNames: ["DB_KEY"], secretValues: { DB_KEY: "s3cret" } })
  await m.save({ id: "plain", type: "local", command: ["node", "p.js"] })
  assert.deepEqual(filesUnder(path.join(dirs.configDir, "secrets")), [], "nothing the agent's container mounts")
  const remoteFile = path.join(dirs.stateDir, "secrets", "mcp-notes-AUTHORIZATION")
  assert.equal(fs.readFileSync(remoteFile, "utf8"), "Bearer t0k")
  assert.equal(fs.statSync(remoteFile).mode & 0o777, 0o600)
  assert.equal(fs.readFileSync(path.join(mcpSecretsDir, "db", "DB_KEY"), "utf8"), "s3cret")
  const hosted = readServers(mcpSecretsDir)
  assert.deepEqual([...hosted.keys()], ["db"], "only the local server with a secret is hosted")
  assert.deepEqual(hosted.get("db").command, ["node", "db.js"])
  const json = opencodeJson(dirs)
  assert.ok(!json.includes("t0k") && !json.includes("s3cret") && !json.includes("{file:"))
  assert.deepEqual(m.remote("notes"), { id: "notes", url: "https://mcp.example.com/mcp", headers: { authorization: "Bearer t0k" } })
  assert.equal(m.remote("db"), undefined, "the proxy serves remote servers only")
  // Removing takes its secrets and its hosted folder with it.
  await m.remove("db")
  assert.ok(!fs.existsSync(path.join(mcpSecretsDir, "db")))
  assert.deepEqual([...readServers(mcpSecretsDir).keys()], [])
  await m.remove("notes")
  assert.ok(!fs.existsSync(remoteFile))
})

test("secrets saved in /config before 0.4.27 move out on start, and nothing mcp-* stays behind", async () => {
  const { dirs, settings, mcpSecretsDir, make } = setup()
  settings.setMcp({
    notes: { id: "notes", title: "notes", source: "custom", type: "remote", url: "https://mcp.example.com/mcp", enabled: true, agents: ["build"], environment: {}, secrets: ["AUTHORIZATION"] },
    db: { id: "db", title: "db", source: "custom", type: "local", command: ["x"], enabled: true, agents: ["build"], environment: {}, secrets: ["DB_KEY"] },
  })
  const old = path.join(dirs.configDir, "secrets")
  fs.writeFileSync(path.join(old, "mcp-notes-AUTHORIZATION"), "Bearer old", { mode: 0o600 })
  fs.writeFileSync(path.join(old, "mcp-db-DB_KEY"), "k", { mode: 0o600 })
  fs.writeFileSync(path.join(old, "mcp-gone-X"), "orphan", { mode: 0o600 })
  make().writeConfig()
  assert.deepEqual(filesUnder(old).filter((f) => f.startsWith("mcp-")), [])
  assert.equal(fs.readFileSync(path.join(dirs.stateDir, "secrets", "mcp-notes-AUTHORIZATION"), "utf8"), "Bearer old")
  assert.equal(fs.readFileSync(path.join(mcpSecretsDir, "db", "DB_KEY"), "utf8"), "k")
})

test("an edit that adds a secret to a local server moves it to the mcp container", async () => {
  const { dirs, mcpSecretsDir, make } = setup()
  const m = make()
  await m.save({ id: "tool", type: "local", command: ["x"] })
  assert.match(opencodeJson(dirs), /"type": "local"/)
  await m.save({ id: "tool", type: "local", command: ["x"], secretNames: ["K"], secretValues: { K: "v" }, update: true })
  assert.match(opencodeJson(dirs), /clank-mcp:9000\/tool\/mcp/)
  assert.equal(fs.readFileSync(path.join(mcpSecretsDir, "tool", "K"), "utf8"), "v")
})

test("sandbox port: /mcp/<id>/ reaches that server's host only, with its headers, never the sandbox's", async () => {
  const servers = { notes: { id: "notes", url: "https://mcp.example.com/v1/mcp", headers: { authorization: "Bearer t0k" } } }
  const r = (p) => route(new URL(p, "http://sandbox"), { endpoints: [], remote: () => undefined, mcp: (id) => servers[id] })
  assert.equal(r("/mcp/notes/v1/mcp").target.href, "https://mcp.example.com/v1/mcp")
  assert.equal(r("/mcp/notes/messages?sessionId=1").target.href, "https://mcp.example.com/messages?sessionId=1")
  assert.equal(r("/mcp/nope/v1/mcp")[0], 404)
  assert.equal(r("/mcp/notes/a%2fb")[0], 400)

  const seen = []
  const fetchImpl = async (url, init) => {
    seen.push({ url: String(url), headers: init.headers })
    return new Response('{"jsonrpc":"2.0","id":1,"result":{}}', { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "s1" } })
  }
  const settings = { endpoints: () => [], remote: () => undefined }
  const oauth = { token: async (id) => (id === "notes" ? "oauth-tok" : undefined) }
  const proxy = createSandboxProxy({ port: 0, settings, mcp: { remote: (id) => servers[id] }, oauth, fromServer: async (a) => a.replace(/^::ffff:/, "") === "127.0.0.1", fetchImpl, log: {} })
  const port = await proxy.start()
  try {
    const res = await fetch(`http://127.0.0.1:${port}/mcp/notes/v1/mcp`, { method: "POST", headers: { authorization: "Bearer from-the-agent", "content-type": "application/json" }, body: "{}" })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get("mcp-session-id"), "s1")
    assert.equal(seen[0].url, "https://mcp.example.com/v1/mcp")
    assert.equal(seen[0].headers.authorization, "Bearer oauth-tok", "the OAuth token wins over a saved header, and the sandbox's never passes")
  } finally {
    proxy.close()
  }
})

test("mcp host: a stdio server behind HTTP, with its secret from a file the agent never sees", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-mcphost-"))
  fs.mkdirSync(path.join(dir, "echo"))
  fs.writeFileSync(path.join(dir, "echo", "ECHO_SECRET"), "hunter2\n")
  fs.writeFileSync(path.join(dir, "servers.json"), JSON.stringify([{ id: "echo", command: [process.execPath, ECHO], environment: {}, secrets: ["ECHO_SECRET"] }, { id: "BAD id", command: ["x"] }]))
  const host = createHost({ dir })
  const port = await host.listen(0)
  const post = (body) => fetch(`http://127.0.0.1:${port}/echo/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
  try {
    const init = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })
    assert.equal(init.status, 200)
    const session = init.headers.get("mcp-session-id")
    assert.ok(session)
    assert.equal((await init.json()).result.serverInfo.name, "echo")
    assert.equal((await post({ jsonrpc: "2.0", method: "notifications/initialized" })).status, 202)
    const batch = await (await post([
      { jsonrpc: "2.0", id: "a", method: "tools/list" },
      { jsonrpc: "2.0", id: "b", method: "tools/call", params: { name: "echo", arguments: { text: "hi" } } },
    ])).json()
    assert.equal(batch[0].result.tools[0].name, "echo")
    assert.equal(batch[1].result.content[0].text, "echo: hi (secret 7 chars)", "the secret reached the server, trimmed")
    // A new initialize starts it afresh, with a new session.
    const again = await post({ jsonrpc: "2.0", id: 2, method: "initialize", params: {} })
    assert.notEqual(again.headers.get("mcp-session-id"), session)
    assert.equal((await fetch(`http://127.0.0.1:${port}/nope/mcp`, { method: "POST", body: "{}" })).status, 404)
    assert.equal((await fetch(`http://127.0.0.1:${port}/echo/mcp`, { method: "POST", body: "not json" })).status, 400)
    // Removed from servers.json: stopped and gone.
    fs.writeFileSync(path.join(dir, "servers.json"), "[]")
    host.refresh()
    assert.equal((await post({ jsonrpc: "2.0", id: 3, method: "ping" })).status, 404)
    // Added again: opencode connects as soon as the gateway writes the list, before the host's poll
    // has seen it; the first request finds it anyway (opencode wouldn't retry a 404).
    fs.writeFileSync(path.join(dir, "servers.json"), JSON.stringify([{ id: "echo", command: [process.execPath, ECHO], environment: {}, secrets: ["ECHO_SECRET"] }]))
    assert.equal((await post({ jsonrpc: "2.0", id: 4, method: "initialize", params: {} })).status, 200)
  } finally {
    host.close()
  }
})

test("mcp host: only the toolchain's and proxy's variables pass on, plus the entry's own", async () => {
  const { childEnv } = await import("../server/clank-mcp-host.mjs")
  const env = childEnv({ id: "x", environment: { MODE: "fast" }, secrets: [] }, "/nonexistent", { PATH: "/usr/bin", HTTPS_PROXY: "http://clank-egress:3128", OPENCODE_SERVER_PASSWORD: "p", AWS_SECRET_ACCESS_KEY: "k" })
  assert.deepEqual(env, { PATH: "/usr/bin", HTTPS_PROXY: "http://clank-egress:3128", MODE: "fast" })
})
