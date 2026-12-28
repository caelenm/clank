// The gateway's sandbox port (keys added there, never in the agent's container):
// node --test apps/clank/tests/sandboxproxy.test.mjs
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { createSandboxProxy, gitPathAllowed, route } from "../gateway/sandboxproxy.mjs"
import { createSettings, endpointHeaders, gitconfig, mergeProviders, moveSecrets, providerBlock } from "../gateway/settings.mjs"

const endpoints = [{ id: "clank", providerID: "clank", baseURL: "https://api.example/v1", headers: { "X-Org": "o" } }]
const remotes = { gh: { id: "gh", baseURL: "https://github.com", username: "me" }, sub: { id: "sub", baseURL: "https://git.example/gitea" } }
const remote = (id) => remotes[id]
const r = (p) => route(new URL(p, "http://sandbox"), { endpoints, remote })

test("routes: model endpoints and git, nothing else", () => {
  assert.equal(r("/llm/clank/chat/completions").target.href, "https://api.example/v1/chat/completions")
  assert.equal(r("/llm/clank/models?x=1").target.href, "https://api.example/v1/models?x=1")
  assert.equal(r("/llm/nope/models")[0], 404)
  assert.equal(r("/llm/clank/models/meta-llama/Llama-3").kind, "llm")
  assert.equal(r("/llm/clank/embeddings").kind, "llm")
  // What else the key can do (spend it on files, fine-tunes, batches) stays closed.
  for (const p of ["files", "fine_tuning/jobs", "batches", "organization/api_keys", "chat/completions/x", "images/generations", ""])
    assert.equal(r(`/llm/clank/${p}`)[0], 403, p)
  assert.equal(r("/git/gh/me/repo.git/info/refs?service=git-upload-pack").target.href, "https://github.com/me/repo.git/info/refs?service=git-upload-pack")
  assert.equal(r("/git/sub/o/r.git/git-receive-pack").target.href, "https://git.example/gitea/o/r.git/git-receive-pack")
  assert.equal(r("/git/gh/me/repo.git/info/lfs/objects/batch").kind, "git")
  assert.equal(r("/git/gh/api/user")[0], 403, "not the host's API")
  assert.equal(r("/git/gh/me/repo/info/refs?service=evil")[0], 403)
  assert.equal(r("/git/gh/settings/tokens")[0], 403)
  assert.equal(r("/other")[0], 404)
  // ../ is resolved by URL parsing before routing: it can't leave a base path, and what it lands on
  // is checked like any other request.
  assert.equal(r("/llm/clank/../../git/gh/x")[0], 403)
  // Encoded dots are decoded and resolved the same way (here to /llm/admin: no such route).
  assert.equal(r("/llm/clank/%2e%2e/admin")[0], 404)
  // An encoded slash would reach the endpoint as a different path than the one checked.
  assert.equal(r("/llm/clank/a%2fb")[0], 400)
})

test("git paths: smart HTTP and LFS only", () => {
  assert.ok(gitPathAllowed("o/r.git/info/refs", "?service=git-receive-pack"))
  assert.ok(gitPathAllowed("o/r/git-upload-pack", ""))
  assert.ok(!gitPathAllowed("o/r/git-upload-pack", "?x=1"))
  assert.ok(!gitPathAllowed("o/r/info/refs", ""))
  assert.ok(gitPathAllowed("o/r.git/info/lfs/locks/verify", ""))
  assert.ok(!gitPathAllowed("o/r/raw/main/secret", ""))
})

test("opencode config and git config carry no secrets when proxied", () => {
  const e = { name: "E", baseURL: "https://api.example/v1", hasKey: true, headers: { "x-key": "s" }, models: [{ id: "m" }] }
  const block = providerBlock(e, "/config/secrets/k", "http://clank-gateway:8090/llm/clank")
  assert.deepEqual(block.options, { baseURL: "http://clank-gateway:8090/llm/clank", apiKey: "clank" })
  const merged = mergeProviders({}, [{ providerID: "clank", endpoint: e, keyFile: "/x" }], "", "", "http://clank-gateway:8090")
  assert.doesNotMatch(JSON.stringify(merged), /secrets|x-key/)
  const cfg = gitconfig([{ id: "gh", baseURL: "https://github.com" }], "/config/git", "http://clank-gateway:8090")
  assert.doesNotMatch(cfg, /credential|git-credentials/)
  assert.match(cfg, /\[url "http:\/\/clank-gateway:8090\/git\/gh\/"\]\n\tinsteadOf = "https:\/\/github\.com\/"/)
  assert.match(cfg, /excludesFile = [\\/]config[\\/]git[\\/]ignore/)
})

test("settings with a sandbox URL keep keys and tokens out of /config, and move old ones", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-sp-"))
  fs.mkdirSync(`${dir}/config/secrets`, { recursive: true })
  fs.writeFileSync(`${dir}/config/secrets/llm-api-key`, "sk-old")
  fs.writeFileSync(`${dir}/config/secrets/mcp-x-TOKEN`, "mcp")
  fs.writeFileSync(`${dir}/config/git-credentials`, "https://me:ghp_old@github.com\n")
  const s = createSettings({ stateDir: `${dir}/state`, configDir: `${dir}/config`, egressDir: `${dir}/egress`, sandboxUrl: "http://clank-gateway:8090", log: {} })
  assert.ok(!fs.existsSync(`${dir}/config/secrets/llm-api-key`))
  assert.ok(!fs.existsSync(`${dir}/config/git-credentials`))
  assert.ok(fs.existsSync(`${dir}/config/secrets/mcp-x-TOKEN`), "MCP secrets stay (local MCP servers need them)")
  assert.equal(s.apiKey("clank"), "sk-old")
  s.setClients(["10.1.0.0/24"])
  s.setEndpoint({ baseURL: "https://api.example/v1", apiKey: "sk-new", models: [{ id: "m" }], defaultModel: "m" })
  const r = s.saveRemote({ type: "github", username: "me", token: "ghp_new" })
  s.writeAll()
  const everything = (d) => fs.readdirSync(d, { recursive: true }).filter((f) => fs.statSync(path.join(d, f)).isFile()).map((f) => fs.readFileSync(path.join(d, f), "utf8")).join("\n")
  const config = everything(`${dir}/config`)
  assert.doesNotMatch(config, /sk-new|sk-old|ghp_new|ghp_old/)
  assert.equal(s.apiKey("clank"), "sk-new")
  assert.equal(s.token(r), "ghp_new")
  // Run twice: nothing left to move, nothing lost.
  moveSecrets(`${dir}/config`, `${dir}/state`, {})
  assert.equal(s.apiKey("clank"), "sk-new")
})

async function listen(handler) {
  const srv = http.createServer(handler)
  await new Promise((ok) => srv.listen(0, "127.0.0.1", ok))
  return srv
}

test("the proxy adds the key, drops the sandbox's own, streams, and refuses other networks", async () => {
  const seen = []
  const upstream = await listen((req, res) => {
    let body = ""
    req.on("data", (c) => (body += c))
    req.on("end", () => {
      seen.push({ url: req.url, auth: req.headers.authorization, org: req.headers["x-org"], body })
      res.writeHead(200, { "content-type": "text/event-stream", "set-cookie": "a=b" })
      res.write("data: 1\n\n")
      res.end("data: [DONE]\n\n")
    })
  })
  const base = `http://127.0.0.1:${upstream.address().port}/v1`
  const settings = {
    endpoints: () => [{ id: "clank", providerID: "clank", baseURL: base, headers: { "X-Org": "o" } }],
    remote: (id) => (id === "gh" ? { id, baseURL: `http://127.0.0.1:${upstream.address().port}`, username: "me" } : undefined),
    apiKey: () => "sk-secret",
    token: () => "ghp_secret",
  }
  let server = ["127.0.0.1"]
  const proxy = createSandboxProxy({ port: 0, settings, fromServer: async (a) => server.includes(a.replace(/^::ffff:/, "")), log: {} })
  const at = `http://127.0.0.1:${await proxy.start()}`
  try {
    const res = await fetch(`${at}/llm/clank/chat/completions`, {
      method: "POST",
      headers: { authorization: "Bearer agent-made-up", "content-type": "application/json" },
      body: JSON.stringify({ stream: true }),
    })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get("set-cookie"), null)
    assert.equal(await res.text(), "data: 1\n\ndata: [DONE]\n\n")
    assert.deepEqual(seen.at(-1), { url: "/v1/chat/completions", auth: "Bearer sk-secret", org: "o", body: '{"stream":true}' })

    const git = await fetch(`${at}/git/gh/me/r.git/info/refs?service=git-upload-pack`)
    assert.equal(git.status, 200)
    assert.equal(seen.at(-1).auth, "Basic " + Buffer.from("me:ghp_secret").toString("base64"))
    assert.equal((await fetch(`${at}/git/gh/api/user`)).status, 403)

    server = ["10.9.0.5"]
    assert.equal((await fetch(`${at}/llm/clank/models`)).status, 403, "not from the server container (the mcp container, say)")
    server = []
    assert.equal((await fetch(`${at}/llm/clank/models`)).status, 403, "server not known yet: closed")
  } finally {
    proxy.close()
    upstream.close()
  }
})

test("small model adaptation keeps required tools, full schemas and user text", async () => {
  const { adaptLocalRequest } = await import("../gateway/sandboxproxy.mjs")
  const model = { id: "small", context:4096 }
  const endpoint = {hosting:"self", models:[model]}
  const payload = { model:"small", tools:[{type:"function",function:{name:"read"}}], messages:[{role:"user",content:"check"}] }
  const first = structuredClone(payload)
  assert.equal(adaptLocalRequest(endpoint, first),true)
  assert.equal(first.parallel_tool_calls,false)
  assert.deepEqual(first.tools,payload.tools)
  assert.deepEqual(first.messages.at(-1),payload.messages[0])
  model.tools=false
  assert.equal(adaptLocalRequest(endpoint,{...payload,tool_choice:"required"}),false)
  assert.equal(adaptLocalRequest(endpoint,payload),true)
  assert.equal(payload.tools,undefined)
  // A model with a big window is adapted too when its endpoint is held to a small context limit.
  const big = { hosting: "self", models: [{ id: "small", context: 131072 }], context: { limit: 16384 } }
  assert.equal(adaptLocalRequest(big, structuredClone(first)), true)
  assert.equal(adaptLocalRequest({ ...big, context: { limit: 64000 } }, structuredClone(first)), false)
})

test("a summary for another service is masked on the way out; one that can't be read is refused", async () => {
  const seen = []
  const upstream = await listen((req, res) => {
    let body = ""
    req.on("data", (c) => (body += c))
    req.on("end", () => (seen.push({ body, mark: req.headers["x-clank-outside-summary"] }), res.end("{}")))
  })
  const settings = { endpoints: () => [{ id: "clank", providerID: "clank", hosting: "remote", baseURL: `http://127.0.0.1:${upstream.address().port}/v1` }], remote: () => undefined, apiKey: () => "", token: () => "" }
  const proxy = createSandboxProxy({ port: 0, settings, fromServer: async () => true, log: {} })
  const at = `http://127.0.0.1:${await proxy.start()}/llm/clank/chat/completions`
  const send = (body, headers = {}) => fetch(at, { method: "POST", headers: { "content-type": "application/json", ...headers }, body })
  const chat = JSON.stringify({ model: "m", messages: [{ role: "user", content: "mysql --password=hunter2 db" }] })
  try {
    // The chat's own requests keep what the model has to use.
    await send(chat)
    assert.equal(seen[0].body, chat)
    await send(chat, { "x-clank-outside-summary": "1" })
    assert.deepEqual([seen[1].body.includes("hunter2"), seen[1].body.includes("--password=[redacted]"), seen[1].mark], [false, true, undefined])
    assert.equal((await send("{ not json hunter2", { "x-clank-outside-summary": "1" })).status, 400)
    assert.equal(seen.length, 2)
  } finally {
    proxy.close()
    upstream.close()
  }
})

test("model endpoints see clank's name, never opencode's, unless the endpoint has one of its own", async () => {
  const names = []
  const upstream = await listen((req, res) => (names.push(req.headers["user-agent"]), req.resume(), res.end("{}")))
  let headers = {}
  const baseURL = `http://127.0.0.1:${upstream.address().port}/v1`
  const settings = { endpoints: () => [{ id: "clank", providerID: "clank", baseURL, headers }], remote: () => undefined, apiKey: () => "k", token: () => "" }
  const proxy = createSandboxProxy({ port: 0, settings, fromServer: async () => true, log: {} })
  const at = `http://127.0.0.1:${await proxy.start()}/llm/clank/chat/completions`
  const send = () => fetch(at, { method: "POST", headers: { "content-type": "application/json", "user-agent": "opencode/2.6.7" }, body: "{}" }).then((r) => r.text())
  try {
    await send()
    headers = { "User-Agent": "mine/1" }
    await send()
    assert.deepEqual(names, ["clank", "mine/1"])
  } finally {
    proxy.close()
    upstream.close()
  }
  // The gateway's own calls (Test, model lists, probes) go by the same name.
  assert.equal(endpointHeaders({}, { headers: {}, apiKey: "" })["user-agent"], "clank")
  assert.deepEqual(Object.entries(endpointHeaders({}, { headers: { "User-Agent": "mine/1" }, apiKey: "" })).filter(([k]) => /agent/i.test(k)), [["User-Agent", "mine/1"]])
})
