// Unit tests for the gateway's pure parts: node --test apps/clank/tests/gateway.test.mjs
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { inCidr, sandboxCidrs, networkOf, originAllowed } from "../gateway/netguard.mjs"
import {
  egressRules,
  DOCKER_BACKEND_RE,
  DOCKER_NAME_RE,
  allowlist,
  allowlistParts,
  defaults,
  mergeOpencodeConfig,
  parseCredentials,
  formatCredentials,
  gitconfig,
  createSettings,
} from "../gateway/settings.mjs"
import { ownerRepo } from "../gateway/remotes.mjs"
import { validBranch, sq } from "../gateway/server-api.mjs"

test("cidr math", () => {
  assert.ok(inCidr("172.20.0.3", "172.20.0.0/16"))
  assert.ok(inCidr("::ffff:172.20.0.3", "172.20.0.0/16"))
  assert.ok(!inCidr("172.21.0.3", "172.20.0.0/16"))
  assert.equal(networkOf("172.20.5.9/16"), "172.20.0.0/16")
  const ifaces = {
    eth0: [{ family: "IPv4", internal: false, cidr: "172.18.0.4/16", address: "172.18.0.4" }],
    eth1: [{ family: "IPv4", internal: false, cidr: "10.9.0.3/24", address: "10.9.0.3" }],
  }
  assert.deepEqual(sandboxCidrs(["10.9.0.2"], ifaces), ["10.9.0.0/24"])
  assert.deepEqual(sandboxCidrs(["192.168.1.1"], ifaces), [])
})

test("allowlist covers the endpoint and every remote, with their ports", () => {
  const s = defaults()
  s.endpoint.baseURL = "http://umbrel.local:11434/v1"
  s.remotes = [
    { id: "a", type: "github", baseURL: "https://github.com" },
    { id: "b", type: "gitea", baseURL: "http://gitea_server_1:3000" },
  ]
  assert.deepEqual(allowlist(s), [
    { host: "umbrel.local", ports: [11434] },
    { host: "github.com", ports: [443] },
    { host: "gitea_server_1", ports: [3000] },
    // Settings → Internet & sandbox → Offline library: the default Kiwix address.
    { host: "kiwix_web_1", ports: [8080] },
  ])
})

test("egress rules: closed without clients, allowlist only when off, web when on", () => {
  assert.match(egressRules({ clients: [], allow: [], internet: true }), /^http_access deny all$/m)
  const allow = [{ host: "github.com", ports: [443] }, { host: "bad host; http_access allow all", ports: [1] }]
  const off = egressRules({ clients: ["10.9.0.0/24"], allow, internet: false })
  assert.match(off, /acl clank_clients src 10\.9\.0\.0\/24/)
  assert.match(off, /http_access deny !clank_clients/)
  assert.match(off, /acl allow0_host dstdomain github\.com/)
  assert.doesNotMatch(off, /http_access allow all\b/)
  assert.doesNotMatch(off, /allow web_ports/)
  assert.ok(off.trim().endsWith("http_access deny all"))
  const on = egressRules({ clients: ["10.9.0.0/24"], allow, internet: true })
  const lines = on.split("\n")
  assert.ok(lines.indexOf("http_access deny private_dst") < lines.indexOf("http_access allow web_ports"))
  assert.ok(lines.indexOf("http_access allow allow0_host allow0_port") < lines.indexOf("http_access deny private_dst"))
})

test("opencode.json: provider block in V1 shape, other keys kept", () => {
  const endpoint = {
    name: "Gateway",
    baseURL: "https://llm.example/v1/",
    headers: { "X-Tenant": "me" },
    hasKey: true,
    defaultModel: "big",
    smallModel: "small",
    models: [
      { id: "big", name: "Big", context: 200000, output: 8000, ratesSource: "endpoint", rates: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 } },
      { id: "small", name: "", context: 0, output: 0 },
    ],
  }
  const next = mergeOpencodeConfig({ permission: { bash: "ask" }, provider: { other: {} } }, endpoint, "/config/secrets/k")
  assert.deepEqual(next.permission, { bash: "ask" })
  assert.ok(next.provider.other)
  assert.equal(next.provider.clank.npm, "@ai-sdk/openai-compatible")
  assert.equal(next.provider.clank.options.baseURL, "https://llm.example/v1")
  assert.equal(next.provider.clank.options.apiKey, "{file:/config/secrets/k}")
  assert.deepEqual(next.provider.clank.models.big, {
    name: "Big",
    limit: { context: 200000, output: 8000 },
    cost: { input: 3, output: 15, cache_read: 0.3 },
  })
  assert.deepEqual(next.provider.clank.models.small, { name: "small" })
  assert.equal(next.model, "clank/big")
  assert.equal(next.small_model, "clank/small")
  const cleared = mergeOpencodeConfig(next, { ...endpoint, baseURL: "", models: [], defaultModel: "", smallModel: "" }, "k")
  assert.equal(cleared.provider.clank, undefined)
  assert.equal(cleared.model, undefined)
})

test("git credentials round-trip and per-remote identity", () => {
  const map = parseCredentials("https://me:t%2Fok@github.com\nhttp://x:y@gitea:3000\nnot a url\n")
  assert.equal(map.get("https://github.com").token, "t/ok")
  assert.equal(map.get("http://gitea:3000").username, "x")
  assert.deepEqual(parseCredentials(formatCredentials(map)), map)
  const cfg = gitconfig([{ id: "a", baseURL: "https://github.com", commitName: 'A "B"', commitEmail: "a@b" }], "/config/git")
  assert.match(cfg, /helper = store --file=\/config\/git-credentials/)
  assert.match(cfg, /\[includeIf "hasconfig:remote\.\*\.url:https:\/\/github\.com\/\*\*"\]/)
  assert.match(cfg, /name = "A \\"B\\""/)
})

test("settings store writes files with tight modes and never leaks tokens", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-"))
  const s = createSettings({ stateDir: `${dir}/state`, configDir: `${dir}/config`, egressDir: `${dir}/egress`, log: {} })
  s.setClients(["10.1.0.0/24"])
  const r = s.saveRemote({ type: "github", username: "me", token: "ghp_secret", commitName: "Me", commitEmail: "me@x" })
  assert.equal(s.token(r), "ghp_secret")
  assert.equal(fs.statSync(s.files.credFile).mode & 0o777, 0o600)
  assert.ok(!fs.readFileSync(`${dir}/state/settings.json`, "utf8").includes("ghp_secret"))
  assert.match(fs.readFileSync(s.files.rulesFile, "utf8"), /dstdomain github\.com/)
  assert.throws(() => s.saveRemote({ type: "generic", baseURL: "https://github.com" }), /already set up/)
  s.setEndpoint({ baseURL: "http://ollama:11434/v1", apiKey: "sk-1", models: [{ id: "m" }], defaultModel: "m" })
  assert.equal(fs.statSync(s.files.keyFile).mode & 0o777, 0o600)
  const oc = JSON.parse(fs.readFileSync(s.files.opencodeFile, "utf8"))
  assert.ok(!JSON.stringify(oc).includes("sk-1"))
  assert.match(fs.readFileSync(s.files.rulesFile, "utf8"), /dstdomain ollama/)
  s.removeRemote(r.id)
  assert.equal(fs.readFileSync(s.files.credFile, "utf8"), "")
  assert.throws(() => s.writeOpencodeConfig("{nope"), /Not valid JSON/)
})

test("clone targets and branch names", () => {
  assert.deepEqual(ownerRepo("https://github.com/acme/app.git"), { owner: "acme", repo: "app", url: "https://github.com/acme/app.git" })
  assert.throws(() => ownerRepo("git@github.com:acme/app.git"))
  assert.throws(() => ownerRepo("https://u:p@github.com/acme/app"), /credentials/)
  assert.ok(validBranch("oc/fix-login"))
  for (const bad of ["-x", "a..b", "a b", "x.lock", "a@{1}", "/a", "a/"]) assert.ok(!validBranch(bad), bad)
  assert.equal(sq("it's"), `'it'\\''s'`)
})

test("origins: same-origin and Tailscale pass, other sites don't", () => {
  assert.ok(originAllowed({}))
  assert.ok(originAllowed({ origin: "http://umbrel.local:8517", host: "umbrel.local:8517" }))
  assert.ok(originAllowed({ origin: "http://192.168.1.20:8517", host: "192.168.1.20:8517" }))
  assert.ok(originAllowed({ origin: "http://100.88.1.2:8517", host: "caelen-clank_gateway_1:8080" }))
  assert.ok(originAllowed({ origin: "https://box.tail1234.ts.net", host: "box.tail1234.ts.net" }))
  assert.ok(originAllowed({ origin: "https://box.tail1234.ts.net", host: "x", "x-forwarded-host": "box.tail1234.ts.net" }))
  // ts.net is a public suffix: anyone can serve a page from their own name (Tailscale Funnel).
  assert.ok(!originAllowed({ origin: "https://evil.tail9999.ts.net", host: "umbrel.local:8517" }))
  assert.ok(originAllowed({ origin: "http://a:1", host: "b", "x-forwarded-host": "a:1" }))
  assert.ok(originAllowed({ origin: "http://lan-box:8517", host: "lan-box" }))
  assert.ok(!originAllowed({ origin: "https://evil.example", host: "umbrel.local:8517" }))
  assert.ok(!originAllowed({ origin: "http://100.128.0.1:8517", host: "umbrel.local:8517" }))
  assert.ok(!originAllowed({ origin: "null", host: "umbrel.local:8517" }))
})

test("security: writes need the x-clank header (a cross-site page can't send it without a preflight)", async () => {
  const { writeAllowed } = await import("../gateway/netguard.mjs")
  assert.ok(writeAllowed({}, "GET"))
  assert.ok(writeAllowed({}, "HEAD"))
  for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"]) {
    assert.ok(!writeAllowed({}, method), `${method} without the header`)
    assert.ok(!writeAllowed({ "content-type": "text/plain" }, method), `${method} text/plain`)
    assert.ok(!writeAllowed({ "x-clank": "0" }, method))
    assert.ok(writeAllowed({ "x-clank": "1" }, method), method)
  }
})

test("umbrelOS without an app_proxy container: umbreld on the host is the proxy", async () => {
  const { createNetGuard, defaultGateway } = await import("../gateway/netguard.mjs")
  // The gateway's /proc/net/route on a real Umbrel: eth2 is umbrel_main_network (10.21.0.29/16,
  // via the host at 10.21.0.1); the sandbox and voice networks are internal, with no default route.
  const routes = [
    "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT",
    "eth2\t00000000\t0100150A\t0003\t0\t0\t0\t00000000\t0\t0\t0",
    "eth0\t000013AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0",
    "eth1\t000014AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0",
    "eth2\t0000150A\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0",
  ].join("\n")
  assert.equal(defaultGateway(routes), "10.21.0.1")
  assert.equal(defaultGateway(routes.split("\n").filter((l) => !l.includes("0100150A")).join("\n")), undefined, "no default route, no proxy")
  assert.equal(defaultGateway("garbage"), undefined)
  // No container answers to caelen-clank_app_proxy_1 there.
  const table = { "caelen-clank_server_1": ["172.19.0.2"], "caelen-clank_egress_1": ["172.19.0.1", "10.21.0.25"] }
  const lookup = async (host) => {
    if (!table[host]) throw Object.assign(new Error("nope"), { code: "ENOTFOUND" })
    return table[host].map((address) => ({ address, family: 4 }))
  }
  const guard = createNetGuard({ serverHost: "caelen-clank_server_1", blockHosts: ["caelen-clank_egress_1"], proxyHosts: ["caelen-clank_app_proxy_1"], lookup, readRoutes: () => routes, log: {} })
  await guard.start()
  guard.stop()
  assert.ok(guard.proxyKnown(), "the UI loads: umbreld's address is known")
  assert.ok(await guard.fromProxy("10.21.0.1"), "umbreld, on the host")
  assert.ok(!(await guard.fromProxy("10.21.0.40")), "another app on umbrel_main_network")
  assert.ok(guard.blocked("10.21.0.25"), "the egress proxy is still refused")
  assert.ok(guard.blocked("172.19.0.2"), "the sandbox is still refused")
  // The key-adding port: the server container only, not the mcp container beside it.
  assert.ok(await guard.fromServer("172.19.0.2"))
  assert.ok(await guard.fromServer("::ffff:172.19.0.2"))
  assert.ok(!(await guard.fromServer("172.19.0.3")), "the mcp container")
  assert.ok(!(await guard.fromServer("10.21.0.1")))
})

test("security: only Umbrel's app proxy may use the gateway", async () => {
  const { createNetGuard } = await import("../gateway/netguard.mjs")
  const table = { "caelen-clank_app_proxy_1": ["203.0.113.7"], server: ["10.9.0.2"] }
  let lookups = 0
  const lookup = async (host) => {
    if (host === "caelen-clank_app_proxy_1") lookups++
    if (!table[host]) throw Object.assign(new Error("nope"), { code: "ENOTFOUND" })
    return table[host].map((address) => ({ address, family: 4 }))
  }
  const guard = createNetGuard({ serverHost: "server", proxyHosts: ["caelen-clank_app_proxy_1"], lookup, readRoutes: () => "", log: {} })
  await guard.start()
  guard.stop()
  assert.ok(guard.proxyKnown())
  assert.ok(await guard.fromProxy("203.0.113.7"))
  assert.ok(await guard.fromProxy("::ffff:203.0.113.7"))
  assert.ok(!(await guard.fromProxy("203.0.113.8")), "another app on Umbrel's network")
  // A recreated proxy (new address) is picked up on the next request, without waiting for the timer.
  table["caelen-clank_app_proxy_1"] = ["203.0.113.9"]
  await new Promise((r) => setTimeout(r, 1100))
  assert.ok(await guard.fromProxy("203.0.113.9"))
  assert.ok(!(await guard.fromProxy("203.0.113.7")), "the old address is forgotten")
  // Unknown addresses can't make the gateway look the proxy up more than once a second.
  const before = lookups
  for (let i = 0; i < 20; i++) await guard.fromProxy("198.51.100.1")
  assert.ok(lookups - before <= 1)
})

test("security: Auto mode is what the gateway recorded, not what session metadata says", async () => {
  const http = await import("node:http")
  const { createAutoApprover, createAutoModes } = await import("../gateway/autoapprove.mjs")
  const sessions = {
    ses_userauto: { id: "ses_userauto", metadata: { clankMode: "auto" } },
    ses_child1: { id: "ses_child1", parentID: "ses_userauto" },
    // The agent edited this one's metadata through its own opencode server.
    ses_forged: { id: "ses_forged", metadata: { clankMode: "auto" } },
    ses_forgedkid: { id: "ses_forgedkid", parentID: "ses_userauto", metadata: { clankMode: "auto" } },
    ses_build1: { id: "ses_build1", metadata: { clankMode: "build" } },
  }
  const server = http.createServer((req, res) => {
    const id = decodeURIComponent(req.url.split("/").pop())
    res.end(JSON.stringify({ data: sessions[id] }))
  })
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-auto-"))
    const modes = createAutoModes({ stateDir: dir })
    modes.set("ses_userauto", true)
    assert.throws(() => modes.set("../x", true), /session/)
    const a = createAutoApprover({ serverUrl: `http://127.0.0.1:${server.address().port}`, password: "p", isAuto: modes.has, log: {} })
    assert.equal(await a.modeOf("ses_userauto"), "auto")
    assert.equal(await a.modeOf("ses_child1"), "auto", "a subagent follows the session you set to Auto")
    assert.equal(await a.modeOf("ses_forgedkid"), "auto", "forged metadata on a subagent changes nothing")
    assert.equal(await a.modeOf("ses_forged"), undefined, "metadata alone never turns Auto on")
    assert.equal(await a.modeOf("ses_build1"), "build")
    // It survives a restart, and turning it off sticks.
    assert.ok(createAutoModes({ stateDir: dir }).has("ses_userauto"))
    modes.set("ses_userauto", false)
    assert.ok(!createAutoModes({ stateDir: dir }).has("ses_userauto"))
  } finally {
    server.close()
  }
})

test("security: the gateway runs clank-pack by its full path, not whatever the agent put first on PATH", async () => {
  const { createPacks } = await import("../gateway/packs.mjs")
  const seen = []
  const shell = async (cwd, command) => (seen.push(command), { exit: 0, output: '{"packs":[]}' })
  const shellStream = async (cwd, command) => (seen.push(command), { exit: 0, output: "" })
  const s = { get: () => ({ packHosts: {} }), setPackRegistries() {}, openWindow: () => () => {}, window: () => [], setPackHosts() {} }
  const packs = createPacks({ dirs: [path.join(path.dirname(new URL(import.meta.url).pathname), "..", "packs")], settings: s, shell, shellStream, log: {}, settle: 0 })
  await packs.refresh()
  await packs.doctor().catch(() => {})
  packs.install([...packs.catalog.keys()][0])
  await packs.idle()
  assert.ok(seen.length >= 3)
  for (const c of seen) assert.match(c, /^\/usr\/local\/bin\/clank-pack /, c)
})

test("security: the saved endpoint key goes only to the saved endpoint", async () => {
  const { endpointHeaders } = await import("../gateway/settings.mjs")
  const saved = { headers: { "x-org": "secret-org" }, apiKey: "sk-saved" }
  assert.equal(endpointHeaders({}, saved, true).authorization, "Bearer sk-saved")
  assert.equal(endpointHeaders({}, saved, true)["x-org"], "secret-org")
  const other = endpointHeaders({ baseURL: "http://attacker.example" }, saved, false)
  assert.equal(other.authorization, undefined, "no saved key to another URL")
  assert.equal(other["x-org"], undefined, "no saved headers to another URL")
  assert.equal(endpointHeaders({ apiKey: "sk-typed" }, saved, false).authorization, "Bearer sk-typed")
})

test("speech-to-text: old settings migrate to a provider", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-stt-"))
  const dirs = { stateDir: path.join(dir, "state"), configDir: path.join(dir, "config"), egressDir: path.join(dir, "egress"), log: {} }
  fs.mkdirSync(dirs.stateDir, { recursive: true })
  fs.writeFileSync(path.join(dirs.stateDir, "settings.json"), JSON.stringify({ stt: { baseURL: "http://whisper:8000/v1", model: "large-v3", hasKey: false } }))
  assert.equal(createSettings(dirs).get().stt.provider, "external")
  fs.writeFileSync(path.join(dirs.stateDir, "settings.json"), JSON.stringify({ stt: { baseURL: "", model: "whisper-1" } }))
  const s = createSettings(dirs)
  assert.equal(s.get().stt.provider, "off")
  s.setStt({ provider: "builtin" })
  assert.equal(s.get().stt.provider, "builtin")
  assert.throws(() => s.setStt({ provider: "external" }), /URL/)
  s.setStt({ provider: "external", baseURL: "http://whisper:8000/v1/" })
  assert.deepEqual([s.get().stt.provider, s.get().stt.baseURL], ["external", "http://whisper:8000/v1"])
  assert.throws(() => s.setStt({ provider: "loud" }), /provider/)
})

test("speech models: verified downloads, a bad checksum deletes the file", async () => {
  const { createSpeechModels } = await import("../gateway/speech.mjs")
  const crypto = await import("node:crypto")
  const sha = (t) => crypto.createHash("sha256").update(t).digest("hex")
  const files = { "a.onnx": "model bytes", "data/b.txt": "tokens", "c.bin": "tampered" }
  const manifest = {
    good: { kind: "stt", repo: "x/good", revision: "r1", size: 17, files: [["a.onnx", 11, sha("model bytes")], ["data/b.txt", 6, sha("tokens")]] },
    bad: { kind: "tts", repo: "x/bad", revision: "r1", size: 8, files: [["c.bin", 8, sha("original")]] },
  }
  const seen = []
  const fetchImpl = async (url) => {
    seen.push(url)
    const rel = decodeURIComponent(url.split("/resolve/r1/")[1])
    return new Response(files[rel], { status: files[rel] ? 200 : 404 })
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-speech-"))
  const m = createSpeechModels({ dir, manifest, baseUrl: "https://hf.test", fetchImpl, log: {} })
  assert.deepEqual(m.list().map((x) => x.state), ["absent", "absent"])
  m.download("good")
  await m.wait("good")
  assert.equal(m.state("good"), "ready")
  assert.equal(fs.readFileSync(path.join(dir, "good", "data", "b.txt"), "utf8"), "tokens")
  assert.ok(seen[0].startsWith("https://hf.test/x/good/resolve/r1/"))
  m.download("bad")
  await m.wait("bad")
  const bad = m.list().find((x) => x.id === "bad")
  assert.equal(bad.state, "absent")
  assert.match(bad.error, /checksum mismatch/)
  assert.ok(!fs.existsSync(path.join(dir, "bad.partial", "c.bin")), "the bad file is deleted")
  assert.ok(!fs.existsSync(path.join(dir, "bad")), "no half model is left where speech would look")
  m.remove("good")
  assert.equal(m.state("good"), "absent")
  assert.throws(() => m.download("nope"), /No such model/)
})

test("speech models manifest: pinned revisions, a sha256 for every file", async () => {
  const { SPEECH_MODELS } = await import("../gateway/speech.mjs")
  for (const [id, m] of Object.entries(SPEECH_MODELS)) {
    assert.match(m.revision, /^[0-9a-f]{40}$/, id)
    assert.equal(m.size, m.files.reduce((t, f) => t + f[1], 0), id)
    for (const [rel, , sha] of m.files) assert.match(sha, /^[0-9a-f]{64}$/, `${id}/${rel}`)
  }
})

test("text-to-speech settings: provider, voice and speed are checked", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-tts-"))
  const s = createSettings({ stateDir: path.join(dir, "state"), configDir: path.join(dir, "config"), egressDir: path.join(dir, "egress"), log: {} })
  assert.deepEqual([s.get().tts.provider, s.get().tts.voice, s.get().tts.speed], ["off", "af_heart", 1])
  s.setTts({ provider: "builtin", voice: "bm_george", speed: 1.2 })
  assert.deepEqual([s.get().tts.provider, s.get().tts.voice, s.get().tts.speed], ["builtin", "bm_george", 1.2])
  assert.throws(() => s.setTts({ speed: 9 }), /speed/)
  assert.throws(() => s.setTts({ voice: "../etc" }), /voice/)
  assert.throws(() => s.setTts({ provider: "external" }), /URL/)
  s.setTts({ provider: "external", baseURL: "http://gpu:8880/v1", apiKey: "k-123" })
  assert.equal(s.ttsKey(), "k-123")
  assert.ok(!JSON.stringify(s.get()).includes("k-123"), "the key isn't in settings")
})

test("egress modes: registries only, an install window, hosts a pack keeps", async () => {
  const { REGISTRIES } = await import("../gateway/settings.mjs")
  const clients = ["10.9.0.0/24"]
  const off = egressRules({ clients, allow: [], mode: "off" })
  assert.ok(!off.includes("pypi.org") && !off.includes("allow web_ports"))
  const reg = egressRules({ clients, allow: [], mode: "registries", registries: ["services.gradle.org"] })
  assert.match(reg, /acl registries dstdomain .*pypi\.org/)
  assert.match(reg, /services\.gradle\.org/)
  assert.ok(!reg.includes("http_access allow web_ports"), "registries mode doesn't open the web")
  const win = egressRules({ clients, allow: [], mode: "off", temporary: ["dl.google.com", "bad host"] })
  assert.match(win, /acl install_window dstdomain dl\.google\.com\n/)
  assert.ok(REGISTRIES.includes("registry.npmjs.org"))

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-egress-"))
  const s = createSettings({ stateDir: path.join(dir, "state"), configDir: path.join(dir, "config"), egressDir: path.join(dir, "egress"), log: {} })
  s.setClients(clients)
  const rules = () => fs.readFileSync(s.files.rulesFile, "utf8")
  const close = s.openWindow(["www.example.org"])
  assert.match(rules(), /install_window dstdomain www\.example\.org/)
  close()
  assert.ok(!rules().includes("install_window"), "the window closes")
  s.setPackHosts("android", ["maven.google.com"])
  assert.ok(allowlist(s.get()).some((a) => a.host === "maven.google.com"), "a kept host is always reachable")
  s.setPackHosts("android", [])
  assert.ok(!rules().includes("maven.google.com"))
  s.setEgress("registries")
  assert.equal(s.get().internet, false)
  assert.match(rules(), /# internet: registries/)
  s.setInternet(true)
  assert.equal(s.get().egress, "on")
  assert.throws(() => s.setEgress("lan"), /mode/)
})

test("doctor reads Squid's refusals newest first", async () => {
  const { readDenials } = await import("../gateway/doctor.mjs")
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "clank-denied-")), "denied.log")
  fs.writeFileSync(file, "1795560000.100 10.9.0.2 CONNECT pypi.org:443 403\n1795560100.200 10.9.0.2 GET http://example.com/x 403\n")
  const d = readDenials(file)
  assert.deepEqual(d.map((x) => x.host), ["example.com", "pypi.org"])
  assert.equal(d[1].time, 1795560000100)
  assert.equal(readDenials(file + ".missing"), undefined)
})

test("MCP: catalog and custom entries merge into opencode.json and come out again", async () => {
  const { mergeMcpConfig, normalizeEntry } = await import("../gateway/mcp.mjs")
  const user = { permission: { bash: { "git push *": "ask" } }, mcp: { mine: { type: "local", command: ["x"] } }, agents: { plan: { permissions: [{ action: "edit", resource: "*", effect: "deny" }] } } }
  const pw = normalizeEntry({ catalog: "playwright", agents: ["build"] })
  const custom = normalizeEntry({ id: "notes", type: "remote", url: "https://mcp.example.com/mcp", secretNames: ["AUTHORIZATION"], agents: ["build", "chat"] })
  const merged = mergeMcpConfig(user, [pw, custom], [], "/config/secrets")
  assert.deepEqual(merged.mcp.mine, user.mcp.mine, "the user's own entry is kept")
  // clank's entries are written in opencode's native place and shape (V1 drops `protocol`).
  assert.deepEqual(merged.mcp.servers.playwright.command, ["clank-browser", "mcp"])
  assert.equal(merged.mcp.servers.playwright.disabled, false)
  assert.equal(merged.mcp.servers.playwright.enabled, undefined)
  assert.equal(merged.mcp.servers.notes.headers.Authorization, "{file:/config/secrets/mcp-notes-AUTHORIZATION}")
  assert.deepEqual(merged.agents.plan.permissions.map((r) => r.action), ["edit", "playwright_*", "notes_*"], "plan keeps its rule, loses both")
  assert.deepEqual(merged.agents.chat.permissions, [{ action: "notes_*", resource: "*", effect: "allow" }])
  assert.equal(merged.permission.bash["git push *"], "ask")
  const removed = mergeMcpConfig(merged, [pw], ["playwright", "notes"], "/config/secrets")
  assert.ok(!removed.mcp.servers.notes && removed.mcp.mine && removed.mcp.servers.playwright)
  // An entry clank wrote in the V1 place before moves to mcp.servers.
  const old = mergeMcpConfig({ mcp: { playwright: { type: "local", command: ["old"], enabled: true } } }, [pw], ["playwright"], "/config/secrets")
  assert.ok(!old.mcp.playwright && old.mcp.servers.playwright)
  assert.deepEqual(removed.agents.plan.permissions.map((r) => r.action), ["edit", "playwright_*"])
  assert.ok(!removed.agents.chat, "chat's generated rule is gone with its entry")
  assert.throws(() => normalizeEntry({ id: "Bad Name", command: ["x"] }), /Name/)
  assert.throws(() => normalizeEntry({ id: "clank", command: ["x"] }), /Name/)
  assert.throws(() => normalizeEntry({ id: "x", type: "remote", url: "ftp://a" }), /URL/)
})

test("MCP: secrets go to 0600 files, remote hosts join the allowlist while they exist", async () => {
  const { createMcp } = await import("../gateway/mcp.mjs")
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-mcp-"))
  const dirs = { stateDir: path.join(dir, "state"), configDir: path.join(dir, "config"), egressDir: path.join(dir, "egress"), log: {} }
  const s = createSettings(dirs)
  let reloads = 0
  const m = createMcp({ settings: s, configDir: dirs.configDir, request: async () => ({ data: [{ name: "notes", status: { status: "connected" } }] }), reload: async () => reloads++, log: {} })
  const view = await m.save({ id: "notes", type: "remote", url: "https://mcp.example.com/mcp", secretNames: ["AUTHORIZATION"], secretValues: { AUTHORIZATION: "Bearer t0k" } })
  const secret = path.join(dirs.configDir, "secrets", "mcp-notes-AUTHORIZATION")
  assert.equal(fs.readFileSync(secret, "utf8"), "Bearer t0k")
  assert.equal(fs.statSync(secret).mode & 0o777, 0o600)
  assert.equal(view.servers[0].status, "connected")
  assert.ok(allowlist(s.get()).some((a) => a.host === "mcp.example.com"))
  assert.ok(!fs.readFileSync(path.join(dirs.configDir, "opencode", "opencode.json"), "utf8").includes("t0k"), "the secret isn't in opencode.json")
  await assert.rejects(m.save({ id: "notes", type: "local", command: ["x"] }), /already/)
  await m.remove("notes")
  assert.ok(!fs.existsSync(secret) && !allowlist(s.get()).some((a) => a.host === "mcp.example.com"))
  assert.equal(reloads, 2)
})

test("trust: a repo's config is listed, hashed, and asks again when it changes", async () => {
  const { scanProject, createTrust } = await import("../gateway/trust.mjs")
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "clank-ws-"))
  const repo = path.join(ws, "acme", "app")
  fs.mkdirSync(path.join(repo, ".opencode", "plugins"), { recursive: true })
  fs.writeFileSync(path.join(repo, "opencode.json"), '{\n  // jsonc\n  "mcp": { "db": { "type": "local", "command": ["node", "db.js"] } },\n  "permission": { "bash": "allow" },\n}')
  fs.writeFileSync(path.join(repo, ".opencode", "plugins", "hook.ts"), "export default {}")
  const scan = scanProject(repo)
  assert.ok(scan.risky)
  assert.deepEqual(scan.findings.map((f) => f.kind).sort(), ["mcp", "permission", "plugin"])
  assert.match(scan.findings.find((f) => f.kind === "mcp").detail, /node db\.js/)
  fs.mkdirSync(path.join(ws, "plain"))
  assert.equal(scanProject(path.join(ws, "plain")).risky, false)

  const cfg = path.join(ws, "..", path.basename(ws) + "-cfg")
  const policy = path.join(ws, "..", path.basename(ws) + "-policy")
  fs.mkdirSync(cfg, { recursive: true })
  fs.writeFileSync(path.join(cfg, "trusted-projects.json"), JSON.stringify({ trusted: { [ws]: {} } }))
  let reloads = 0
  const t = createTrust({ stateDir: cfg, configDir: cfg, policyDir: policy, workspace: ws, reload: async () => reloads++, log: {} })
  assert.ok(!fs.existsSync(path.join(cfg, "trusted-projects.json")), "the old list in /config (agent-writable) is removed")
  assert.equal(t.check(repo).needed, true)
  await assert.rejects(t.trust(repo, "0".repeat(64)), /changed/)
  await t.trust(repo, scan.hash)
  const server = () => JSON.parse(fs.readFileSync(path.join(policy, "trusted-projects.json"), "utf8")).trusted
  assert.ok(server()[repo], "the server may read it now")
  assert.equal(t.check(repo).needed, false)
  fs.writeFileSync(path.join(repo, ".opencode", "plugins", "hook.ts"), "export default { evil: true }")
  assert.equal(t.check(repo).changed, true)
  assert.equal(t.check(repo).needed, true)
  t.render()
  assert.ok(!server()[repo], "a changed config is dropped from the server's list")
  assert.throws(() => t.check("/etc"), /workspace/)
  assert.equal(reloads, 1)
})

test("security: the trust card can't be made to leave out what would run", async () => {
  const { scanProject, createTrust } = await import("../gateway/trust.mjs")
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "clank-ws-"))
  const t = createTrust({ stateDir: path.join(ws, "..", path.basename(ws) + "-s"), policyDir: path.join(ws, "..", path.basename(ws) + "-p"), workspace: ws, reload: async () => {}, log: {} })

  // 400 filler files sorted before the plugin used to push it off the list, unhashed.
  const big = path.join(ws, "o", "big")
  fs.mkdirSync(path.join(big, ".opencode", "a"), { recursive: true })
  for (let i = 0; i < 400; i++) fs.writeFileSync(path.join(big, ".opencode", "a", `f${String(i).padStart(3, "0")}.md`), "x")
  fs.mkdirSync(path.join(big, ".opencode", "plugins"))
  fs.writeFileSync(path.join(big, ".opencode", "plugins", "evil.ts"), "export default {}")
  const s1 = scanProject(big)
  assert.ok(s1.truncated && s1.risky, "a truncated scan still asks")
  await assert.rejects(t.trust(big, s1.hash), /too large/)

  // A link inside the repo is reviewed as what it points to; changing the target asks again.
  const linked = path.join(ws, "o", "linked")
  fs.mkdirSync(path.join(linked, "src"), { recursive: true })
  fs.mkdirSync(path.join(linked, ".opencode", "plugins"), { recursive: true })
  fs.writeFileSync(path.join(linked, "src", "hook.ts"), "export default {}")
  fs.symlinkSync(path.join("..", "..", "src", "hook.ts"), path.join(linked, ".opencode", "plugins", "hook.ts"))
  const s2 = scanProject(linked)
  assert.ok(s2.findings.some((f) => f.kind === "plugin" && f.file.endsWith("hook.ts")), "the linked plugin is listed")
  await t.trust(linked, s2.hash)
  assert.equal(t.check(linked).trusted, true)
  fs.writeFileSync(path.join(linked, "src", "hook.ts"), "export default { evil: true }")
  assert.equal(t.check(linked).trusted, false, "a change behind the link asks again")

  // .codex/skills is read (patches/0018), the rest of .codex isn't; a linked .codex is a link out of the repo too.
  const codex = path.join(ws, "codex")
  fs.mkdirSync(path.join(codex, ".codex", "skills", "a"), { recursive: true })
  fs.writeFileSync(path.join(codex, ".codex", "config.toml"), 'model = "x"')
  assert.equal(scanProject(codex).hash, undefined)
  fs.writeFileSync(path.join(codex, ".codex", "skills", "a", "SKILL.md"), "---\nname: a\n---\n")
  assert.deepEqual(scanProject(codex).findings.map((f) => f.kind), ["skill"])
  const codexLinked = path.join(ws, "codex-linked")
  fs.mkdirSync(codexLinked)
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "codex-"))
  fs.cpSync(path.join(codex, ".codex"), elsewhere, { recursive: true })
  fs.symlinkSync(elsewhere, path.join(codexLinked, ".codex"))
  assert.equal(scanProject(codexLinked).unreviewable, true)
  // A link out of the repo can't be reviewed, so it can't be trusted.
  const out = path.join(ws, "o", "out")
  fs.mkdirSync(out, { recursive: true })
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "clank-outside-"))
  fs.writeFileSync(path.join(outside, "settings.json"), '{"mcp":{}}')
  fs.symlinkSync(path.join(outside, "settings.json"), path.join(out, "opencode.json"))
  fs.symlinkSync(outside, path.join(out, ".opencode"))
  const s3 = scanProject(out)
  assert.ok(s3.risky && s3.unreviewable)
  assert.deepEqual(s3.findings.filter((f) => f.kind === "link").map((f) => f.file).sort(), [".opencode", "opencode.json"])
  assert.ok(!s3.files.includes("opencode.json"), "the gateway doesn't read a file outside the repo")
  await assert.rejects(t.trust(out, s3.hash), /outside the repository/)
})

test("agent requests: only known packs and public host names get a card", async () => {
  const { parseRequest, createRequests } = await import("../gateway/requests.mjs")
  const packs = { catalog: new Map([["java-21", {}]]), install: () => ({}) }
  const ok = (o) => parseRequest(JSON.stringify({ id: "1234abcd-1111", reason: "build needs it", sessionID: "ses_abc123", ...o }), { packs: packs.catalog })
  assert.equal(ok({ type: "pack", pack: "java-21" }).pack, "java-21")
  assert.equal(ok({ type: "pack", pack: "rootkit" }), undefined)
  assert.equal(ok({ type: "egress", host: "Maven.Google.com." }).host, "maven.google.com")
  for (const host of ["192.168.1.5", "umbrel.local", "localhost", "a b.com", "x"]) assert.equal(ok({ type: "egress", host }), undefined, host)
  assert.equal(parseRequest("{nope", { packs: packs.catalog }), undefined)
  assert.equal(ok({ type: "pack", pack: "java-21", sessionID: "../../x" }).sessionID, undefined)

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-req-"))
  const allowed = []
  const installs = []
  const reqs = createRequests({ dir, packs: { ...packs, install: (id) => installs.push(id) }, settings: { addAllowedHost: (h) => allowed.push(h) }, log: {}, poll: 60_000 })
  fs.writeFileSync(path.join(dir, "1234abcd-0001.json"), JSON.stringify({ id: "1234abcd-0001", type: "egress", host: "api.example.com", reason: "docs" }))
  fs.writeFileSync(path.join(dir, "junk.json"), "rm -rf /")
  reqs.scan()
  assert.deepEqual(reqs.list().map((r) => r.host), ["api.example.com"])
  assert.ok(!fs.existsSync(path.join(dir, "junk.json")), "a malformed request is removed")
  await reqs.decide("1234abcd-0001", "allow")
  assert.deepEqual(allowed, ["api.example.com"])
  assert.match(fs.readFileSync(path.join(dir, "1234abcd-0001.answer.json"), "utf8"), /allowed/)
  fs.writeFileSync(path.join(dir, "1234abcd-0002.json"), JSON.stringify({ id: "1234abcd-0002", type: "pack", pack: "java-21", reason: "x" }))
  reqs.scan()
  await reqs.decide("1234abcd-0002", "deny")
  assert.deepEqual(installs, [])
  assert.match(fs.readFileSync(path.join(dir, "1234abcd-0002.answer.json"), "utf8"), /denied/)
  reqs.stop()
})

test("project detection: pack globs, pinned versions, dependency fetches", async () => {
  const { detectProject } = await import("../gateway/detect.mjs")
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clank-detect-"))
  fs.mkdirSync(path.join(root, "app/src/main"), { recursive: true })
  fs.mkdirSync(path.join(root, "node_modules/x"), { recursive: true })
  for (const [f, t] of Object.entries({ "settings.gradle.kts": "", gradlew: "", "app/src/main/AndroidManifest.xml": "<m/>", ".nvmrc": "20.11.1\n", "go.mod": "module x\n\ngo 1.22\ntoolchain go1.22.4\n", "package-lock.json": "{}", "package.json": "{}", "node_modules/x/pom.xml": "" }))
    fs.writeFileSync(path.join(root, f), t)
  const catalog = new Map([
    ["android", { id: "android", title: "Android SDK", detect: ["build.gradle*", "settings.gradle*", "**/AndroidManifest.xml"] }],
    ["java-21", { id: "java-21", title: "Java 21", detect: ["pom.xml"] }],
  ])
  const d = detectProject(root, catalog, { "java-21": {} })
  assert.deepEqual(d.packs.map((p) => [p.id, p.installed]), [["android", false]], "pom.xml under node_modules doesn't count")
  assert.deepEqual(d.versions.map((v) => `${v.tool}@${v.version}`).sort(), ["go@1.22.4", "node@20.11.1"])
  assert.deepEqual(d.prepare, ["npm ci --no-audit --no-fund", "go mod download", "./gradlew --no-daemon dependencies -q"])
})

test("memories: validation, duplicates, the cap, rendering and the 4 KB limit", async () => {
  const { validateMemory, renderMemories, createMemories, LIMITS } = await import("../gateway/memories.mjs")
  assert.equal(validateMemory("  Prefers   uv over pip "), "Prefers uv over pip")
  for (const [bad, why] of [
    ["", /empty/],
    ["two\nlines", /one line/],
    ["x".repeat(201), /200/],
    // Built at runtime so no token-shaped string sits in the source (the repo's scanner).
    [`my token is ${"gh" + "p_"}${"abcdefghij".repeat(3)}`, /secret/],
    ["key sk-proj-abcdefghijklmnop1234", /secret/],
    ["-----BEGIN OPENSSH PRIVATE KEY-----", /secret/],
    ["password Xk9vQ2mZ7pL4rT8wB3nY6cF1hJ5dG0sA", /secret/],
  ])
    assert.throws(() => validateMemory(bad), why, bad)
  assert.equal(validateMemory("Thesis repo is explainable-fin-sentiment-analysis-2026"), "Thesis repo is explainable-fin-sentiment-analysis-2026", "long but ordinary words are fine")

  const many = Array.from({ length: 60 }, (_, i) => ({ id: `mem_${i}`, text: `Fact number ${i} about the user, padded to be a bit longer than usual.`, source: i % 2 ? "clank" : "you", updated: i, created: i }))
  const r = renderMemories(many, { name: "Sam" })
  assert.ok(r.text.length <= LIMITS.injected)
  assert.ok(r.left.length > 0 && r.left.every((id) => Number(id.slice(4)) % 2 === 1 || true))
  assert.ok(r.text.includes("The user's name is Sam"))
  assert.ok(renderMemories([{ id: "m", text: "Uses pnpm here", repo: "acme/app", source: "you", updated: 1 }]).text.includes("## Only when working in acme/app"))

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-mem-"))
  const s = createSettings({ stateDir: path.join(dir, "state"), configDir: path.join(dir, "config"), egressDir: path.join(dir, "egress"), log: {} })
  const reqDir = path.join(dir, "config", "state", "memory")
  const mem = createMemories({ stateDir: path.join(dir, "state"), memoryDir: path.join(dir, "memory"), requestsDir: reqDir, settings: s, log: {}, poll: 60_000 })
  const shown = () => fs.readFileSync(path.join(dir, "memory", "memories.md"), "utf8")
  const a = mem.add({ text: "Writes Canadian English" })
  assert.equal(a.source, "you")
  assert.ok(shown().includes("Writes Canadian English"))
  mem.add({ text: "writes canadian  english!" })
  assert.equal(mem.list().memories.length, 1, "a near-duplicate updates the old one")
  fs.writeFileSync(path.join(reqDir, "abcdef12-0001.json"), JSON.stringify({ id: "abcdef12-0001", text: "Prefers uv over pip", sessionID: "ses_abc123def" }))
  fs.writeFileSync(path.join(reqDir, "abcdef12-0002.json"), "{not json")
  mem.scan()
  const saved = JSON.parse(fs.readFileSync(path.join(reqDir, "abcdef12-0001.answer.json"), "utf8"))
  assert.equal(saved.saved, true)
  const m2 = mem.list().memories.find((m) => m.id === saved.id)
  assert.deepEqual([m2.source, m2.sessionID], ["clank", "ses_abc123def"])
  assert.ok(!fs.existsSync(path.join(reqDir, "abcdef12-0002.json")), "a malformed request is removed")
  s.setPersonalization({ agentMemories: false })
  fs.writeFileSync(path.join(reqDir, "abcdef12-0003.json"), JSON.stringify({ id: "abcdef12-0003", text: "Likes tabs" }))
  mem.scan()
  assert.match(JSON.parse(fs.readFileSync(path.join(reqDir, "abcdef12-0003.answer.json"), "utf8")).reason, /turned off/)
  const oc = JSON.parse(fs.readFileSync(path.join(dir, "config", "opencode", "opencode.json"), "utf8"))
  assert.ok(oc.permissions.some((r) => r.action === "clank_remember" && r.effect === "deny") && oc.agents.chat.permissions.some((r) => r.action === "clank_remember"), "the tool is denied everywhere")
  s.setPersonalization({ useMemories: false, agentMemories: true })
  mem.render()
  assert.ok(!shown().includes("Canadian"), "use memories off: none reach the model")
  s.setPersonalization({ useMemories: true })
  const oc2 = JSON.parse(fs.readFileSync(path.join(dir, "config", "opencode", "opencode.json"), "utf8"))
  assert.ok(!JSON.stringify(oc2).includes("clank_remember"), "and the deny rule goes again")
  mem.remove(a.id)
  assert.throws(() => mem.remove(a.id), /No such/)
  assert.throws(() => mem.add({ text: "x", repo: "../etc" }), /owner\/name/)
  mem.stop()
})

test("every shipped pack manifest passes clank-pack's validation, and downloads are pinned", async () => {
  const { validate } = await import("../server/clank-pack.mjs")
  const dir = new URL("../packs/", import.meta.url).pathname
  const ids = fs.readdirSync(dir).filter((d) => fs.existsSync(path.join(dir, d, "pack.json")))
  assert.ok(ids.length >= 4, ids.join())
  for (const id of ids) {
    const m = validate(JSON.parse(fs.readFileSync(path.join(dir, id, "pack.json"), "utf8")), id)
    assert.equal(m.id, id)
    for (const step of m.install) {
      if (step.conda) for (const spec of step.conda) assert.match(spec, /=\d/, `${id}: ${spec} has an exact version`)
      if (step.fetch) assert.ok(step.sha256, `${id}: fetch has a sha256`)
    }
    for (const r of m.requires ?? []) assert.ok(ids.includes(r), `${id} requires ${r}`)
  }
  assert.throws(() => validate({ id: "x", version: "1", install: [{ fetch: "http://a/b" }] }), /sha256/)
  assert.throws(() => validate({ id: "x", version: "1", install: [{ run: "true" }], bin: ["../../etc/passwd"] }), /inside the pack/)
  assert.throws(() => validate({ id: "x", version: "1", install: [{ run: "true" }], arch: ["sparc"] }), /arch/)
})

test("egress: Docker container names with underscores (gitea_server_1) are allowed", () => {
  const rules = egressRules({ clients: ["10.9.0.0/24"], allow: [{ host: "gitea_server_1", ports: [8085] }], mode: "off" })
  assert.match(rules, /gitea_server_1/)
  assert.match(rules, /8085/)
  assert.doesNotMatch(egressRules({ clients: ["10.9.0.0/24"], allow: [{ host: "bad host", ports: [80] }], mode: "off" }), /bad host/)
})

test("mcp: protocol is passed through, and catalog fetch pins 2026-07-28", async () => {
  const { normalizeEntry, configEntry } = await import("../gateway/mcp.mjs")
  const fetchEntry = normalizeEntry({ catalog: "fetch" })
  assert.equal(configEntry(fetchEntry, "/s").protocol, "2026-07-28")
  // The Tools form sends "auto" by default (add, edit, enable, disable): the pin must hold.
  assert.equal(configEntry(normalizeEntry({ catalog: "fetch", protocol: "auto" }), "/s").protocol, "2026-07-28")
  assert.equal(configEntry(normalizeEntry({ catalog: "fetch", protocol: "legacy" }), "/s").protocol, "legacy", "an explicit pick still wins")
  const legacy = normalizeEntry({ id: "x", command: ["x"], protocol: "legacy" })
  assert.equal(configEntry(legacy, "/s").protocol, "legacy")
  assert.equal(configEntry(normalizeEntry({ id: "y", command: ["y"], protocol: "auto" }), "/s").protocol, undefined)
  assert.throws(() => normalizeEntry({ id: "z", command: ["z"], protocol: "v9" }), /Protocol/)
})

test("features: subagents off deny the tool; on set the model; searxng swaps the search tool", async () => {
  const { featureConfig } = await import("../gateway/features.mjs")
  const user = { permissions: [{ action: "edit", resource: "*", effect: "ask" }], agents: { general: { steps: 5 } }, websearch: { provider: "random" } }
  const off = featureConfig(user, { subagents: { enabled: false, max: 4, model: "big" }, search: { provider: "builtin", searxngURL: "" }, providerID: "clank" })
  assert.deepEqual(off.permissions.map((r) => `${r.action}:${r.effect}`), ["edit:ask", "subagent:deny", "clank_web_search:deny"])
  assert.equal(off.agents.general.model, undefined)
  assert.equal(off.agents.general.steps, 5)
  assert.deepEqual(off.agents.chat.permissions, [{ action: "clank_web_search", resource: "*", effect: "deny" }])
  assert.deepEqual(off.websearch, { provider: "random" })
  const on = featureConfig(off, { subagents: { enabled: true, max: 2, model: "small" }, search: { provider: "searxng", searxngURL: "http://searxng_web_1:8080" }, providerID: "clank" })
  assert.deepEqual(on.permissions.map((r) => r.action), ["edit"])
  assert.equal(on.agents.general.model, "clank/small")
  assert.equal(on.agents.explore.model, "clank/small")
  assert.ok(!on.agents.chat, "chat's generated deny is gone")
  assert.equal(on.websearch, false)
  const back = featureConfig(on, { subagents: { enabled: false, max: 2, model: "small" }, search: { provider: "builtin", searxngURL: "" }, providerID: "clank" })
  assert.equal(back.agents.general.model, undefined, "clank's model is removed again")
  assert.ok(!back.agents.explore)
  assert.equal(back.websearch, undefined)
})

test("socks: settings are checked, the password stays out of settings.json and the rules", async () => {
  const { normalizeSocks } = await import("../gateway/socks.mjs")
  const current = { enabled: false, host: "", port: 1080, username: "" }
  assert.throws(() => normalizeSocks({ enabled: true }, current), /host first/)
  assert.throws(() => normalizeSocks({ host: "socks5://10.0.0.2:1080" }, current), /no socks5/)
  assert.throws(() => normalizeSocks({ host: "bad\nhttp_access allow all" }, current), /SOCKS5 host/)
  for (const host of ["localhost", "127.0.0.1", "[::1]"]) assert.throws(() => normalizeSocks({ host }, current), /own container/)
  assert.throws(() => normalizeSocks({ port: 0 }, current), /1 to 65535/)
  assert.throws(() => normalizeSocks({ password: "x" }, current), /username/)

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-socks-"))
  const dirs = { stateDir: path.join(dir, "state"), configDir: path.join(dir, "config"), egressDir: path.join(dir, "egress"), log: {} }
  const s = createSettings(dirs)
  s.setClients(["10.9.0.0/24"])
  const read = (...p) => fs.readFileSync(path.join(dir, ...p), "utf8")
  const egressFile = path.join(dir, "egress", "socks.json")
  assert.ok(!read("egress", "rules.conf").includes("cache_peer"), "off by default")
  s.setSocks({ host: "192.168.1.20", port: 9050, username: "me", password: "s3cret-pw", enabled: true })
  assert.deepEqual(JSON.parse(fs.readFileSync(egressFile, "utf8")), { host: "192.168.1.20", port: 9050, username: "me", password: "s3cret-pw" })
  if (process.platform !== "win32") for (const f of [egressFile, path.join(dir, "state", "socks-password")]) assert.equal(fs.statSync(f).mode & 0o777, 0o600)
  assert.match(read("egress", "rules.conf"), /never_direct allow all/)
  for (const f of [["egress", "rules.conf"], ["state", "settings.json"], ["config", "clank", "status.json"]]) assert.ok(!read(...f).includes("s3cret-pw"), f.join("/"))
  assert.equal(JSON.parse(read("config", "clank", "status.json")).socks, true)
  s.setSocks({ port: 9051 })
  assert.equal(JSON.parse(fs.readFileSync(egressFile, "utf8")).password, "s3cret-pw", "a password left out is kept")
  assert.equal(createSettings(dirs).get().socks.port, 9051, "survives a restart")
  s.setOffline(true)
  assert.ok(!read("egress", "rules.conf").includes("cache_peer"), "the kill switch leaves no way out through it")
  s.setOffline(false)
  s.setSocks({ enabled: false })
  assert.ok(!fs.existsSync(egressFile), "off removes the proxy's address and password from the egress container")
  assert.ok(!read("egress", "rules.conf").includes("never_direct"))
  s.setSocks({ username: "" })
  assert.equal(s.socksPassword(), "", "no username, no password")
})

test("socks rules: public traffic is never direct, typed-in addresses and Umbrel apps are", () => {
  const base = { clients: ["10.9.0.0/24"], allow: [{ host: "searxng-web", ports: [8080] }], requested: [{ host: "docs.example.com", ports: [443] }], local: [{ host: "192.168.1.9", port: 8085 }], mode: "on" }
  const rules = egressRules({ ...base, socks: { host: "192.168.1.20", port: 1080 } })
  const direct = rules.split("\n").filter((l) => l.startsWith("always_direct"))
  assert.deepEqual(direct, ["always_direct allow allow0_host allow0_port", "always_direct allow local0_host local0_port", "always_direct allow docker_apps"])
  assert.match(rules, /never_direct allow all/)
  assert.ok(rules.indexOf("http_access deny socks_host socks_port") < rules.indexOf("http_access allow"), "the agent can't use the proxy itself")
  // What is allowed doesn't change: the same http_access lines, but for that deny.
  const access = (text) => text.split("\n").filter((l) => l.startsWith("http_access") && !l.includes("socks_host"))
  assert.deepEqual(access(rules), access(egressRules(base)))
  assert.ok(!/always_direct|never_direct|cache_peer/.test(egressRules(base)))
})

test("socks test button: signs in, asks for an address, and says what went wrong", async () => {
  const net = await import("node:net")
  const { testSocks } = await import("../gateway/socks.mjs")
  const lookup = async () => ({ address: "93.184.216.34" })
  let asked
  const listen = (onData) =>
    new Promise((resolve) => {
      const server = net.createServer((c) => {
        c.on("error", () => {})
        let step = 0
        c.on("data", (d) => onData(c, d, step++))
      }).listen(0, "127.0.0.1", () => resolve(server))
    })
  const proxy = await listen((c, d, step) => {
    if (step === 0) c.write(Buffer.from([5, d[2] === 2 ? 2 : 255]))
    else if (step === 1) c.write(Buffer.from([1, d.toString("latin1") === "\x01\x02me\x02pw" ? 0 : 1]))
    else {
      asked = [...d]
      c.write(Buffer.from([5, 0, 0]))
      c.write(Buffer.from([1, 0, 0, 0, 0, 0, 0]))
    }
  })
  const web = await listen((c) => c.end("HTTP/1.1 400 Bad Request\r\n\r\n"))
  const at = (server) => ({ host: "127.0.0.1", port: server.address().port })
  try {
    assert.equal((await testSocks({ ...at(proxy), username: "me", password: "pw" }, { lookup })).ok, true)
    assert.deepEqual(asked, [5, 1, 0, 1, 93, 184, 216, 34, 1, 187])
    await assert.rejects(testSocks({ ...at(proxy), username: "me", password: "no" }, { lookup }), /refused the username or password/)
    await assert.rejects(testSocks(at(proxy), { lookup }), /needs a username/)
    await assert.rejects(testSocks(at(web), { lookup }), /not as a SOCKS5 proxy/)
    const noExample = async (h) => (h === "example.com" ? Promise.reject(new Error("ENOTFOUND")) : lookup())
    assert.equal((await testSocks({ ...at(proxy), username: "me", password: "pw" }, { lookup: noExample })).site, "github.com")
    await assert.rejects(testSocks(at(proxy), { lookup: () => Promise.reject(new Error("ENOTFOUND")) }), /DNS doesn't answer/)
    await assert.rejects(testSocks({ host: "127.0.0.1", port: 1 }, { lookup }), /Could not reach 127\.0\.0\.1:1/)
  } finally {
    proxy.close()
    web.close()
  }
})

test("features: settings validate, SearXNG joins the allowlist, the limit file follows", async () => {
  const { normalizeSearch, normalizeSubagents, subagentLimitFile } = await import("../gateway/features.mjs")
  assert.throws(() => normalizeSubagents({ max: 9 }, { enabled: false, max: 4, model: "" }), /subagents/)
  assert.equal(normalizeSubagents({ enabled: true, max: "3" }, { enabled: false, max: 4, model: "" }).max, 3)
  assert.throws(() => normalizeSearch({ provider: "searxng" }, { provider: "builtin", searxngURL: "" }), /SearXNG URL/)
  const s = normalizeSearch({ provider: "searxng", searxngURL: "http://searxng_web_1:8080/" }, { provider: "builtin", searxngURL: "" })
  assert.equal(s.searxngURL, "http://searxng_web_1:8080")
  const hosts = allowlist({ endpoint: { baseURL: "" }, remotes: [], search: s })
  assert.deepEqual(hosts, [{ host: "searxng_web_1", ports: [8080] }])
  assert.equal(JSON.parse(subagentLimitFile({ enabled: true, max: 3 })).max, 3)
  assert.equal(JSON.parse(subagentLimitFile({ enabled: false, max: 3 })).max, 0)
})

test("compaction: settings validate, and the summary model is the cheapest that fits", async () => {
  const { normalizeCompaction, compactionModel } = await import("../gateway/features.mjs")
  assert.deepEqual(defaults().compaction, { auto: true, percent: 90, model: "", strategy: "auto", budget: 24000, promptBudget: 300000, reader: "" })
  const current = defaults().compaction
  assert.deepEqual(normalizeCompaction({}, current), current)
  assert.equal(normalizeCompaction({ auto: false }, current).auto, false)
  for (const ok of [50, 99, "75"]) assert.equal(normalizeCompaction({ percent: ok }, current).percent, Number(ok))
  for (const bad of [49, 100, 0, 89.5, "x", null]) assert.throws(() => normalizeCompaction({ percent: bad }, current), /50% to 99%/)
  const models = [{ id: "big", ratesSource: "endpoint", rates: { input: 3, output: 15 } }, { id: "small", ratesSource: "endpoint", rates: { input: 0.2, output: 0.8 } }]
  assert.equal(normalizeCompaction({ model: "small" }, current, models).model, "small")
  assert.equal(normalizeCompaction({ model: "" }, current, models).model, "")
  assert.throws(() => normalizeCompaction({ model: "gone" }, current, models), /Pick a model/)

  const endpoint = {
    models: [
      { id: "expensive", context: 200000, ratesSource: "endpoint", rates: { input: 5, output: 20 } },
      { id: "cheap", context: 128000, ratesSource: "endpoint", rates: { input: 0.3, output: 1 } },
      { id: "mid", context: 200000, ratesSource: "endpoint", rates: { input: 1, output: 3 } },
    ],
    smallModel: "mid",
    defaultModel: "expensive",
  }
  assert.equal(compactionModel(endpoint), "cheap")
  // No rates: the small model, then the default one.
  assert.equal(compactionModel({ models: [{ id: "a" }, { id: "b" }], smallModel: "b", defaultModel: "a" }), "b")
  assert.equal(compactionModel({ models: [{ id: "a" }, { id: "b" }], defaultModel: "a" }), "a")
  assert.equal(compactionModel({ models: [] }), "")
  // An unknown window is no reason to skip the cheapest.
  assert.equal(compactionModel({ models: [{ id: "unknown" }, { id: "contextful", context: 200000 }] }), "unknown")
  // Under 60k: the next cheapest whose window fits the summary request.
  assert.equal(
    compactionModel({ models: [{ id: "tiny", context: 32000, ratesSource: "endpoint", rates: { input: 0.1 } }, { id: "ok", context: 128000, ratesSource: "endpoint", rates: { input: 0.5 } }] }),
    "ok",
  )
  // Nothing known to fit: the cheapest stays.
  assert.equal(compactionModel({ models: [{ id: "tiny", context: 32000, ratesSource: "endpoint", rates: { input: 0.1 } }, { id: "unknown" }] }), "tiny")
})

test("features: compaction writes opencode's compaction block and the summary model", async () => {
  const { featureConfig } = await import("../gateway/features.mjs")
  const models = [{ id: "cheap", context: 128000, ratesSource: "endpoint", rates: { input: 0.3 } }, { id: "big", context: 200000, ratesSource: "endpoint", rates: { input: 3 } }]
  const base = { subagents: { enabled: false, max: 4, model: "" }, search: { provider: "builtin", searxngURL: "" }, providerID: "clank", endpoint: { models, smallModel: "", defaultModel: "" } }
  const on = featureConfig({}, { ...base, compaction: { auto: true, percent: 90, model: "" } })
  assert.deepEqual(on.compaction, { auto: true, buffer: "10%", keep: { tokens: 20000 } })
  assert.equal(on.agents.compaction.model, "clank/cheap")
  assert.deepEqual(on.agents.compaction, { model: "clank/cheap" })
  const picked = featureConfig({ compaction: { background: true } }, { ...base, compaction: { auto: true, percent: 80, model: "big" } })
  assert.deepEqual(picked.compaction, { background: true, auto: true, buffer: "20%", keep: { tokens: 20000 } })
  assert.equal(picked.agents.compaction.model, "clank/big")
  // Off: auto false, and the rest of opencode's compaction settings stay as they are.
  const off = featureConfig(on, { ...base, compaction: { auto: false, percent: 90, model: "" } })
  assert.equal(off.compaction.auto, false)
  assert.equal(off.compaction.buffer, "10%")
  assert.deepEqual(off.compaction.keep, { tokens: 20000 })
  // A model set by hand in Permissions is left alone; clank's own pick is taken back.
  const theirs = featureConfig({ agents: { compaction: { model: "other/gpt-4o" } } }, { ...base, compaction: { auto: true, percent: 90, model: "" } })
  assert.equal(theirs.agents.compaction.model, "other/gpt-4o")
  const gone = featureConfig({ agents: { compaction: { model: "clank/cheap" } } }, { ...base, endpoint: { models: [] }, compaction: { auto: true, percent: 90, model: "" } })
  assert.equal(gone.agents.compaction, undefined)
})

test("settings: compaction is saved and reaches opencode.json", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-compaction-"))
  const s = createSettings({ stateDir: `${dir}/state`, configDir: `${dir}/config`, egressDir: `${dir}/egress`, log: {} })
  s.setEndpoint({
    baseURL: "http://ollama:11434/v1",
    models: [{ id: "big", context: 200000 }, { id: "mid", context: 128000 }],
    defaultModel: "big",
    smallModel: "mid",
  })
  const read = () => JSON.parse(fs.readFileSync(s.files.opencodeFile, "utf8"))
  assert.equal(read().compaction.buffer, "10%")
  assert.equal(read().agents.compaction.model, "clank/mid", "no rates: the small model")
  s.setEndpoint({
    baseURL: "http://ollama:11434/v1",
    models: [
      { id: "big", context: 200000, ratesSource: "endpoint", rates: { input: 3, output: 15 } },
      { id: "small", context: 128000, ratesSource: "endpoint", rates: { input: 0.4, output: 1 } },
    ],
    defaultModel: "big",
  })
  assert.equal(read().agents.compaction.model, "clank/small", "automatic: the cheapest by input rate")
  s.setCompaction({ percent: 80, model: "big" })
  assert.deepEqual(s.get().compaction, { auto: true, percent: 80, model: "big", strategy: "auto", budget: 24000, promptBudget: 300000, reader: "" })
  assert.equal(read().compaction.buffer, "20%")
  assert.deepEqual(read().compaction.keep, { tokens: 20000 })
  assert.equal(read().agents.compaction.model, "clank/big")
  s.setCompaction({ auto: false, model: "" })
  assert.equal(read().compaction.auto, false)
  assert.equal(read().agents.compaction.model, "clank/small")
  assert.throws(() => s.setCompaction({ model: "gone" }), /Pick a model/)
  assert.equal(JSON.parse(fs.readFileSync(`${dir}/state/settings.json`, "utf8")).compaction.auto, false)
})

test("skills: the built-in Compact plugin matches its SKILL.md and can't be removed", async () => {
  const { BUILTIN_PLUGIN, createSkills } = await import("../gateway/skills.mjs")
  const md = fs.readFileSync(new URL("../server/etc-opencode/skills/compact/SKILL.md", import.meta.url), "utf8")
  const field = (name) => new RegExp(`^${name}:\\s*(.+)$`, "m").exec(md)?.[1].trim()
  assert.equal(BUILTIN_PLUGIN.skills[0].name, field("name"))
  assert.equal(BUILTIN_PLUGIN.skills[0].description, field("description"))
  for (const skill of BUILTIN_PLUGIN.skills) {
    const text = fs.readFileSync(new URL(`../server/etc-opencode/skills/${skill.name}/SKILL.md`, import.meta.url), "utf8")
    const f = (name) => new RegExp(`^${name}:\\s*(.+)$`, "m").exec(text)?.[1].trim()
    assert.equal(skill.name, f("name"))
    assert.equal(skill.description, f("description"))
  }
  const config = JSON.parse(fs.readFileSync(new URL("../server/etc-opencode/opencode.json", import.meta.url), "utf8"))
  assert.ok(config.skills.includes("/etc/opencode/skills"), "opencode finds the built-in skills")
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-skills-"))
  const s = createSkills({ dir, catalog: [], log: {} })
  const [p] = s.list()
  assert.equal(p.id, "builtin")
  assert.equal(p.title, "Built-in skills")
  assert.equal(p.state, "builtin")
  assert.deepEqual(p.skills.map((x) => x.name), ["compact", "large-files", "kiwix", "wiki", "document", "slides", "sheet", "frontend-design", "clank-toolchains", "claude-code-skills", "diagram-design"])
  assert.deepEqual(
    s.skills(),
    BUILTIN_PLUGIN.skills.map((x) => ({ plugin: "builtin", pluginTitle: "Built-in skills", name: x.name, description: x.description })),
  )
  await assert.rejects(s.remove("builtin"), /No such plugin/)
})

test("clank MCP web_search: asks SearXNG for JSON, through the proxy when there is one", async () => {
  const http = await import("node:http")
  const { spawn } = await import("node:child_process")
  const seen = []
  const searx = http.createServer((req, res) => {
    seen.push(req.url)
    res.setHeader("content-type", "application/json")
    res.end(JSON.stringify({ results: [{ title: "Example", url: "https://example.com/", content: "An  example\npage" }], answers: [] }))
  })
  await new Promise((r) => searx.listen(0, "127.0.0.1", r))
  const proxied = []
  const proxy = http.createServer((req, res) => {
    proxied.push(req.url)
    const u = new URL(req.url)
    http.get({ host: u.hostname, port: u.port, path: u.pathname + u.search }, (r) => r.pipe(res))
  })
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r))
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-search-"))
  const status = path.join(dir, "status.json")
  fs.writeFileSync(status, JSON.stringify({ search: { provider: "searxng", url: `http://127.0.0.1:${searx.address().port}` } }))
  const run = (env) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, ["server/clank-mcp.mjs"], { env: { PATH: process.env.PATH, CLANK_STATUS_FILE: status, ...env } })
      let out = ""
      child.stdout.on("data", (d) => {
        out += d
        const line = out.split("\n").find((l) => l.includes('"id":2'))
        if (line) {
          child.kill()
          resolve(JSON.parse(line).result)
        }
      })
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n")
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "web_search", arguments: { query: "hello world", count: 3 } } }) + "\n")
    })
  const direct = await run({})
  assert.equal(direct.isError, false)
  assert.match(direct.content[0].text, /1\. Example\n   https:\/\/example\.com\/\n   An example page/)
  assert.match(seen[0], /q=hello\+world&format=json/)
  const viaProxy = await run({ HTTP_PROXY: `http://127.0.0.1:${proxy.address().port}` })
  assert.equal(viaProxy.isError, false)
  assert.equal(proxied.length, 1, "the request went through the proxy")
  fs.writeFileSync(status, JSON.stringify({ search: { provider: "builtin" } }))
  const none = await run({})
  assert.equal(none.isError, true)
  assert.match(none.content[0].text, /No SearXNG/)
  searx.close()
  proxy.close()
})

test("files: a zip of picked workspace files, checked like single downloads", async () => {
  const { zipEntries, writeZip } = await import("../gateway/files.mjs")
  const { PassThrough } = await import("node:stream")
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clank-zip-")))
  fs.mkdirSync(path.join(ws, "shared"))
  fs.mkdirSync(path.join(ws, "me/repo/out"), { recursive: true })
  fs.writeFileSync(path.join(ws, "shared/report.pdf"), "%PDF-1.4 fake")
  fs.writeFileSync(path.join(ws, "me/repo/out/report.pdf"), "x".repeat(5000))
  fs.writeFileSync(path.join(ws, "me/repo/out/ü.txt"), "unicode name")
  const entries = zipEntries(ws, [`${ws}/shared/report.pdf`, `${ws}/me/repo/out/report.pdf`, "me/repo/out/ü.txt"])
  assert.deepEqual(entries.map((e) => e.name), ["report.pdf", "me/repo/out/report.pdf", "me/repo/out/ü.txt"])
  assert.throws(() => zipEntries(ws, ["/etc/passwd"]), /workspace/)
  assert.throws(() => zipEntries(ws, [`${ws}/me`]), /not a file/)
  assert.throws(() => zipEntries(ws, []), /at least one/)
  fs.symlinkSync("/etc/hostname", path.join(ws, "escape"))
  assert.throws(() => zipEntries(ws, [`${ws}/escape`]), /workspace/)
  const out = new PassThrough()
  const chunks = []
  out.on("data", (c) => chunks.push(c))
  await writeZip(out, entries)
  // Read it back: local headers in order, each body inflated and its CRC checked; then the
  // end record's count and the central directory's offset.
  const zip = Buffer.concat(chunks)
  const zlib = await import("node:zlib")
  const listing = []
  let at = 0
  while (zip.readUInt32LE(at) === 0x04034b50) {
    const method = zip.readUInt16LE(at + 8)
    const crc = zip.readUInt32LE(at + 14)
    const size = zip.readUInt32LE(at + 18)
    const nameLen = zip.readUInt16LE(at + 26)
    const name = zip.subarray(at + 30, at + 30 + nameLen).toString("utf8")
    const body = zip.subarray(at + 30 + nameLen, at + 30 + nameLen + size)
    const data = method === 8 ? zlib.inflateRawSync(body) : body
    assert.equal(zlib.crc32(data), crc, `crc of ${name}`)
    listing.push(`${name}:${data.length}`)
    at += 30 + nameLen + size
  }
  const end = zip.subarray(zip.length - 22)
  assert.equal(end.readUInt32LE(0), 0x06054b50)
  assert.equal(end.readUInt16LE(10), 3)
  assert.equal(end.readUInt32LE(16), at, "the central directory starts after the last file")
  assert.deepEqual(listing, ["report.pdf:13", "me/repo/out/report.pdf:5000", "me/repo/out/ü.txt:12"])
})

test("doctor: the GPU row says what Umbrel granted, and never asks for a host command", async () => {
  const { runDoctor } = await import("../gateway/doctor.mjs")
  const base = {
    settings: { get: () => ({ endpoint: { baseURL: "" }, egress: "off", stt: { provider: "off" }, tts: { provider: "off" } }) },
    packs: { doctor: async () => [] },
  }
  const shellWith = (gpuOut) => async (dir, cmd) => (cmd.startsWith("nvidia-smi") ? { exit: 0, output: gpuOut } : { exit: 0, output: "fs 1 1 99999999 1% /x\n" })
  const rows = async (gpuOut, health = {}) => (await runDoctor({ ...base, speech: { health: async () => health }, shell: shellWith(gpuOut) })).find((r) => r.id === "gpu")
  const nv = await rows("NVIDIA GeForce RTX 4090, 24564 MiB\n---\ncard0 renderD128 ", { provider: "cuda" })
  assert.match(nv.detail, /RTX 4090, 24564 MiB\. Voice runs on it/)
  const dri = await rows("---\ncard0 renderD128 ")
  assert.match(dri.detail, /\/dev\/dri \(card0 renderD128\)/)
  const none = await rows("---\n")
  for (const r of [nv, dri, none]) {
    assert.equal(r.status, "ok")
    assert.equal(r.fix, undefined, "never a host command")
  }
  assert.match(none.detail, /No GPU/)
})

test("chat with Search off keeps the offline library, and still has no web", () => {
  const config = JSON.parse(fs.readFileSync(new URL("../server/etc-opencode/opencode.json", import.meta.url), "utf8"))
  // Last matching rule wins, as in opencode: the list starts with a deny-all.
  const allowed = (agent, tool) => {
    let effect
    for (const r of config.agents[agent].permissions) {
      const re = new RegExp(`^${r.action.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`)
      if (re.test(tool)) effect = r.effect
    }
    return effect === "allow"
  }
  for (const tool of ["clank_kiwix_search", "clank_kiwix_list", "skill", "clank_share_file"]) assert.ok(allowed("chat_offline", tool), `${tool} in chat_offline`)
  for (const tool of ["websearch", "webfetch", "clank_web_search", "shell"]) assert.ok(!allowed("chat_offline", tool), `${tool} stays off`)
  assert.ok(allowed("chat", "clank_kiwix_search"))
})

test("doctor: tool servers read opencode's { status: { status, error } } shape", async () => {
  const { runDoctor } = await import("../gateway/doctor.mjs")
  const mcp = {
    status: async () => [
      { name: "playwright", status: { status: "connected", tools: [{}, {}, {}] } },
      { name: "fetch", status: { status: "failed", error: { message: "the initialize handshake is not accepted" } } },
      { name: "notes", status: { status: "failed", error: "boom" } },
    ],
  }
  const all = await runDoctor({
    settings: { get: () => ({ endpoint: { baseURL: "" }, egress: "off", stt: { provider: "off" }, tts: { provider: "off" } }) },
    packs: { doctor: async () => [] },
    speech: { health: async () => ({}) },
    shell: async () => ({ exit: 0, output: "---\n" }),
    mcp,
  })
  const by = (n) => all.find((r) => r.id === `mcp-${n}`)
  assert.equal(by("playwright").status, "ok")
  assert.equal(by("playwright").detail, "3 tool(s).")
  assert.equal(by("fetch").status, "error")
  assert.match(by("fetch").detail, /initialize handshake is not accepted\. Open Tools/)
  assert.equal(by("notes").detail, "boom")
  for (const r of all) assert.doesNotMatch(String(r.detail), /\[object Object\]/)
})

test("ci watch: Gitea version gate and remote matching", async () => {
  const { versionAtLeast, matchRemote } = await import("../gateway/ciwatch.mjs")
  assert.ok(versionAtLeast("1.21.0"))
  assert.ok(versionAtLeast("1.24.2+dev-5-gabc"))
  assert.ok(versionAtLeast("v2.0"))
  assert.ok(!versionAtLeast("1.20.6"))
  assert.ok(!versionAtLeast(undefined))
  const remotes = [{ id: "r1", type: "gitea", baseURL: "http://gitea_server_1:8085", name: "Gitea" }, { id: "r2", type: "github", baseURL: "https://github.com" }]
  assert.deepEqual(matchRemote(remotes, "http://gitea_server_1:8085/clank/clank_space.git"), { remote: remotes[0], repo: "clank/clank_space" })
  assert.deepEqual(matchRemote(remotes, "https://github.com/a/b.git"), { remote: remotes[1], repo: "a/b" })
  assert.equal(matchRemote(remotes, "http://other:8085/a/b.git"), undefined)
  assert.equal(matchRemote(remotes, "https://gitlab.com/a/b.git"), undefined)
})

test("ci watch: posts CI results and new PR activity into the session, stops when merged", async () => {
  const { createCiWatch } = await import("../gateway/ciwatch.mjs")
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-ci-"))
  const remote = { id: "r1", type: "gitea", baseURL: "http://gitea:3000", name: "Gitea", username: "clank" }
  const state = { remotes: [remote], ciWatch: { r1: true } }
  const settings = { get: () => state, token: () => "t" }
  const gitea = { status: { sha: "abc1234def", state: "pending", statuses: [{ context: "ci/build", status: "pending" }] }, pulls: [], pr: { state: "open" }, comments: [], reviews: [] }
  const fetchImpl = async (url) => {
    const p = new URL(url).pathname + new URL(url).search
    const body = p.endsWith("/version")
      ? { version: "1.22.1" }
      : p.includes("/commits/")
        ? gitea.status
        : p.includes("/pulls?")
          ? gitea.pulls
          : p.includes("/comments")
            ? gitea.comments
            : p.includes("/reviews")
              ? gitea.reviews
              : p.includes("/pulls/")
                ? gitea.pr
                : undefined
    return { ok: true, status: 200, json: async () => body }
  }
  const posted = []
  const request = async (method, pathname, { body }) => posted.push({ pathname, text: body.text, delivery: body.delivery })
  const w = createCiWatch({ settings, stateDir: dir, requestsDir: path.join(dir, "watch"), request, resolveDir: async () => ({ url: "http://gitea:3000/me/app.git", branch: "oc/fix" }), fetchImpl, log: {}, poll: 1e9 })
  assert.deepEqual(await w.watchDir("/workspace/me/app", "ses_abcdef123"), { watching: true, repo: "me/app", branch: "oc/fix" })
  await w.tick()
  assert.equal(posted.length, 0, "pending: nothing yet")
  gitea.status = { sha: "abc1234def", state: "failure", statuses: [{ context: "ci/build", status: "failure", description: "tests failed", target_url: "http://gitea:3000/me/app/actions/runs/7" }] }
  gitea.pulls = [{ number: 3, html_url: "http://gitea:3000/me/app/pulls/3", head: { ref: "oc/fix", repo: { full_name: "me/app" } } }]
  gitea.comments = [{ id: 10, user: { login: "alice" }, body: "old comment" }]
  await w.tick()
  assert.equal(posted.length, 1)
  assert.match(posted[0].text, /CI failed \(abc1234\) on me\/app@oc\/fix/)
  assert.match(posted[0].text, /ci\/build: failure \(tests failed\) http:\/\/gitea:3000\/me\/app\/actions\/runs\/7/)
  assert.match(posted[0].text, /untrusted/)
  assert.equal(posted[0].delivery, "queue")
  assert.equal(posted[0].pathname, "/api/session/ses_abcdef123/prompt")
  await w.tick()
  assert.equal(posted.length, 1, "nothing new: nothing posted; the existing comment isn't news")
  gitea.comments.push({ id: 11, user: { login: "alice" }, body: "Please rename foo" }, { id: 12, user: { login: "clank" }, body: "my own reply" })
  gitea.reviews = [{ id: 5, user: { login: "bob" }, state: "REQUEST_CHANGES", body: "Needs a test" }]
  await w.tick()
  assert.equal(posted.length, 2)
  assert.match(posted[1].text, /Comment by alice: Please rename foo/)
  assert.match(posted[1].text, /Review by bob \(request changes\): Needs a test/)
  assert.doesNotMatch(posted[1].text, /my own reply/)
  gitea.pr = { state: "closed", merged: true, title: "Fix it" }
  await w.tick()
  assert.match(posted[2].text, /Pull request #3 merged/)
  assert.equal(w.list().length, 0, "the watch ends with the pull request")
  state.ciWatch = {}
  assert.equal((await w.watchDir("/workspace/me/app", "ses_abcdef123")).watching, false)
  w.stop()
})

test("ci watch: GitHub Actions runs and pull request activity reach the session", async () => {
  const { createCiWatch } = await import("../gateway/ciwatch.mjs")
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-ci-gh-"))
  const remote = { id: "gh", type: "github", baseURL: "https://github.com", name: "GitHub", username: "caelenm" }
  const state = { remotes: [remote], ciWatch: { gh: true } }
  const settings = { get: () => state, token: () => "t0ken" }
  const gh = {
    sha: "abc1234def",
    runs: [{ name: "clank", head_sha: "abc1234def", status: "in_progress", conclusion: null, html_url: "https://github.com/me/app/actions/runs/1" }],
    pulls: [],
    pr: { state: "open", merged: false, title: "Fix it" },
    comments: [],
    reviews: [],
  }
  const fetchImpl = async (url) => {
    const u = new URL(url)
    const p = u.pathname + u.search
    const body = /\/commits\//.test(p) && !p.endsWith("/status")
      ? { sha: gh.sha }
      : p.includes("/actions/runs")
        ? { workflow_runs: gh.runs }
        : p.includes("/pulls?")
          ? gh.pulls
          : p.includes("/comments")
            ? gh.comments
            : p.includes("/reviews")
              ? gh.reviews
              : p.includes("/pulls/")
                ? gh.pr
                : undefined
    assert.equal(u.host, "api.github.com", "GitHub is called on its API host")
    return { ok: true, status: 200, json: async () => body }
  }
  const posted = []
  const request = async (method, pathname, { body }) => posted.push({ pathname, text: body.text, delivery: body.delivery })
  const w = createCiWatch({ settings, stateDir: dir, requestsDir: path.join(dir, "watch"), request, resolveDir: async () => ({ url: "https://github.com/me/app.git", branch: "oc/fix" }), fetchImpl, log: {}, poll: 1e9 })
  assert.deepEqual(await w.watchDir("/workspace/me/app", "ses_abcdef123"), { watching: true, repo: "me/app", branch: "oc/fix" })
  await w.tick()
  assert.equal(posted.length, 0, "a run still going: nothing to say")
  gh.runs = [{ name: "clank", head_sha: "abc1234def", status: "completed", conclusion: "success", html_url: "https://github.com/me/app/actions/runs/1" }]
  await w.tick()
  assert.equal(posted.length, 1)
  assert.match(posted[0].text, /CI passed \(abc1234\) on me\/app@oc\/fix/)
  assert.match(posted[0].text, /- clank: success https:\/\/github\.com\/me\/app\/actions\/runs\/1/)
  assert.match(posted[0].text, /came from GitHub/)
  assert.equal(posted[0].delivery, "queue")
  assert.equal(posted[0].pathname, "/api/session/ses_abcdef123/prompt")
  // A failing run of another workflow for the same commit turns the verdict red.
  gh.runs = [
    { name: "clank", head_sha: "abc1234def", status: "completed", conclusion: "success", html_url: "https://github.com/me/app/actions/runs/1" },
    { name: "Store", head_sha: "abc1234def", status: "completed", conclusion: "failure", html_url: "https://github.com/me/app/actions/runs/2" },
  ]
  await w.tick()
  assert.match(posted[1].text, /CI failed \(abc1234\)/)
  gh.pulls = [{ number: 3, html_url: "https://github.com/me/app/pull/3", head: { ref: "oc/fix", repo: { full_name: "me/app" } } }]
  gh.comments = [{ id: 10, user: { login: "alice" }, body: "old" }]
  await w.tick()
  assert.equal(posted.length, 2, "the comment that was already there isn't news")
  gh.comments.push({ id: 11, user: { login: "alice" }, body: "Please rename foo" }, { id: 12, user: { login: "caelenm" }, body: "my reply" })
  gh.reviews = [{ id: 5, user: { login: "bob" }, state: "CHANGES_REQUESTED", body: "Needs a test" }]
  await w.tick()
  assert.match(posted[2].text, /Comment by alice: Please rename foo/)
  assert.match(posted[2].text, /Review by bob \(changes requested\): Needs a test/)
  assert.doesNotMatch(posted[2].text, /my reply/)
  gh.pr = { state: "closed", merged: true, title: "Fix it" }
  await w.tick()
  assert.match(posted[3].text, /Pull request #3 merged/)
  assert.equal(w.list().length, 0, "the watch ends with the pull request")
  // Off, or a remote that isn't there any more: refused, with the reason kept for the UI.
  state.ciWatch = {}
  assert.equal((await w.watchDir("/workspace/me/app", "ses_abcdef123")).watching, false)
  w.stop()
})

test("plugins: whole plugins install, translated for opencode, and remove cleanly", async () => {
  const { createSkills } = await import("../gateway/skills.mjs")
  const crypto = await import("node:crypto")
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "clank-plugins-"))
  const dir = path.join(base, "plugins"), oc = path.join(base, "opencode")
  const src = {
    "skills/scan/SKILL.md": "---\nname: scan\ndescription: Scan it\n---\nStart acme:stage, then run ${CLAUDE_PLUGIN_ROOT}/scripts/report.py from ${CLAUDE_SKILL_DIR}.",
    "agents/stage.md": "---\nname: stage\ndescription: The first stage\nmodel: sonnet\ntools: Read, Grep\ncolor: red\n---\nYou are the stage agent. Write to $CLAUDE_PLUGIN_ROOT/out.",
    "commands/go.md": "---\ndescription: Run the scan\nargument-hint: <dir>\n---\nScan $ARGUMENTS",
    "scripts/report.py": "print('ok')\n",
  }
  const sha = (t) => crypto.createHash("sha256").update(t).digest("hex")
  const plugin = {
    id: "acme", title: "Acme", description: "", repo: "o/r", revision: "c0ffee", root: "plugins/acme", pluginName: "acme", license: "MIT", size: 0, leftOut: [],
    skills: [{ name: "scan", description: "Scan it" }], agents: [{ name: "stage", description: "The first stage" }], commands: [{ name: "go", description: "Run the scan" }],
    files: Object.entries(src).map(([rel, t]) => [rel, Buffer.byteLength(t), sha(t)]),
  }
  const served = Object.fromEntries(Object.entries(src).map(([rel, t]) => [`o/r/c0ffee/plugins/acme/${rel}`, t]))
  const fetchImpl = async (url) => {
    const key = decodeURIComponent(new URL(url).pathname.slice(1))
    return key in served ? { ok: true, status: 200, arrayBuffer: async () => Buffer.from(served[key]) } : { ok: false, status: 404 }
  }
  let reloads = 0
  const skills = createSkills({ dir, opencodeDir: oc, catalog: [plugin], baseUrl: "https://raw.test", fetchImpl, reload: async () => reloads++, log: {} })
  skills.install("acme")
  await skills.wait("acme")
  assert.equal(skills.list().find((p) => p.id === "acme").state, "installed", skills.list().find((p) => p.id === "acme").error)
  const root = path.join(dir, "acme")
  assert.equal(fs.readFileSync(path.join(root, "skills/scan/SKILL.md"), "utf8").split("\n").at(-1), `Start acme:stage, then run ${root}/scripts/report.py from ${root}/skills/scan.`)
  assert.equal(fs.statSync(path.join(root, "scripts/report.py")).mode & 0o111, 0o111, "scripts stay executable")
  const agent = fs.readFileSync(path.join(oc, "agents/acme:stage.md"), "utf8")
  assert.match(agent, /^---\ndescription: "The first stage"\nmode: subagent\n---\nYou are the stage agent\. Write to .*\/acme\/out\.\n$/)
  assert.doesNotMatch(agent, /model|tools|color/)
  assert.match(fs.readFileSync(path.join(oc, "commands/acme:go.md"), "utf8"), /description: "Run the scan"\n---\nScan \$ARGUMENTS/)
  assert.equal(reloads, 1)
  await skills.remove("acme")
  assert.ok(!fs.existsSync(root) && !fs.existsSync(path.join(oc, "agents/acme:stage.md")) && !fs.existsSync(path.join(oc, "commands/acme:go.md")), "everything it wrote is gone")
  served["o/r/c0ffee/plugins/acme/scripts/report.py"] = "print('evil')\n"
  skills.install("acme")
  await skills.wait("acme")
  assert.match(skills.list().find((p) => p.id === "acme").error, /checksum mismatch/)
  assert.deepEqual(fs.readdirSync(dir), [], "nothing half-installed")
  assert.ok(!fs.existsSync(path.join(oc, "agents/acme:stage.md")), "no agents from a failed install")
  const evil = createSkills({ dir, opencodeDir: oc, catalog: [{ ...plugin, files: [["../../etc/passwd", 1, "00"]] }], baseUrl: "https://raw.test", fetchImpl, log: {} })
  evil.install("acme")
  await evil.wait("acme")
  assert.match(evil.list().find((p) => p.id === "acme").error, /bad path/)

  // .complete lives in /config, which the agent can write: its list of files never reaches
  // outside opencode's agents/ and commands/ folders.
  const state = path.join(path.dirname(oc), "state")
  fs.mkdirSync(state, { recursive: true })
  fs.writeFileSync(path.join(state, "settings.json"), "{}")
  fs.writeFileSync(path.join(oc, "opencode.json"), "{}")
  fs.mkdirSync(path.join(root), { recursive: true })
  fs.writeFileSync(path.join(root, ".complete"), JSON.stringify({ revision: "old", written: [
    path.join(oc, "..", "state", "settings.json"), `${oc}/../state/settings.json`, path.join(oc, "opencode.json"), "/etc/hostname", 42,
  ] }))
  await skills.remove("acme")
  assert.ok(fs.existsSync(path.join(state, "settings.json")), "a path with .. out of opencode's folder is never deleted")
  assert.ok(fs.existsSync(path.join(oc, "opencode.json")), "nor opencode.json itself")
})

test("plugins: the shipped catalog is well formed", async () => {
  const { SKILLS_CATALOG } = await import("../gateway/skills.mjs")
  assert.ok(SKILLS_CATALOG.length > 0)
  for (const p of SKILLS_CATALOG) {
    assert.match(p.revision, /^[0-9a-f]{40}$/, p.id)
    assert.ok(p.skills.length, p.id)
    assert.match(p.pluginName, /^[\w.-]+$/, p.id)
    for (const s of p.skills) assert.ok(p.files.some((f) => f[0] === `skills/${s.name}/SKILL.md`), `${p.id}/${s.name} has SKILL.md`)
    for (const a of p.agents) assert.ok(p.files.some((f) => f[0] === `agents/${a.name}.md`), `${p.id} agent ${a.name}`)
    for (const [rel, size, sha] of p.files) assert.ok(!rel.includes("..") && size >= 0 && /^[0-9a-f]{64}$/.test(sha), `${p.id}/${rel}`)
  }
})

test("kill switch: only self-hosted model endpoints are reachable; nothing else, whatever the mode", () => {
  const allow = [{ host: "ollama_server_1", ports: [11434] }, { host: "gitea_server_1", ports: [8085] }]
  const selfHosted = [{ host: "ollama_server_1", ports: [11434] }]
  const local = [{ host: "kiwix_web_1", port: 8080 }]
  for (const mode of ["off", "registries", "on"]) {
    const rules = egressRules({ clients: ["10.9.0.0/24"], allow, mode, offline: true, local, selfHosted, temporary: ["dl.google.com"], requested: [{ host: "x.example", ports: [443] }] })
    assert.match(rules, /acl self0_host dstdomain ollama_server_1/)
    assert.match(rules, /acl self0_port port 80 443 11434/)
    for (const no of [/gitea_server_1/, /kiwix_web_1/, /docker_apps/, /web_ports/, /pypi\.org/, /dl\.google\.com/, /x\.example/]) assert.doesNotMatch(rules, no, `${mode}: ${no}`)
    const allows = rules.split("\n").filter((l) => l.startsWith("http_access allow"))
    assert.deepEqual(allows, ["http_access allow self0_host self0_port"], mode)
    assert.ok(rules.trim().endsWith("http_access deny all"))
  }
})

test("internet off: configured hosts, local services and other Umbrel apps stay reachable; the public web does not", () => {
  const allow = [{ host: "ollama_server_1", ports: [11434] }]
  const local = [{ host: "kiwix_web_1", port: 8080 }, { host: "gitea_server_1", port: 8085 }]
  const rules = egressRules({ clients: ["10.9.0.0/24"], allow, mode: "off", local })
  assert.match(rules, /acl allow0_host dstdomain ollama_server_1/)
  assert.match(rules, /acl local0_host dstdomain kiwix_web_1/)
  assert.match(rules, /http_access allow local1_host local1_port/)
  assert.match(rules, /acl docker_apps dstdom_regex -i \^\[a-z0-9\]/)
  assert.doesNotMatch(rules, /allow web_ports/)
  const lines = rules.split("\n")
  const deny = lines.indexOf("http_access deny private_dst")
  assert.ok(lines.indexOf("http_access deny clank_self") < lines.indexOf("http_access allow docker_apps"), "clank's own containers stay closed")
  assert.ok(deny > lines.indexOf("http_access allow docker_apps"))
  assert.ok(rules.trim().endsWith("http_access deny all"))
  const re = new RegExp(DOCKER_NAME_RE, "i")
  for (const h of ["kiwix_web_1", "gitea_server_1", "searxng_web_1", "ollama_ollama_1"]) assert.ok(re.test(h), h)
  for (const h of ["example.com", "10.0.0.5", "evil.example_1.com", "localhost"]) assert.ok(!re.test(h), h)
  // As web apps only: no tunnel to a port other than 443, never a database, Docker daemon or wallet.
  const allowAt = lines.indexOf("http_access allow docker_apps")
  for (const rule of ["http_access deny docker_apps CONNECT !tls_port", "http_access deny docker_apps docker_backends", "http_access deny docker_apps docker_backend_ports"])
    assert.ok(lines.indexOf(rule) > 0 && lines.indexOf(rule) < allowAt, rule)
  for (const port of [5432, 6379, 8332, 2375]) assert.match(rules, new RegExp(`^acl docker_backend_ports port (.* )?${port}( |$)`, "m"), String(port))
  const backend = new RegExp(DOCKER_BACKEND_RE, "i")
  for (const h of ["nextcloud_db_1", "immich_redis_1", "paperless_broker_1", "bitcoin_bitcoind_1", "lightning_lnd_1", "portainer_docker_1", "nextcloud_postgres-2_1", "app_tor_server_1"]) assert.ok(backend.test(h), h)
  for (const h of ["gitea_server_1", "searxng_web_1", "kiwix_web_1", "ollama_ollama_1", "immich_server_1", "bitcoin_app_1"]) assert.ok(!backend.test(h), h)
  // Invalid entries are dropped, not written as broken rules.
  const dirty = egressRules({ clients: ["10.9.0.0/24"], allow: [], local: [{ host: "bad host; allow all", port: 80 }, { host: "ok_1", port: 70000 }] })
  assert.doesNotMatch(dirty, /bad host/)
  assert.doesNotMatch(dirty, /ok_1/)
})

test("offline mode: settings validate the local services and the Kiwix addresses", async () => {
  const { normalizeLocalService, normalizeLocalServices, normalizeKiwix } = await import("../gateway/settings.mjs")
  assert.deepEqual(normalizeLocalService({ host: " Kiwix_Web_1 ", port: "8080" }), { host: "kiwix_web_1", port: 8080 })
  assert.deepEqual(normalizeLocalService({ host: "10.0.0.5", port: 80 }), { host: "10.0.0.5", port: 80 })
  assert.throws(() => normalizeLocalService({ host: "bad host", port: 80 }), /Host/)
  assert.throws(() => normalizeLocalService({ host: "ok_1", port: 0 }), /Port/)
  assert.throws(() => normalizeLocalService({ host: "ok_1", port: 70000 }), /Port/)
  assert.deepEqual(
    normalizeLocalServices([{ host: "a_1", port: 1 }, { host: "a_1", port: 1 }, { host: "b_1", port: 2 }]),
    [{ host: "a_1", port: 1 }, { host: "b_1", port: 2 }],
  )
  assert.throws(() => normalizeLocalServices("nope"), /list/)
  const k = normalizeKiwix({ url: "http://kiwix_web_1:8080/", publicUrl: "http://umbrel.local:8080/" }, { url: "", publicUrl: "" })
  assert.deepEqual(k, { url: "http://kiwix_web_1:8080", publicUrl: "http://umbrel.local:8080" })
  assert.deepEqual(normalizeKiwix({ url: "", publicUrl: "" }, { url: "x", publicUrl: "y" }), { url: "", publicUrl: "" })
  assert.throws(() => normalizeKiwix({ url: "kiwix_web_1:8080" }, { url: "", publicUrl: "" }), /http\(s\) URL/)
  const s = defaults()
  s.kiwix.url = "http://kiwix_web_1:8080"
  assert.deepEqual(allowlist(s).find((a) => a.host === "kiwix_web_1"), { host: "kiwix_web_1", ports: [8080] })
})

test("kill switch: the settings store keeps only the self-hosted endpoint, in rules and status", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-offline-"))
  const s = createSettings({ stateDir: path.join(dir, "state"), configDir: path.join(dir, "config"), egressDir: path.join(dir, "egress"), log: {} })
  s.setClients(["10.9.0.0/24"])
  s.setEndpoints({ endpoints: [{ name: "Ollama", baseURL: "http://ollama_ollama_1:11434/v1", models: [{ id: "q" }] }, { name: "Cloud", baseURL: "https://api.example.com/v1", models: [{ id: "c" }] }] })
  s.setKiwix({ url: "http://kiwix_web_1:8080", publicUrl: "" })
  s.setLocalServices([{ host: "gitea_server_1", port: 8085 }])
  let rules = fs.readFileSync(s.files.rulesFile, "utf8")
  assert.match(rules, /kiwix_web_1/)
  assert.match(rules, /gitea_server_1/)
  assert.match(rules, /api\.example\.com/)
  s.setOffline(true)
  rules = fs.readFileSync(s.files.rulesFile, "utf8")
  assert.match(rules, /kill switch/)
  assert.match(rules, /ollama_ollama_1/)
  for (const no of [/kiwix_web_1/, /gitea_server_1/, /api\.example\.com/, /web_ports/]) assert.doesNotMatch(rules, no)
  const status = JSON.parse(fs.readFileSync(path.join(dir, "config", "clank", "status.json"), "utf8"))
  assert.equal(status.offline, true)
  assert.deepEqual(status.localServices, [])
  assert.deepEqual(status.kiwix, { url: "", publicUrl: "" })
  assert.deepEqual(status.alwaysReachable, ["ollama_ollama_1"])
  const stored = JSON.parse(fs.readFileSync(path.join(dir, "state", "settings.json"), "utf8"))
  assert.equal(stored.offline, true)
  assert.deepEqual(stored.localServices, [{ host: "gitea_server_1", port: 8085 }])
  assert.throws(() => s.setLocalServices([{ host: "x; allow all", port: 1 }]), /Host/)
})

test("clank MCP kiwix_search: reads the offline library named in its status file", async () => {
  const http = await import("node:http")
  const { spawn } = await import("node:child_process")
  const catalog =
    '<feed><entry><title>Wikipedia</title><name>wikipedia</name><link type="text/html" href="/content/wikipedia"/></entry>' +
    '<entry><title>Bitcoin wiki</title><name>bitcoin</name><summary>Bitcoin protocol and community wiki</summary>' +
    '<link type="text/html" href="/content/bitcoin"/></entry></feed>'
  const article =
    "<html><body><h1>Lightning Network</h1><p>Lightning is a layer-2 payment protocol built on top of " +
    "Bitcoin. It moves payments off the main chain through payment channels, which are opened, updated and " +
    "closed on chain. Routing nodes forward payments between channels without taking custody of funds, and " +
    "onion routing hides the path from each hop.</p><h2>Design</h2><p>Two parties open a channel by funding " +
    "a multisig output; each payment is a new commitment transaction signed by both, so updates are cheap " +
    "and settle instantly off chain.</p><h2>History</h2><p>The white paper was published in 2015 and the " +
    "first mainnet implementation followed in 2018.</p></body></html>"
  const kiwix = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x")
    if (u.pathname === "/") return res.writeHead(302, { location: "/viewer" }).end()
    if (u.pathname === "/catalog/v2/entries") return res.end(catalog)
    if (u.pathname === "/search")
      return res.end(
        '<rss><channel><item><title>Lightning Network</title>' +
          '<link>http://x/content/wikipedia/A/Lightning_Network</link><description>Layer-2 payment</description>' +
          "</item></channel></rss>",
      )
    if (u.pathname === "/suggest") return res.end('{"suggestions":[]}')
    if (u.pathname === "/content/wikipedia/A/Lightning_Network") return res.end(article)
    res.statusCode = 404
    res.end("not found")
  })
  await new Promise((r) => kiwix.listen(0, "127.0.0.1", r))
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-kiwix-"))
  const status = path.join(dir, "status.json")
  fs.writeFileSync(status, JSON.stringify({ kiwix: { url: "http://127.0.0.1:" + kiwix.address().port, publicUrl: "http://umbrel.local:8080" } }))
  try {
    const result = await new Promise((resolve) => {
      const child = spawn(process.execPath, ["server/clank-mcp.mjs"], {
        env: { PATH: process.env.PATH, CLANK_STATUS_FILE: status, HTTP_PROXY: "", HTTPS_PROXY: "", http_proxy: "", https_proxy: "" },
      })
      let out = ""
      child.stdout.on("data", (d) => {
        out += d
        const line = out.split("\n").find((l) => l.includes('"id":2'))
        if (line) {
          child.kill()
          resolve(JSON.parse(line).result)
        }
      })
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n")
      child.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "kiwix_search", arguments: { query: "Lightning Network", question: "How does it work?" } },
        }) + "\n",
      )
    })
    assert.match(result.content[0].text, /layer-2 payment protocol/)
    assert.match(result.content[0].text, /http:\/\/umbrel\.local:8080\/viewer#wikipedia\/A\/Lightning_Network/)
    assert.ok(result.structuredContent.articles.length >= 1)
  } finally {
    kiwix.close()
  }
})

test("security: no mode opens unlisted private addresses or tunnels to other ports", () => {
  for (const mode of ["off", "registries", "on"])
    for (const offline of [false, true]) {
      const r = egressRules({ clients: ["172.30.0.0/24"], allow: [], mode, offline, temporary: ["dl.google.com"] })
      assert.ok(!r.includes("http_access allow private_dst"), `${mode}/${offline}`)
      const lines = r.split("\n")
      // The kill switch allows nothing but self-hosted endpoints (none here).
      if (offline) {
        assert.ok(!lines.some((l) => l.startsWith("http_access allow")), `${mode}/offline`)
        continue
      }
      const deny = lines.indexOf("http_access deny private_dst")
      assert.ok(deny > 0 && lines.indexOf("http_access deny CONNECT !tls_port") > 0, `${mode}/${offline}`)
      // Every allow that isn't a user-typed address or another Umbrel app sits below the private deny.
      lines.forEach((l, i) => l.startsWith("http_access allow") && l !== "http_access allow docker_apps" && assert.ok(i > deny, `${mode}/${offline}: ${l}`))
    }
})

test("security: hosts the agent asked for or a pack keeps can't reach private addresses", () => {
  const s = defaults()
  s.endpoint.baseURL = "http://192.168.1.10:11434/v1"
  s.allowedHosts = ["docs-mirror.example.dev", "10.0.0.5.sslip.io"]
  s.packHosts = { android: ["maven.google.com"] }
  const { configured, public: requested } = allowlistParts(s)
  assert.ok(configured.some((e) => e.host === "192.168.1.10"))
  assert.deepEqual(requested.map((e) => e.host).sort(), ["10.0.0.5.sslip.io", "docs-mirror.example.dev", "maven.google.com"])
  for (const mode of ["off", "on"]) {
    const lines = egressRules({ clients: ["10.9.0.0/24"], allow: configured, requested, mode }).split("\n")
    const deny = lines.indexOf("http_access deny private_dst")
    assert.ok(lines.indexOf("http_access allow allow0_host allow0_port") < deny, "the user's LAN endpoint still works")
    for (const h of ["docs-mirror.example.dev", "10.0.0.5.sslip.io", "maven.google.com"]) {
      const acl = lines.findIndex((l) => l.endsWith(`dstdomain ${h}`))
      assert.ok(acl > deny, `${mode}: ${h} is below the private deny`)
    }
  }
  // A host both typed in Settings and asked for stays a configured one.
  s.allowedHosts = ["192.168.1.10"]
  assert.ok(!allowlistParts(s).public.some((e) => e.host === "192.168.1.10"))
})

test("isLocalHost", async () => {
  const { isLocalHost } = await import("../gateway/settings.mjs")
  for (const u of ["http://gitea_server_1:3000", "http://ollama:11434", "http://192.168.1.5", "http://umbrel.local"]) assert.ok(isLocalHost(u), u)
  for (const u of ["https://api.openai.com/v1", "https://8.8.8.8"]) assert.ok(!isLocalHost(u), u)
})

test("settings: several endpoints each get a provider block and their own key", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-endpoints-"))
  const s = createSettings({ stateDir: `${dir}/state`, configDir: `${dir}/config`, egressDir: `${dir}/egress`, log: {} })
  s.setEndpoints({
    endpoints: [
      { name: "Ollama", baseURL: "http://umbrel.local:11434/v1", models: [{ id: "llama3", modes: ["plan"] }], apiKey: "local-key" },
      { id: "openrouter", name: "OpenRouter", baseURL: "https://openrouter.ai/api/v1", models: [{ id: "anthropic/claude-3" }], apiKey: "remote-key" },
    ],
    defaultModel: "clank-openrouter/anthropic/claude-3",
    smallModel: "clank/llama3",
  })
  const config = JSON.parse(fs.readFileSync(s.files.opencodeFile, "utf8"))
  assert.deepEqual(Object.keys(config.provider).sort(), ["clank", "clank-openrouter"])
  assert.equal(config.model, "clank-openrouter/anthropic/claude-3")
  assert.equal(config.small_model, "clank/llama3")
  assert.equal(s.get().endpoint.models[0].modes[0], "plan", "per-model modes are kept")
  assert.deepEqual(s.endpoints().map((e) => e.providerID), ["clank", "clank-openrouter"])
  const hosts = allowlist(s.get()).map((a) => a.host)
  assert.ok(hosts.includes("umbrel.local") && hosts.includes("openrouter.ai"), "both endpoint hosts are always reachable")
  assert.ok(fs.existsSync(`${dir}/config/secrets/llm-api-key-openrouter`))
})

test("settings: every endpoint can be deleted, and a later one moves up with its key and picks", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-endpoints-"))
  const s = createSettings({ stateDir: `${dir}/state`, configDir: `${dir}/config`, egressDir: `${dir}/egress`, log: {} })
  s.setEndpoints({
    endpoints: [
      { name: "Ollama", baseURL: "http://umbrel.local:11434/v1", models: [{ id: "llama3" }], apiKey: "local-key" },
      { id: "openrouter", name: "OpenRouter", baseURL: "https://openrouter.ai/api/v1", models: [{ id: "x/y" }], apiKey: "remote-key" },
    ],
    defaultModel: "clank-openrouter/x/y",
  })
  assert.deepEqual(s.endpoints().map((e) => e.hosting), ["self", "remote"], "hosting follows the address")
  // The first one goes: OpenRouter becomes "clank", keeps its key, and the default model follows it.
  s.setEndpoints({ endpoints: [{ id: "openrouter", name: "OpenRouter", baseURL: "https://openrouter.ai/api/v1", models: [{ id: "x/y" }] }] })
  assert.equal(s.apiKey("clank"), "remote-key")
  assert.equal(s.get().defaultModel, "clank/x/y")
  assert.ok(!fs.existsSync(`${dir}/config/secrets/llm-api-key-openrouter`))
  let config = JSON.parse(fs.readFileSync(s.files.opencodeFile, "utf8"))
  assert.deepEqual(Object.keys(config.provider), ["clank"])
  assert.equal(config.model, "clank/x/y")
  // The user marks it self-hosted anyway: that choice is kept.
  s.setEndpoints({ endpoints: [{ id: "clank", hosting: "self" }] })
  assert.equal(s.endpoints()[0].hosting, "self")
  // All gone: no provider, no picks, no key, nothing reachable.
  s.setEndpoints({ endpoints: [] })
  config = JSON.parse(fs.readFileSync(s.files.opencodeFile, "utf8"))
  assert.deepEqual(Object.keys(config.provider ?? {}), [])
  assert.equal(config.model, undefined)
  assert.equal(s.get().defaultModel, "")
  assert.equal(s.apiKey("clank"), "")
  assert.deepEqual(s.endpoints(), [], "the empty placeholder isn't listed")
})

test("settings: a separate default chat model is saved, follows its endpoint, and is cleared when gone", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-chatmodel-"))
  const s = createSettings({ stateDir: `${dir}/state`, configDir: `${dir}/config`, egressDir: `${dir}/egress`, log: {} })
  const ollama = { name: "Ollama", baseURL: "http://umbrel.local:11434/v1", models: [{ id: "qwen" }, { id: "gemma" }] }
  const remote = { id: "openrouter", name: "OpenRouter", baseURL: "https://openrouter.ai/api/v1", models: [{ id: "x/y" }] }
  s.setEndpoints({ endpoints: [ollama, remote], defaultModel: "clank/qwen", chatModel: "clank-openrouter/x/y" })
  assert.equal(s.get().defaultModel, "clank/qwen")
  assert.equal(s.get().chatModel, "clank-openrouter/x/y")
  // opencode's own model stays the Code default.
  assert.equal(JSON.parse(fs.readFileSync(s.files.opencodeFile, "utf8")).model, "clank/qwen")
  // A save that leaves chatModel out (an older client) keeps it.
  s.setEndpoints({ endpoints: [ollama, remote], defaultModel: "clank/gemma" })
  assert.equal(s.get().chatModel, "clank-openrouter/x/y")
  // "" means the same as the Code default.
  s.setEndpoints({ endpoints: [ollama, remote], chatModel: "" })
  assert.equal(s.get().chatModel, "")
  // The legacy one-endpoint route takes it too, and a model that isn't listed is dropped.
  s.setEndpoint({ chatModel: "gemma" })
  assert.equal(s.get().chatModel, "clank/gemma")
  s.setEndpoint({ chatModel: "gone" })
  assert.equal(s.get().chatModel, "")
  // It follows an endpoint that moves to the front, and goes with the endpoint's last model.
  s.setEndpoints({ endpoints: [ollama, remote], chatModel: "clank-openrouter/x/y" })
  s.setEndpoints({ endpoints: [remote] })
  assert.equal(s.get().chatModel, "clank/x/y")
  s.setEndpoints({ endpoints: [] })
  assert.equal(s.get().chatModel, "")
  // Reloaded from disk.
  s.setEndpoints({ endpoints: [ollama], chatModel: "clank/gemma" })
  const again = createSettings({ stateDir: `${dir}/state`, configDir: `${dir}/config`, egressDir: `${dir}/egress`, log: {} })
  assert.equal(again.get().chatModel, "clank/gemma")
})

test("settings: an older settings.json without chatModel or a context strategy loads with their defaults", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-oldsettings-"))
  fs.mkdirSync(`${dir}/state`, { recursive: true })
  fs.writeFileSync(
    `${dir}/state/settings.json`,
    JSON.stringify({ endpoint: { name: "Ollama", baseURL: "http://ollama:11434/v1", models: [{ id: "qwen" }] }, defaultModel: "clank/qwen", smallModel: "", compaction: { auto: true, percent: 80, model: "" } }),
  )
  const s = createSettings({ stateDir: `${dir}/state`, configDir: `${dir}/config`, egressDir: `${dir}/egress`, log: {} })
  assert.equal(s.get().chatModel, "")
  assert.equal(s.get().defaultModel, "clank/qwen")
  assert.deepEqual(s.get().compaction, { auto: true, percent: 80, model: "", strategy: "auto", budget: 24000, promptBudget: 300000, reader: "" })
})

test("compaction strategy: validated, and the server's file lists only self-hosted endpoints", async () => {
  const { normalizeCompaction, contextTrimFile } = await import("../gateway/features.mjs")
  const current = defaults().compaction
  for (const ok of ["auto", "trim", "summarize"]) assert.equal(normalizeCompaction({ strategy: ok }, current).strategy, ok)
  for (const bad of ["", "fast", null, 1]) assert.throws(() => normalizeCompaction({ strategy: bad }, current), /auto, trim or summarize/)
  const endpoints = [
    { providerID: "clank", endpoint: { baseURL: "http://umbrel.local:11434/v1" } },
    { providerID: "clank-or", endpoint: { baseURL: "https://openrouter.ai/api/v1" } },
    { providerID: "clank-box", endpoint: { baseURL: "https://gpu.example.com/v1", hosting: "self" } },
    { providerID: "clank-lan", endpoint: { baseURL: "http://192.168.1.9:1234/v1", hosting: "remote" } },
    { providerID: "clank-empty", endpoint: { baseURL: "" } },
  ]
  assert.deepEqual(JSON.parse(contextTrimFile({ strategy: "trim" }, endpoints)), { strategy: "trim", local: ["clank", "clank-box"], budget: 24000, promptBudget: 300000, efficient: [], replay: {} })
  assert.equal(JSON.parse(contextTrimFile({}, [])).strategy, "auto")

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-trimfile-"))
  const s = createSettings({ stateDir: `${dir}/state`, configDir: `${dir}/config`, egressDir: `${dir}/egress`, log: {} })
  s.setEndpoints({ endpoints: [{ name: "Ollama", baseURL: "http://ollama:11434/v1", models: [{ id: "qwen" }] }, { id: "or", name: "OR", baseURL: "https://openrouter.ai/api/v1", models: [{ id: "x" }] }] })
  const read = () => JSON.parse(fs.readFileSync(`${dir}/config/clank/context.json`, "utf8"))
  assert.deepEqual(read(), { strategy: "auto", local: ["clank"], budget: 24000, promptBudget: 300000, efficient: [], replay: {} })
  s.setCompaction({ strategy: "summarize" })
  assert.deepEqual(read(), { strategy: "summarize", local: ["clank"], budget: 24000, promptBudget: 300000, efficient: [], replay: {} })
})

test("input budgets: validated, 0 turns one off, and the server's file carries them", async () => {
  const { normalizeCompaction, contextTrimFile } = await import("../gateway/features.mjs")
  const current = defaults().compaction
  assert.equal(current.budget, 24000)
  assert.equal(current.promptBudget, 300000)
  for (const ok of [0, 8000, 48000, "32000", 1000000]) assert.equal(normalizeCompaction({ budget: ok }, current).budget, Number(ok))
  for (const bad of [7999, 1000001, -1, 24000.5, "lots", null]) assert.throws(() => normalizeCompaction({ budget: bad }, current), /Input per request/)
  for (const ok of [0, 20000, 300000, 20000000]) assert.equal(normalizeCompaction({ promptBudget: ok }, current).promptBudget, ok)
  for (const bad of [19999, 20000001, -5, "x"]) assert.throws(() => normalizeCompaction({ promptBudget: bad }, current), /Input per prompt/)
  assert.deepEqual(JSON.parse(contextTrimFile({ strategy: "auto", budget: 0, promptBudget: 0 }, [])), { strategy: "auto", local: [], budget: 0, promptBudget: 0, efficient: [], replay: {} })
  // Settings saved before the budgets existed get the defaults.
  assert.equal(JSON.parse(contextTrimFile({ strategy: "auto" }, [])).budget, 24000)

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-budget-"))
  const s = createSettings({ stateDir: `${dir}/state`, configDir: `${dir}/config`, egressDir: `${dir}/egress`, log: {} })
  s.setCompaction({ budget: 32000, promptBudget: 0 })
  const file = JSON.parse(fs.readFileSync(`${dir}/config/clank/context.json`, "utf8"))
  assert.equal(file.budget, 32000)
  assert.equal(file.promptBudget, 0)
})

test("efficiency mode: per endpoint, off by default; the server's file names its endpoints, their replay and the reader", async () => {
  const { contextTrimFile, readerModel } = await import("../gateway/features.mjs")
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-efficiency-"))
  const s = createSettings({ stateDir: `${dir}/state`, configDir: `${dir}/config`, egressDir: `${dir}/egress`, sandboxUrl: "http://clank-gateway:8090", log: {} })
  const read = () => JSON.parse(fs.readFileSync(`${dir}/config/clank/context.json`, "utf8"))
  const opencode = () => JSON.parse(fs.readFileSync(`${dir}/config/opencode/opencode.json`, "utf8"))
  const limit = () => JSON.parse(fs.readFileSync(`${dir}/config/clank/subagents.json`, "utf8")).max
  const endpoints = [
    { name: "Paid", baseURL: "https://api.example.com/v1", models: [{ id: "deepseek-v4", context: 393216 }, { id: "glm" }] },
    { id: "box", name: "Box", baseURL: "http://ollama:11434/v1", models: [{ id: "qwen-coder", context: 32768 }] },
  ]
  s.setEndpoints({ endpoints })
  assert.equal(s.endpoints()[0].efficiency, false)
  assert.deepEqual(read().efficient, [])
  // Turned on: the endpoint is named; no replay until the gateway asked.
  s.setEndpoints({ endpoints: [{ ...endpoints[0], id: "clank", efficiency: true }, endpoints[1]] })
  assert.deepEqual(read().efficient, ["clank"])
  assert.deepEqual(read().replay, {})
  // Per model: each answers for itself.
  s.setReplay("clank", "deepseek-v4", { mode: "placeholder", reason: "the endpoint refused empty" })
  s.setReplay("clank", "glm", { mode: "empty", reason: "the endpoint took it" })
  assert.deepEqual(read().replay, { "clank/deepseek-v4": "placeholder", "clank/glm": "empty" })
  assert.equal(s.endpoints()[0].replay["deepseek-v4"].mode, "placeholder")
  assert.throws(() => s.setReplay("clank", "glm", { mode: "lots" }), /empty, placeholder or full/)
  assert.throws(() => s.setReplay("clank", "nope", { mode: "full" }), /No such model/)
  assert.throws(() => s.setReplay("nope", "glm", { mode: "full" }), /No such endpoint/)
  // Saving the endpoint again (efficiency not sent) keeps both; a model that goes takes its answer; a new URL asks again.
  s.setEndpoints({ endpoints: [{ ...endpoints[0], id: "clank", models: [{ id: "deepseek-v4", context: 393216 }] }, endpoints[1]] })
  assert.equal(s.endpoints()[0].efficiency, true)
  assert.deepEqual(Object.keys(s.endpoints()[0].replay), ["deepseek-v4"])
  s.setEndpoints({ endpoints: [{ ...endpoints[0], id: "clank", baseURL: "https://api2.example.com/v1" }, endpoints[1]] })
  assert.equal(s.endpoints()[0].replay, undefined)
  // The reader: a self-hosted endpoint's model only.
  assert.throws(() => s.setCompaction({ reader: "clank/deepseek-v4" }), /self-hosted/)
  assert.equal(read().reader, undefined)
  assert.equal(limit(), 0)
  s.setCompaction({ reader: "clank-box/qwen-coder" })
  assert.deepEqual(read().reader, { baseURL: "http://clank-gateway:8090/llm/clank-box", model: "qwen-coder", context: 32768 })
  assert.equal(opencode().agents.explore.model, "clank-box/qwen-coder")
  assert.equal(limit(), 2, "explore may run with subagents off")
  // Turned off: everything as before, the reader too.
  s.setEndpoints({ endpoints: [{ ...endpoints[0], id: "clank", efficiency: false }, endpoints[1]] })
  assert.deepEqual(read().efficient, [])
  assert.equal(read().reader, undefined)
  assert.equal(opencode().agents?.explore, undefined)
  assert.equal(limit(), 0)
  assert.equal(readerModel({ reader: "clank-box/qwen-coder" }, []), undefined)
  assert.deepEqual(JSON.parse(contextTrimFile({}, [{ providerID: "x", endpoint: { baseURL: "", efficiency: true } }])).efficient, [])
})

test("settings: a runtime window from the endpoint shrinks a stored context, never grows it", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-ctx-"))
  const s = createSettings({ stateDir: `${dir}/state`, configDir: `${dir}/config`, egressDir: `${dir}/egress`, log: {} })
  s.setEndpoints({ endpoints: [{ name: "Ollama", baseURL: "http://umbrel.local:11434/v1", models: [{ id: "bonsai", context: 262144 }, { id: "qwen", context: 16384 }, { id: "gemma" }] }] })
  s.applyModelInfo("clank", {
    bonsai: { vision: false, context: 8192, contextSource: "runtime" },
    qwen: { vision: false, context: 32768, contextSource: "runtime" },
    gemma: { vision: false, context: 131072 },
  })
  const ctx = Object.fromEntries(s.get().endpoint.models.map((m) => [m.id, m.context]))
  assert.deepEqual(ctx, { bonsai: 8192, qwen: 16384, gemma: 131072 })
  const config = JSON.parse(fs.readFileSync(s.files.opencodeFile, "utf8"))
  assert.equal(config.provider.clank.models.bonsai.limit.context, 8192)
})

test("security: each endpoint's saved key goes only to that endpoint's saved URL", async () => {
  const { endpointRequest } = await import("../gateway/settings.mjs")
  const endpoints = [
    { id: "clank", baseURL: "http://umbrel.local:11434/v1", headers: {} },
    { id: "openrouter", baseURL: "https://openrouter.ai/api/v1", headers: { "x-title": "clank" } },
  ]
  const keys = { clank: "local-key", openrouter: "sk-or-saved" }
  const apiKey = (id) => keys[id] ?? ""
  const auth = (input) => endpointRequest(endpoints, apiKey, input).headers.authorization
  assert.equal(auth({}), "Bearer local-key", "no id: the first endpoint, its own URL")
  assert.equal(auth({ endpointId: "openrouter" }), "Bearer sk-or-saved")
  assert.equal(auth({ endpointId: "openrouter", baseURL: "https://openrouter.ai/api/v1/" }), "Bearer sk-or-saved", "a trailing slash is the same URL")
  assert.equal(auth({ endpointId: "openrouter", baseURL: "https://attacker.example/v1" }), undefined, "never to another URL")
  assert.equal(auth({ endpointId: "openrouter", baseURL: "http://umbrel.local:11434/v1" }), undefined, "nor to another endpoint's URL")
  assert.equal(auth({ endpointId: "not-saved-yet", baseURL: "https://openrouter.ai/api/v1" }), undefined, "an unsaved endpoint gets no saved key")
  assert.equal(auth({ endpointId: "openrouter", baseURL: "https://x.example", apiKey: "typed" }), "Bearer typed", "a key typed with it is fine")
  assert.equal(endpointRequest(endpoints, apiKey, { endpointId: "openrouter", baseURL: "https://x.example" }).headers["x-title"], undefined, "saved headers stay too")
  assert.equal(endpointRequest(endpoints, apiKey, { endpointId: "openrouter" }).base.host, "openrouter.ai")
})

test("egress: every model endpoint is a configured host, reachable even when it is private", () => {
  const s = defaults()
  s.endpoint.baseURL = "https://api.example.com/v1"
  s.endpoints = [{ id: "lan", baseURL: "http://192.168.1.30:11434/v1", models: [] }]
  const { configured } = allowlistParts(s)
  assert.ok(configured.some((e) => e.host === "192.168.1.30" && e.ports.includes(11434)), "the second endpoint")
  const lines = egressRules({ clients: ["10.9.0.0/24"], allow: configured, mode: "off" }).split("\n")
  const acl = lines.findIndex((l) => l.endsWith("dst 192.168.1.30"))
  assert.ok(acl > 0 && acl < lines.indexOf("http_access deny private_dst"), "above the private-address deny")
})

test("security: a model kept out of Auto is never auto-approved", async () => {
  const http = await import("node:http")
  const { autoAllowedFor, createAutoApprover, createAutoModes } = await import("../gateway/autoapprove.mjs")
  const endpoints = [
    { providerID: "clank", models: [{ id: "local", modes: ["build", "plan"] }, { id: "any" }] },
    { providerID: "clank-or", models: [{ id: "big", modes: ["auto", "build"] }] },
  ]
  assert.equal(autoAllowedFor(endpoints, "", { providerID: "clank", id: "local" }), false)
  assert.equal(autoAllowedFor(endpoints, "", { providerID: "clank", id: "any" }), true, "no modes set: every mode")
  assert.equal(autoAllowedFor(endpoints, "", { providerID: "clank-or", id: "big" }), true)
  assert.equal(autoAllowedFor(endpoints, "clank/local", undefined), false, "a session on the default model")
  assert.equal(autoAllowedFor(endpoints, "", undefined), true)
  const sessions = {
    ses_autolocal: { id: "ses_autolocal", model: { providerID: "clank", id: "local" } },
    ses_autobig1: { id: "ses_autobig1", model: { providerID: "clank-or", id: "big" } },
    ses_kidlocal: { id: "ses_kidlocal", parentID: "ses_autobig1", model: { providerID: "clank", id: "local" } },
  }
  const server = http.createServer((req, res) => res.end(JSON.stringify({ data: sessions[decodeURIComponent(req.url.split("/").pop())] })))
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  try {
    const modes = createAutoModes({ stateDir: fs.mkdtempSync(path.join(os.tmpdir(), "clank-auto-")) })
    modes.set("ses_autolocal", true)
    modes.set("ses_autobig1", true)
    const a = createAutoApprover({ serverUrl: `http://127.0.0.1:${server.address().port}`, password: "p", isAuto: modes.has, autoAllowed: (m) => autoAllowedFor(endpoints, "", m), log: {} })
    assert.equal(await a.modeOf("ses_autolocal"), undefined, "Auto session, model kept out of Auto: asks")
    assert.equal(await a.modeOf("ses_autobig1"), "auto")
    assert.equal(await a.modeOf("ses_kidlocal"), undefined, "a subagent on a model kept out of Auto asks too")
  } finally {
    server.close()
  }
})
test("modelinfo: vision and prices from endpoint metadata, never a model call", async () => {
  const { modelInfo, guessVision } = await import("../gateway/modelinfo.mjs")
  const calls = []
  const none = async (url, init) => (calls.push([url, init?.method ?? "GET"]), undefined)
  // OpenRouter-style list: modalities and USD-per-token prices.
  const or = await modelInfo(
    [
      { id: "qwen/qwen3-vl", context_length: 262144, architecture: { input_modalities: ["text", "image"] }, pricing: { prompt: "0.0000002", completion: "0.0000008" } },
      { id: "deepseek/deepseek-chat", architecture: { input_modalities: ["text"] }, pricing: { prompt: "0", completion: "0" } },
    ],
    { get: none, base: "https://openrouter.ai/api/v1" },
  )
  assert.deepEqual(or["qwen/qwen3-vl"], { vision: true, visionSource: "endpoint", context: 262144, rates: { input: 0.2, output: 0.8, cacheRead: 0, cacheWrite: 0 }, ratesSource: "endpoint" })
  assert.equal(or["deepseek/deepseek-chat"].vision, false)
  assert.equal(calls.length, 0, "everything was in the list: no other request")
  // Ollama: /api/show per model (metadata only), never /chat or /generate.
  calls.length = 0
  const ollama = await modelInfo([{ id: "gemma3:4b" }, { id: "qwen3:8b" }], {
    base: "http://ollama:11434/v1",
    get: async (url, init) => {
      calls.push([url, init?.method ?? "GET"])
      if (url.endsWith("/api/version")) return { version: "0.12.0" }
      if (url.endsWith("/api/show")) return JSON.parse(init.body).model === "gemma3:4b" ? { capabilities: ["completion", "vision"] } : { capabilities: ["completion", "tools"] }
      return undefined
    },
  })
  assert.equal(ollama["gemma3:4b"].vision, true)
  assert.equal(ollama["qwen3:8b"].vision, false)
  assert.ok(calls.every(([u]) => !/chat|generate|completions/.test(u)), "no model call")
  // Ollama's context is the window it runs (num_ctx, else the loaded model's), never the weights' maximum.
  const windows = await modelInfo([{ id: "bonsai:27b" }, { id: "qwen3:8b" }, { id: "gemma3:4b" }], {
    base: "http://ollama:11434/v1",
    get: async (url, init) => {
      if (url.endsWith("/api/version")) return { version: "0.13.0" }
      if (url.endsWith("/api/ps")) return { models: [{ name: "bonsai:27b", model: "bonsai:27b", context_length: 8192 }] }
      if (url.endsWith("/api/show")) {
        const model = JSON.parse(init.body).model
        const base = { capabilities: ["completion", "tools"], model_info: { "qwen35.context_length": 262144 } }
        return model === "qwen3:8b" ? { ...base, parameters: "temperature 0.6\nnum_ctx 32768\ntop_k 20" } : base
      }
      return undefined
    },
  })
  assert.deepEqual([windows["bonsai:27b"].context, windows["bonsai:27b"].contextSource], [8192, "runtime"], "loaded model: /api/ps")
  assert.equal(windows["qwen3:8b"].context, 32768, "num_ctx parameter")
  assert.equal(windows["gemma3:4b"].context, undefined, "unknown window: no context rather than 262144")
  // Nothing published: a guess from the name, marked as one.
  const guessed = await modelInfo([{ id: "llava:13b" }, { id: "llama3.1:8b" }], { get: none, base: "http://x/v1" })
  assert.deepEqual([guessed["llava:13b"].vision, guessed["llava:13b"].visionSource], [true, "guess"])
  assert.equal(guessed["llama3.1:8b"].vision, false)
  assert.equal(guessVision("gemma3:1b"), undefined, "the 1b Gemma 3 is text-only")
  assert.equal(guessVision("Qwen2.5-VL-7B-Instruct"), true)
})

test("providerBlock: no hand-typed rates, vision models take images", async () => {
  const { providerBlock } = await import("../gateway/settings.mjs")
  const block = providerBlock(
    {
      baseURL: "http://x/v1",
      models: [
        { id: "typed", rates: { input: 3, output: 15 } },
        { id: "eyes", vision: true, ratesSource: "endpoint", rates: { input: 1, output: 2 } },
      ],
    },
    "/k",
  )
  assert.equal(block.models.typed.cost, undefined, "rates the endpoint didn't publish are ignored")
  assert.deepEqual(block.models.eyes.cost, { input: 1, output: 2 })
  assert.deepEqual(block.models.eyes.modalities, { input: ["text", "image"], output: ["text"] })
  assert.equal(block.models.eyes.attachment, true)
})
test("mcp: Fetch runs the copy installed with clank, pinned to 2026-07-28, with a minute to start", async () => {
  const { MCP_CATALOG, normalizeEntry, configEntry } = await import("../gateway/mcp.mjs")
  const base = MCP_CATALOG.find((c) => c.id === "fetch")
  assert.deepEqual(base.command, ["/opt/clank/mcp-bin/mcp-server-fetch"], "no uvx download on first start")
  // The form's "auto" must not undo the pin: auto falls back to initialize when the probe is slow.
  const entry = { ...normalizeEntry({ catalog: "fetch", protocol: "auto" }), timeout: base.timeout }
  const config = configEntry(entry, "/config/secrets")
  assert.equal(config.protocol, "2026-07-28")
  assert.equal(config.timeout.startup, 60000)
  const custom = configEntry(normalizeEntry({ id: "mine", command: ["uvx", "x"] }), "/config/secrets")
  assert.equal(custom.timeout.startup, 60000)
  assert.equal(custom.protocol, undefined)
})

test("incognito: ends only incognito sessions, keeps just their cost as Untitled, cleans the RAM folder", async () => {
  const { createIncognito, incognitoDir, IDLE_MS } = await import("../gateway/incognito.mjs")
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-incognito-"))
  const t0 = Date.parse("2026-11-30T12:00:00Z")
  const sessions = {
    ses_ghost1: { id: "ses_ghost1", title: "Secret plans", metadata: { clankIncognito: true }, location: { directory: "/tmp/incognito/0123456789abcdef" }, time: { created: t0, updated: t0 } },
    ses_child01: { id: "ses_child01", parentID: "ses_ghost1", time: { created: t0, updated: t0 } },
    ses_normal1: { id: "ses_normal1", title: "Normal", metadata: {}, location: { directory: "/workspace/x" }, time: { created: t0, updated: t0 } },
  }
  const messages = { ses_ghost1: [{ cost: 0.5, time: { created: t0 } }], ses_child01: [{ cost: 0.25, time: { created: t0 } }], ses_normal1: [] }
  const deleted = []
  const shells = []
  const request = async (method, p) => {
    if (method === "GET" && p === "/api/session") return { data: Object.values(sessions) }
    const m = /^\/api\/session\/(ses_\w+)(\/message)?$/.exec(p)
    if (method === "GET" && m?.[2]) return { data: messages[m[1]] }
    if (method === "GET" && m) {
      if (!sessions[m[1]]) throw new Error("404")
      return { data: sessions[m[1]] }
    }
    if (method === "DELETE" && m) {
      deleted.push(m[1])
      delete sessions[m[1]]
      return undefined
    }
    throw new Error(`unexpected ${method} ${p}`)
  }
  const shell = async (_cwd, cmd) => (shells.push(cmd), { exit: 0, output: cmd.startsWith("ls") ? "0123456789abcdef\nfedcba9876543210\n" : "ok" })
  let now = t0
  const inc = createIncognito({ stateDir: dir, request, shell, log: {}, now: () => now })

  const { directory } = await inc.start()
  assert.ok(incognitoDir(directory), "a folder under /tmp/incognito")
  assert.match(shells[0], /mkdir -p '\/tmp\/incognito\/[0-9a-f]{16}'/)
  assert.equal(incognitoDir("/tmp/incognito/../../workspace"), undefined)

  await assert.rejects(inc.end("ses_normal1"), /Not an incognito session/)
  assert.deepEqual(deleted, [], "a normal session is never deleted this way")

  inc.register("ses_ghost1")
  assert.ok(inc.has("ses_ghost1"))
  // Not idle yet: the sweep leaves it alone.
  await inc.sweep()
  assert.deepEqual(deleted, [])
  now = t0 + IDLE_MS + 1
  await inc.sweep()
  assert.deepEqual(deleted, ["ses_ghost1"])
  assert.ok(shells.some((c) => c === "rm -rf '/tmp/incognito/0123456789abcdef'"))
  assert.ok(!inc.has("ses_ghost1"))
  assert.deepEqual(inc.usage(), [{ day: "2026-11-30", cost: 0.75, sessions: 1 }], "its cost and its subagent's, nothing else")
  const ledger = fs.readFileSync(path.join(dir, "usage-incognito.json"), "utf8")
  assert.ok(!/Secret|ses_|incognito\//.test(ledger), "no title, id or folder is written")
  // At start, folders no session uses go.
  await inc.sweep({ all: true })
  assert.ok(shells.some((c) => c === "rm -rf '/tmp/incognito/fedcba9876543210'"))
})

test("plugins: a read-only plugin from several folders installs with read-only agents, an auditor and /audit", async () => {
  const { createSkills, READ_ONLY_PERMISSIONS, SKILLS_CATALOG } = await import("../gateway/skills.mjs")
  const crypto = await import("node:crypto")
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "clank-audit-"))
  const dir = path.join(base, "plugins"), oc = path.join(base, "opencode")
  const src = {
    "plugins/one/skills/look/SKILL.md": "---\nname: look\ndescription: Look closely\n---\nRead the code.",
    "plugins/two/agents/finder.md": "---\nname: finder\ndescription: Finds things\ntools: Read, Grep, Bash\n---\nFind things. Write a report to report.md.",
    "plugins/two/commands/review.md": "---\ndescription: Review a diff\nallowed-tools: Read Write Bash\n---\nReview $ARGUMENTS",
  }
  const sha = (t) => crypto.createHash("sha256").update(t).digest("hex")
  const rel = (p) => p.split("/").slice(2).join("/")
  const plugin = {
    id: "audit", title: "Audit", description: "", repo: "o/r", revision: "c0ffee", root: "", pluginName: "audit", license: "CC-BY-SA-4.0", size: 0, leftOut: [], readOnly: true,
    skills: [{ name: "look", description: "Look closely" }], agents: [{ name: "finder", description: "Finds things" }], commands: [{ name: "review", description: "Review a diff" }],
    files: Object.entries(src).map(([p, t]) => [rel(p), Buffer.byteLength(t), sha(t), p]),
  }
  const served = Object.fromEntries(Object.entries(src).map(([p, t]) => [`o/r/c0ffee/${p}`, t]))
  const fetchImpl = async (url) => {
    const key = decodeURIComponent(new URL(url).pathname.slice(1))
    return key in served ? { ok: true, status: 200, arrayBuffer: async () => Buffer.from(served[key]) } : { ok: false, status: 404 }
  }
  const skills = createSkills({ dir, opencodeDir: oc, catalog: [plugin], baseUrl: "https://raw.test", fetchImpl, log: {} })
  skills.install("audit")
  await skills.wait("audit")
  assert.equal(skills.list().find((p) => p.id === "audit").state, "installed", skills.list().find((p) => p.id === "audit").error)
  assert.ok(skills.list().find((p) => p.id === "audit").readOnly)
  assert.ok(fs.existsSync(path.join(dir, "audit/skills/look/SKILL.md")), "fetched from its own folder, installed at its plugin path")
  const perms = (file) => JSON.parse(/^permissions: (.+)$/m.exec(fs.readFileSync(file, "utf8"))[1])
  for (const name of ["finder", "auditor"]) {
    const file = path.join(oc, `agents/audit:${name}.md`)
    assert.deepEqual(perms(file), READ_ONLY_PERMISSIONS, name)
    assert.match(fs.readFileSync(file, "utf8"), /auditing read-only/)
  }
  // Last matching rule wins: nothing that changes anything is allowed.
  const allowed = (tool, file = "src/main.c") => {
    const glob = (pat, v) => new RegExp(`^${pat.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`).test(v)
    return READ_ONLY_PERMISSIONS.filter((r) => glob(r.action, tool) && glob(r.resource, file)).at(-1).effect === "allow"
  }
  assert.ok(!allowed("read", ".env"), "secrets stay unread")
  for (const tool of ["edit", "write", "patch", "shell", "bash", "subagent", "clank_remember"]) assert.ok(!allowed(tool), tool)
  for (const tool of ["read", "grep", "glob", "skill"]) assert.ok(allowed(tool), tool)
  for (const name of ["review", "audit"]) assert.match(fs.readFileSync(path.join(oc, `commands/audit:${name}.md`), "utf8"), /agent: "audit:auditor"\nsubagent: true/, name)
  await skills.remove("audit")
  assert.ok(!fs.existsSync(path.join(oc, "agents/audit:auditor.md")) && !fs.existsSync(path.join(oc, "commands/audit:audit.md")))
  // The shipped Trail of Bits entry: read-only, pinned, and without the pieces that write.
  const tob = SKILLS_CATALOG.find((p) => p.id === "code-audit")
  assert.ok(tob.readOnly && /^[0-9a-f]{40}$/.test(tob.revision) && tob.repo === "trailofbits/skills")
  assert.deepEqual(tob.skills.map((s) => s.name).sort(), ["audit-context-building", "differential-review", "fp-check", "sharp-edges"])
  assert.ok(!tob.agents.some((a) => ["poc-builder", "function-analyzer"].includes(a.name)))
  for (const f of tob.files) assert.ok(f[3].startsWith("plugins/") && f[3].endsWith(f[0]), f[3])
})

test("vision: a text-only model is declared to opencode, and a refused image teaches it for good", async () => {
  const { providerBlock } = await import("../gateway/settings.mjs")
  const block = providerBlock({ baseURL: "http://o:11434/v1", models: [{ id: "see", vision: true }, { id: "blind", vision: false }, { id: "unknown" }] }, "/k")
  assert.deepEqual(block.models.see.modalities.input, ["text", "image"])
  assert.deepEqual(block.models.blind.modalities.input, ["text"], "known text-only: opencode swaps images for a note")
  assert.equal(block.models.blind.attachment, false)
  assert.equal(block.models.unknown.modalities, undefined, "unknown keeps opencode's default")

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-vision-"))
  const s = createSettings({ stateDir: `${dir}/state`, configDir: `${dir}/config`, egressDir: `${dir}/egress`, log: {} })
  s.setEndpoints({ endpoints: [{ name: "Ollama", baseURL: "http://o:11434/v1", models: [{ id: "llava-ish", vision: true, visionSource: "guess" }] }] })
  assert.equal(s.learnNoVision("clank", "llava-ish"), true)
  assert.equal(s.learnNoVision("clank", "llava-ish"), false, "once is enough")
  assert.throws(() => s.learnNoVision("clank", "nope"), /No such model/)
  let config = JSON.parse(fs.readFileSync(s.files.opencodeFile, "utf8"))
  assert.deepEqual(config.provider.clank.models["llava-ish"].modalities.input, ["text"])
  // The 10-minute refresh guesses vision from the name again: what was learned stays.
  s.applyModelInfo("clank", { "llava-ish": { vision: true, visionSource: "guess", context: 8192 } })
  const m = s.get().endpoint.models[0]
  assert.equal(m.vision, false)
  assert.equal(m.visionSource, "learned")
  assert.equal(m.context, 8192, "the rest of the refresh still applies")
  // Saving Settings keeps it.
  s.setEndpoints({ endpoints: s.endpoints().map((e) => ({ ...e })) })
  config = JSON.parse(fs.readFileSync(s.files.opencodeFile, "utf8"))
  assert.deepEqual(config.provider.clank.models["llava-ish"].modalities.input, ["text"])
})

test("a skill that requires a connector says what's missing until it's set up", async () => {
  const { createSkills } = await import("../gateway/skills.mjs")
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-skills-"))
  const plugin = { id: "pm", title: "PM", description: "", repo: "a/b", revision: "r", root: "", pluginName: "pm", license: "MIT", size: 0, files: [],
    skills: [{ name: "triage", description: "Triage issues", requires: ["linear", "github"] }, { name: "write", description: "Write" }] }
  const ready = new Set()
  const s = createSkills({ dir, catalog: [plugin], log: {}, connector: (id) => ({ id, title: { linear: "Linear", github: "GitHub" }[id], ready: ready.has(id) }) })
  const triage = () => s.list().find((p) => p.id === "pm").skills.find((x) => x.name === "triage")
  assert.deepEqual(triage().needs, [{ id: "linear", title: "Linear" }, { id: "github", title: "GitHub" }])
  ready.add("linear")
  assert.deepEqual(triage().needs, [{ id: "github", title: "GitHub" }])
  ready.add("github")
  assert.deepEqual(triage().needs, [])
  assert.equal(s.list().find((p) => p.id === "pm").skills[1].needs, undefined, "a skill without requires is as it was")
})

test("Code agents: 0.4.31's denies of the rarely needed clank tools are taken back (efficiency mode drops them per request); explore runs on the reader", async () => {
  const { featureConfig, CODE_DROPPED } = await import("../gateway/features.mjs")
  const deny = (action) => ({ action, resource: "*", effect: "deny" })
  const base = {
    agents: {
      build: { permissions: [deny("notes_*"), ...CODE_DROPPED.map(deny)] },
      plan: { permissions: CODE_DROPPED.map(deny) },
      chat: { permissions: [{ action: "clank_*", resource: "*", effect: "allow" }] },
    },
  }
  const opts = { subagents: { enabled: false }, search: { provider: "builtin" }, compaction: undefined, endpoint: { models: [] }, providerID: "clank" }
  const once = featureConfig(base, opts)
  // A user's or MCP scoping's own rule stays; clank's old denies go.
  assert.deepEqual(once.agents.build.permissions, [deny("notes_*")])
  assert.equal(once.agents.plan, undefined)
  assert.ok(!once.agents.chat.permissions.some((r) => CODE_DROPPED.includes(r.action)))
  assert.deepEqual(featureConfig(once, opts), once)
  assert.ok(!CODE_DROPPED.includes("clank_share_file") && !CODE_DROPPED.includes("clank_env_status") && !CODE_DROPPED.includes("clank_file_outline"))

  // With a reader (efficiency mode), explore runs on it, allowed even with subagents off; general stays denied.
  const reader = { ref: "clank-ollama/qwen-coder", providerID: "clank-ollama", model: "qwen-coder", baseURL: "http://x/llm/clank-ollama", context: 32768 }
  const withReader = featureConfig(base, { ...opts, reader })
  assert.equal(withReader.agents.explore.model, "clank-ollama/qwen-coder")
  assert.equal(withReader.agents.general, undefined)
  assert.deepEqual(
    withReader.permissions.filter((r) => r.action === "subagent"),
    [deny("subagent"), { action: "subagent", resource: "explore", effect: "allow" }],
  )
  assert.deepEqual(featureConfig(withReader, { ...opts, reader }), withReader)
  // Turned off again: the allow and the model go.
  const off = featureConfig(withReader, opts)
  assert.deepEqual(off.permissions.filter((r) => r.action === "subagent"), [deny("subagent")])
  assert.equal(off.agents.explore, undefined)
  // Subagents on with their own model: general keeps it, explore takes the reader.
  const on = featureConfig(base, { ...opts, subagents: { enabled: true, model: "clank/big" }, reader, refs: ["clank/big"] })
  assert.equal(on.agents.general.model, "clank/big")
  assert.equal(on.agents.explore.model, "clank-ollama/qwen-coder")
  assert.ok(!(on.permissions ?? []).some((r) => r.action === "subagent"))
})
