// Settings → Tools → Import (gateway/import.mjs): what a Claude Code or Codex settings file becomes.
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { convertRule, createImport, mergeRules, overlaps, parseToml, planImport } from "../gateway/import.mjs"
import { createMcp } from "../gateway/mcp.mjs"

const fixture = (name) => fs.readFileSync(new URL(`./fixtures/import/${name}`, import.meta.url), "utf8")
const reasons = (plan) => Object.fromEntries(plan.skipped.map((s) => [s.name, s.reason]))

test("import: TOML as Codex writes it, and an error for anything else", () => {
  assert.deepEqual(parseToml('a = 1 # x\nb.c = "q\\"\\u0041"\n[t."x.y"]\nl = [\n  1_000, -2.5, # n\n  true,\n]\ni = { k = \'raw\\n\', m = {} }\n[[r]]\nn = 1\n[r.s]\nv = 1\n[[r]]\nn = 2\n[r.s]\nv = 2\n'), {
    a: 1,
    b: { c: 'q"A' },
    t: { "x.y": { l: [1000, -2.5, true], i: { k: "raw\\n", m: {} } } },
    r: [{ n: 1, s: { v: 1 } }, { n: 2, s: { v: 2 } }],
  })
  for (const [bad, line] of [
    ['a = """x"""', 1],
    ["a = 2024-01-01", 1],
    ["\na = 1\na = 2", 3],
    ["[a]\n[a]", 2],
    ["a = { b = 1 }\n[a]\nc = 1", 2],
    ["a = { b = 1 }\na.c = 1", 2],
    ["a = 1 b = 2", 1],
    ["a = [1 2]", 1],
    ['a = "x', 1],
    ['a = "\\q"', 1],
    ["__proto__ = 1", 1],
    ["a = 012", 1],
    ["[a", 1],
    ["=", 1],
  ])
    assert.throws(() => parseToml(bad), new RegExp(`line ${line}:`), bad)
  assert.equal({}.polluted, undefined)
})

test("import: Claude Code servers, with their secrets named but never shown", async () => {
  const plan = planImport(fixture("mcp.json"))
  assert.equal(plan.format, "claude")
  const by = Object.fromEntries(plan.servers.map((s) => [s.id, s.input]))
  assert.deepEqual(Object.keys(by), ["my_github", "windows", "remote", "off"])
  assert.deepEqual(by.my_github.command, ["npx", "-y", "@example/github-mcp"])
  assert.deepEqual(by.my_github.environment, { LOG_LEVEL: "debug", API_URL: "https://api.example.com" })
  assert.deepEqual(by.my_github.secretNames, ["GITHUB_TOKEN", "ACCOUNT", "FROM_SHELL"])
  // An odd value is a secret even when its name doesn't say so; a reference has no value to bring.
  assert.deepEqual(by.my_github.secretValues, { GITHUB_TOKEN: "not-a-real-token-1", ACCOUNT: "jane@example.com" })
  assert.deepEqual(by.windows.command, ["npx", "-y", "@example/tool"])
  assert.deepEqual([by.remote.type, by.remote.secretNames, by.remote.secretValues], ["remote", ["AUTHORIZATION", "X_API_KEY"], { AUTHORIZATION: "Bearer not-a-real-token-2" }])
  assert.equal(by.off.enabled, false)
  const why = reasons(plan)
  assert.match(why.files, /path on your computer/)
  assert.match(why.leaky, /secret in it/)
  assert.match(why.leakyurl, /secret in it/)
  assert.match(why.old, /SSE/)
  assert.match(why.box, /docker/)
  assert.match(why.helper, /headersHelper/)
  assert.match(why.here, /your own computer/)
  assert.match(why["My GitHub"], /already added/)
  assert.ok(!JSON.stringify(plan.skipped).includes("not-a-real"), "a reason never quotes a secret")
})

test("import: Codex servers and settings", () => {
  const plan = planImport(fixture("config.toml"))
  assert.equal(plan.format, "codex")
  const by = Object.fromEntries(plan.servers.map((s) => [s.id, s]))
  assert.deepEqual(Object.keys(by), ["docs", "figma"])
  assert.deepEqual(by.docs.rules, [{ action: "docs_delete", resource: "*", effect: "deny" }])
  assert.deepEqual(by.docs.input.secretNames, ["DOCS_KEY", "OTHER_KEY"])
  assert.deepEqual([by.figma.input.secretNames, by.figma.input.secretValues], [["AUTHORIZATION"], {}])
  const why = reasons(plan)
  assert.match(why.limited, /limits which tools/)
  assert.match(why.folder, /folder on your computer/)
  assert.match(why.approval_policy, /own modes/)
  assert.match(why.sandbox_mode, /container is the sandbox/)
  assert.equal(why.model, "not imported")
})

test("import: a rule becomes one that means the same, or is skipped", () => {
  const to = (rule, effect = "deny") => convertRule(rule, effect).map((r) => `${r.action} ${r.resource}`)
  assert.deepEqual(to("Bash"), ["shell *"])
  assert.deepEqual(to("Bash(npm run test:*)"), ["shell npm run test *"])
  assert.deepEqual(to("Bash(git push *)"), ["shell git push *"])
  assert.deepEqual(to("Read(./.env)"), ["read .env", "read .env/*"])
  assert.deepEqual(to("Read(./.env.*)"), ["read .env.*"])
  assert.deepEqual(to("Read(./secrets/**)"), ["read secrets/*"])
  assert.deepEqual(to("Read(.env)"), ["read .env", "read .env/*", "read */.env", "read */.env/*"])
  assert.deepEqual(to("Edit(**/*.pem)"), ["edit *.pem", "edit *.pem/*"])
  assert.deepEqual(to("Edit(/docs/**)"), ["edit docs/*"])
  assert.deepEqual(to("WebFetch(domain:example.com)", "allow"), ["webfetch https://example.com", "webfetch https://example.com/*"])
  assert.deepEqual(to("mcp__my-hub__create_issue"), ["my_hub_create_issue *"])
  assert.deepEqual(to("Skill(deploy)"), ["skill deploy"])
  for (const rule of ["Read(~/.ssh/**)", "Read(//etc/passwd)", "Edit(src/*.ts)", "Edit(src/**/x.ts)", "Edit(a?b)", "Bash(ls ?)", "Write(a)", "Task(x)", "WebFetch(domain:*.example.com)", "WebFetch(domain:example.com)", "mcp__github", "mcp__github__*", "Bash(", ""])
    assert.throws(() => convertRule(rule, "deny"), undefined, rule)
})

test("import: a rule never loosens one that is there", () => {
  assert.ok(overlaps("git *", "git push *"))
  assert.ok(overlaps("git push", "git push *"))
  assert.ok(overlaps("*.env", "config/*"))
  assert.ok(!overlaps("git push *", "npm *"))
  assert.ok(!overlaps("git pushy", "git push *"))
  const config = { permission: { bash: { "git push *": "ask" } }, permissions: [{ action: "webfetch", resource: "*", effect: "deny" }], agents: { build: { permissions: [{ action: "edit", resource: "db/*", effect: "deny" }] } } }
  const plan = planImport(fixture("settings.json"), { config })
  assert.deepEqual(plan.rules.map((r) => r.from), ["allow Bash(npm run test:*)", "ask Bash(git push:*)", "ask Edit(infra/**)", "deny Read(./.env)", "deny Bash(curl:*)"])
  assert.match(plan.rules[3].note, /Search/)
  const why = reasons(plan)
  assert.match(why["allow Bash(git *)"], /stricter rule stays in place: ask shell git push \*/)
  assert.match(why["allow Edit"], /deny edit db/)
  assert.match(why["ask WebFetch"], /deny webfetch/)
  assert.match(why["allow Read"], /ask read \*\.env/)
  assert.match(why.defaultMode, /own modes/)
  assert.equal(why.env, "not imported")
  assert.equal(why.hooks, "not imported")
  assert.ok(!JSON.stringify(plan).includes("not-a-real"))
})

test("import: rules land where they can't loosen Plan or Chat, once", () => {
  const rules = [
    { action: "shell", resource: "curl *", effect: "deny" },
    { action: "edit", resource: "infra/*", effect: "ask" },
    { action: "shell", resource: "git push *", effect: "ask" },
    { action: "shell", resource: "npm test", effect: "allow" },
  ]
  const [deny, askEdit, askShell, allow] = rules
  const mine = { action: "shell", resource: "*", effect: "allow" }
  const config = { model: "x", permissions: [mine], agents: { plan: { model: "y" }, own: { permissions: [mine] } } }
  const next = mergeRules(config, rules)
  assert.deepEqual(next.permissions, [mine, askShell, deny])
  assert.deepEqual(next.agents.build.permissions, [allow, askEdit, askShell, deny])
  assert.deepEqual(next.agents.general.permissions, [askEdit, deny])
  assert.deepEqual(next.agents.plan, { model: "y" })
  for (const id of ["chat", "chat_offline"]) assert.deepEqual(next.agents[id].permissions, [deny])
  assert.deepEqual(next.agents.own.permissions, [mine, deny])
  assert.equal(next.model, "x")
  assert.deepEqual(mergeRules(next, rules), next)
  assert.deepEqual(config.permissions, [mine])
})

test("import: preview writes nothing, saving writes once, secrets go where the agent can't read", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-import-"))
  for (const d of ["state", "secrets", "config/opencode"]) fs.mkdirSync(path.join(dir, d), { recursive: true })
  const file = path.join(dir, "config/opencode/opencode.json")
  fs.writeFileSync(file, "{}\n")
  let all = {}
  let reloads = 0
  const settings = {
    get: () => ({ mcp: all }),
    setMcp: (next) => (all = next),
    setMcpHosts() {},
    readOpencodeConfig: () => fs.readFileSync(file, "utf8"),
    writeOpencodeConfig: (text) => fs.writeFileSync(file, text),
  }
  const mcp = createMcp({ settings, configDir: path.join(dir, "config"), stateDir: path.join(dir, "state"), sandboxUrl: "http://gateway:8090", mcpHostUrl: "http://mcp:9000", mcpSecretsDir: path.join(dir, "secrets"), request: async () => ({ data: [] }), reload: async () => void reloads++, log: {} })
  const importer = createImport({ settings, mcp })
  const text = fixture("mcp.json")

  const shown = importer.preview({ text })
  assert.equal(fs.readFileSync(file, "utf8"), "{}\n")
  assert.deepEqual([all, reloads], [{}, 0])
  assert.ok(!JSON.stringify(shown).includes("not-a-real") && !JSON.stringify(shown).includes("jane@"), "the preview has no secret values")
  assert.deepEqual(shown.servers[0].secrets.map((s) => s.hasValue), [true, true, false])

  await assert.rejects(importer.save({ text, servers: ["my_github", "nope"] }), /changed since the preview/)
  await assert.rejects(importer.save({ text, servers: [] }), /Nothing is picked/)
  assert.deepEqual([all, reloads], [{}, 0])

  const done = await importer.save({ text, servers: ["my_github", "remote"] })
  assert.deepEqual([done.added, reloads], [["my_github", "remote"], 1])
  assert.equal(fs.readFileSync(path.join(dir, "secrets/my_github/GITHUB_TOKEN"), "utf8").trim(), "not-a-real-token-1")
  assert.equal(fs.readFileSync(path.join(dir, "state/secrets/mcp-remote-AUTHORIZATION"), "utf8").trim(), "Bearer not-a-real-token-2")
  const agentReads = fs.readdirSync(path.join(dir, "config"), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => fs.readFileSync(path.join(e.parentPath, e.name), "utf8")).join("\n")
  assert.ok(!agentReads.includes("not-a-real") && !agentReads.includes("jane@"), "nothing the agent can read has them")

  const again = importer.preview({ text })
  assert.match(reasons(again)["my-github"], /already added/)
  await importer.save({ text: fixture("settings.json"), rules: true })
  const config = JSON.parse(fs.readFileSync(file, "utf8"))
  assert.ok(config.permissions.some((r) => r.resource === "curl *" && r.effect === "deny"))
  assert.ok(config.mcp.servers.my_github, "the servers are still there")

  for (const bad of ["", "{", "[1]", "{}", "hello"]) assert.throws(() => importer.preview({ text: bad }), bad)
  assert.throws(() => importer.preview({ text: '{"a": "not-a-real-token" oops' }), (e) => !e.message.includes("not-a-real"))
})
