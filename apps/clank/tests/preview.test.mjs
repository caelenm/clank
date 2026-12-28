// The Preview tab: what a project can start (server/clank-preview.mjs), the gateway's checks around
// it (gateway/preview.mjs), and which actions reach the browser (gateway/browser.mjs).
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { choosePort, configsFor, parseListeners } from "../server/clank-preview.mjs"
import { cleanStatus, createPreview, previewDir } from "../gateway/preview.mjs"
import { addressUrl, consoleLine, inputCommand, viewportOf } from "../gateway/browser.mjs"

function project(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-preview-"))
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    fs.writeFileSync(path.join(dir, name), typeof body === "string" ? body : JSON.stringify(body))
  }
  return dir
}
const found = (files) => configsFor(project(files)).configs

test("launch.json: Claude Code's file, and only commands inside the project", () => {
  const dir = project({ ".claude/launch.json": { version: "0.0.1", configurations: [
    { name: "web", runtimeExecutable: "npm", runtimeArgs: ["run", "dev", "--", "--title", "a b"], port: 5173, cwd: "${workspaceFolder}/web", env: { A: 1, "B-B": "x" } },
    { name: "api", program: "server.js" },
    { name: "out", runtimeExecutable: "x", cwd: "../.." },
    { runtimeExecutable: "x" },
  ] }, "package.json": { scripts: { dev: "vite" } } })
  const { configs, warning } = configsFor(dir)
  assert.deepEqual(configs.map((c) => [c.name, c.command, path.relative(dir, c.cwd), c.port]), [["web", "npm run dev -- --title 'a b'", "web", 5173], ["api", "node server.js", "", undefined]])
  assert.deepEqual(configs[0].env, { A: "1" })
  assert.match(warning, /skipped out, an entry without a name/)
  assert.match(configsFor(project({ ".claude/launch.json": "{" })).warning, /isn't valid JSON/)
})

test("detection: scripts, packages in a monorepo, and the install each still needs", () => {
  const [dev, start] = found({ "package.json": { scripts: { dev: "vite", start: "node .", test: "x" }, dependencies: { vite: "1" } }, "package-lock.json": "{}" })
  assert.deepEqual([dev.command, dev.install.command, start.name], ["npm run dev", "npm ci --no-audit --no-fund", "start"])
  assert.equal(found({ "package.json": { scripts: { dev: "node ." } } })[0].install, undefined, "no dependencies, nothing to install")
  const dir = project({ "package.json": { workspaces: ["apps/*"] }, "pnpm-lock.yaml": "", "apps/web/package.json": { scripts: { dev: "next dev" }, dependencies: { next: "1" } }, "node_modules/x/package.json": { scripts: { dev: "no" } } })
  assert.deepEqual(configsFor(dir).configs.map((c) => [c.name, c.install]), [[path.join("apps", "web") + ": dev", undefined]])
  fs.rmSync(path.join(dir, "node_modules"), { recursive: true })
  assert.deepEqual(configsFor(dir).configs[0].install, { command: "npx --yes pnpm install --frozen-lockfile", cwd: dir })
})

test("detection: Python, Java, Go and a plain page", () => {
  const [flask] = found({ "app.py": "from flask import Flask\napplication = Flask(__name__)", "requirements.txt": "flask" })
  assert.deepEqual([flask.command, flask.port, flask.install.command], [".venv/bin/flask --app app:application run --debug --port 5000", 5000, "uv venv -q && uv pip install -r requirements.txt"])
  assert.equal(found({ "main.py": "app: FastAPI = FastAPI()", "uv.lock": "" })[0].command, "uv run uvicorn main:app --reload --port 8000")
  assert.match(found({ "manage.py": "" })[0].command, /^python3 manage.py runserver/)
  assert.deepEqual(found({ gradlew: "", "build.gradle": "id 'org.springframework.boot'" })[0].needs, ["java-21"])
  assert.equal(found({ "go.mod": "module x", "main.go": "http.ListenAndServe(a, b)" })[0].command, "go run .")
  assert.equal(found({ "index.html": "<p>" })[0].name, "static")
  assert.deepEqual(found({ "README.md": "" }), [])
})

test("ports: read from /proc, the configured one first, then the one the log names", () => {
  const tcp = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 111 1
   1: 0100007F:0BB8 0100007F:1435 01 00000000:00000000 00:00000000 00000000  1000        0 222 1
   0: 00000000000000000000000001000000:0BB8 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 333 1`
  assert.deepEqual([...parseListeners(tcp)], [["111", 5173], ["333", 3000]])
  assert.equal(choosePort([3000, 5173], { expected: 5173 }), 5173)
  assert.equal(choosePort([3000, 5173], { log: "api on http://localhost:9999, Local: http://localhost:5173/" }), 5173)
  assert.equal(choosePort([3000, 5173]), 3000)
  assert.equal(choosePort([]), undefined)
})

test("a server from start to stop", { skip: process.platform !== "linux" && "needs /proc" }, async () => {
  const run = fs.mkdtempSync(path.join(os.tmpdir(), "clank-run-"))
  const cli = (command, arg) => JSON.parse(spawnSync(process.execPath, [fileURLToPath(new URL("../server/clank-preview.mjs", import.meta.url)), command, JSON.stringify(arg)], { encoding: "utf8", env: { ...process.env, CLANK_PREVIEW_DIR: run } }).stdout.trim().split("\n").at(-1))
  const dir = project({ "package.json": { scripts: { dev: "node s.js" } }, "s.js": "require('http').createServer((q, r) => r.end('hi')).listen(0, '127.0.0.1', function () { console.log('\\x1b[32mup\\x1b[0m on ' + this.address().port) })" })
  const until = async (test) => {
    for (let i = 0; i < 60; i++) {
      const s = cli("status", { dir }).servers[0]
      if (test(s)) return s
      await new Promise((r) => setTimeout(r, 250))
    }
    assert.fail(JSON.stringify(cli("status", { dir })))
  }
  const { server } = cli("start", { dir })
  const s = await until((x) => x.status === "ready")
  assert.equal(await (await fetch(s.url)).text(), "hi")
  assert.match(cli("logs", { id: s.id }).log, new RegExp(`^up on ${s.port}$`, "m"), "its output, without colours")
  assert.equal(cli("start", { dir }).server.id, server.id, "started twice is one server")
  assert.deepEqual(cli("stop", { id: s.id }), { stopped: s.id })
  await assert.rejects(fetch(s.url))
  assert.deepEqual(cli("status", { dir }).servers, [])
  cli("start", { dir, command: "echo broken; exit 3" })
  assert.equal((await until((x) => x.status === "exited")).exit, 3)
  // A deleted project takes its server along.
  const again = cli("start", { dir }).server
  const url = (await until(() => cli("logs", { id: again.id }).server.status === "ready"), cli("logs", { id: again.id }).server.url)
  fs.rmSync(dir, { recursive: true })
  await new Promise((r) => setTimeout(r, 4500))
  await assert.rejects(fetch(url))
})

test("folders: repos, session worktrees and incognito, nothing else", () => {
  for (const ok of ["/workspace/me/app", "/workspace/.worktrees/me/app/fix", "/tmp/incognito/ab-1"]) assert.equal(previewDir("/workspace", ok), ok)
  for (const bad of ["/workspace", "/workspace/.worktrees", "/workspace/.chats/files", "/workspace/a/../../etc", "/etc", "/tmp/incognito/../x", "/workspace/me/.git", undefined]) assert.throws(() => previewDir("/workspace", bad), /Not a project folder/, String(bad))
})

test("the sandbox's answers are cleaned", () => {
  const s = cleanStatus({ configs: [{ name: "a", command: "b", port: "1", needs: ["java-21", "evil"] }, { name: 1 }], servers: [{ id: "../x" }, { id: "0123abcd", status: "?", port: 80, url: "javascript:1", ports: [80, "x"] }] }, new Map([["java-21", {}]]))
  assert.deepEqual(s.configs, [{ name: "a", command: "b", source: "", port: undefined, install: undefined, needs: ["java-21"] }])
  assert.equal(s.servers.length, 1)
  assert.deepEqual([s.servers[0].status, s.servers[0].url, s.servers[0].ports], ["exited", "http://localhost:80/", [80]])
})

test("the gateway: quotes what it passes on, and installs only what is missing", async () => {
  const ran = []
  const installs = []
  const packs = { catalog: new Map([["chromium", {}], ["java-21", {}]]), view: () => ({ packs: [{ id: "chromium", size: "1 MB", installed: null }, { id: "java-21", installed: { version: "1" } }] }), install: (id, o) => installs.push([id, o.also]) }
  const preview = createPreview({ workspace: "/workspace", packs, registries: () => [], agentTool: () => false, shell: async (cwd, command) => (ran.push(command), { exit: 0, output: 'npm noise\n{"server":{"id":"0123abcd","status":"starting"}}\n' }) })
  assert.equal((await preview.start({ dir: "/workspace/a/b", command: "echo 'x' $(id)" })).server.id, "0123abcd")
  assert.equal(ran[0], `/usr/local/bin/clank-preview start '{"dir":"/workspace/a/b","command":"echo '\\''x'\\'' $(id)"}'`)
  preview.setup(["java-21", "nope"])
  assert.deepEqual(installs, [["chromium", []]])
  await assert.rejects(preview.stop({ id: "x; rm" }), /No such server/)
  const failing = createPreview({ workspace: "/workspace", packs, registries: () => [], agentTool: () => false, shell: async () => ({ exit: 1, output: '{"error":"Port 1 is in use"}' }) })
  await assert.rejects(failing.start({ dir: "/workspace/a/b", name: "dev" }), /Port 1 is in use/)
})

test("stopping a server that is gone is done, not an error; one that never got to run has ended", { skip: process.platform === "win32" }, () => {
  const run = fs.mkdtempSync(path.join(os.tmpdir(), "clank-preview-run-"))
  const dir = project({ "index.html": "x" })
  const cli = (command, arg) => JSON.parse(spawnSync(process.execPath, [fileURLToPath(new URL("../server/clank-preview.mjs", import.meta.url)), command, JSON.stringify(arg)], { encoding: "utf8", env: { ...process.env, CLANK_PREVIEW_DIR: run } }).stdout)
  const state = (id, ago) => fs.writeFileSync(path.join(run, `${id}.json`), JSON.stringify({ id, dir, name: "static", base: "x", command: "x", status: "starting", started: Date.now() - ago }))
  // The container restarted: the page still shows a server the list no longer has.
  assert.deepEqual(cli("stop", { id: "0123abcd" }), { stopped: "0123abcd" })
  state("aaaaaaaa", 60_000)
  state("bbbbbbbb", 1_000)
  assert.deepEqual(cli("status", { dir }).servers.map((s) => [s.id, s.status]).sort(), [["aaaaaaaa", "exited"], ["bbbbbbbb", "starting"]])
  assert.deepEqual(cli("stop", { id: "aaaaaaaa" }), { stopped: "aaaaaaaa" })
  assert.deepEqual(cli("status", { dir }).servers.map((s) => s.id), ["bbbbbbbb"])
})

test("addresses: ports and paths are the project's, and only web pages open", () => {
  assert.equal(addressUrl("5173"), "http://localhost:5173/")
  assert.equal(addressUrl(":3000/a?b"), "http://localhost:3000/a?b")
  assert.equal(addressUrl("localhost:3000"), "http://localhost:3000/")
  assert.equal(addressUrl("/login", "http://localhost:3000/x"), "http://localhost:3000/login")
  assert.equal(addressUrl("example.com/a"), "https://example.com/a")
  for (const bad of ["file:///etc/passwd", "javascript:alert(1)", "chrome://version", "", "/x"]) assert.throws(() => addressUrl(bad), undefined, bad)
})

test("actions: only the known ones, in bounds", () => {
  assert.deepEqual(inputCommand({ t: "mouse", type: "down", x: 1, y: -5, button: "left", buttons: 1, clicks: 9 }), ["Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 0, button: "left", buttons: 1, clickCount: 3, modifiers: 0 }])
  assert.equal(inputCommand({ t: "key", type: "down", key: "a", code: "KeyA", keyCode: 65, mods: 0, text: "a" })[1].type, "keyDown")
  assert.equal(inputCommand({ t: "key", type: "down", key: "Tab", keyCode: 9 })[1].type, "rawKeyDown")
  assert.equal(inputCommand({ t: "Runtime.evaluate", expression: "1" }), undefined)
  for (const bad of [{ t: "mouse", type: "down", x: "1);alert(1", y: 1 }, { t: "mouse", type: "toString", x: 1, y: 1 }, { t: "mouse", type: "up", x: NaN, y: 1 }, { t: "key", type: "press", key: "a" }, { t: "text", text: 5 }]) assert.throws(() => inputCommand(bad), /Bad event/)
  assert.deepEqual(viewportOf({ width: 10, height: 99999, dpr: 9 }), { width: 200, height: 3840, dpr: 2, mobile: false })
  assert.equal(viewportOf({}), undefined)
})

test("console lines: text, errors and failed requests, with secrets masked", () => {
  const at = { callFrames: [{ url: "http://localhost/a.js", lineNumber: 4 }] }
  assert.deepEqual(consoleLine({ method: "Runtime.consoleAPICalled", params: { type: "warning", args: [{ type: "string", value: "hi" }, { type: "number", value: 2 }, { type: "object", preview: { properties: [{ name: "a", value: "1" }] } }], stackTrace: at } }), { level: "warn", text: "hi 2 {a: 1}", source: "http://localhost/a.js:5" })
  assert.equal(consoleLine({ method: "Runtime.exceptionThrown", params: { exceptionDetails: { text: "Uncaught", exception: { description: "Error: x\n  at y" } } } }).text, "Error: x\n  at y")
  assert.equal(consoleLine({ method: "Log.entryAdded", params: { entry: { level: "info", text: "x" } } }), undefined)
  assert.doesNotMatch(consoleLine({ method: "Runtime.consoleAPICalled", params: { type: "log", args: [{ type: "string", value: "ghp_" + "a".repeat(36) }] } }).text, /ghp_a/)
})
