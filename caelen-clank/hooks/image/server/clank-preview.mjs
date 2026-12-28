#!/usr/bin/env node
// clank-preview: runs a project's dev server in the agent's container and opens it in the shared
// Chromium (clank-browser), for the side panel's Preview tab and the "App preview" tool.
//
//   clank-preview status  '{"dir":"/workspace/owner/repo"}'
//   clank-preview start   '{"dir":"…","name":"dev"}'   or   '{"dir":"…","command":"npm run dev","port":5173}'
//   clank-preview install '{"dir":"…","name":"dev"}'   the project's dependencies, if they're missing
//   clank-preview logs    '{"id":"…","lines":200}'
//   clank-preview stop    '{"id":"…"}'
//   clank-preview open    '{"url":"http://localhost:5173/"}'   in a tab of the shared Chromium
//
// Each prints one line of JSON last. What can be started comes from .claude/launch.json (the file
// Claude Code's preview uses), or else from what the project looks like. Nothing starts by itself.
//
// A server runs under a small supervisor process of its own, which keeps its log short (/tmp is
// memory here), notices which port it really listens on, and stops it when its folder is deleted.
import fs from "node:fs"
import http from "node:http"
import net from "node:net"
import path from "node:path"
import crypto from "node:crypto"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const RUN = process.env.CLANK_PREVIEW_DIR ?? "/tmp/clank-preview"
const BROWSER_PORT = Number(process.env.CLANK_BROWSER_PORT ?? 9222)
const SELF = fileURLToPath(import.meta.url)
const MAX_SERVERS = 6
/** A server whose supervisor hasn't reported by then never will. */
const NEVER_STARTED = 15_000
const LOG_MAX = 1024 * 1024
const ID_RE = /^[0-9a-f]{8}$/
const SKIP = new Set(["node_modules", "dist", "build", "target", "vendor", "venv", "coverage", "out"])

export const sq = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`)

const read = (file, max = 256 * 1024) => {
  try {
    return fs.statSync(file).isFile() ? fs.readFileSync(file, "utf8").slice(0, max) : undefined
  } catch {
    return undefined
  }
}
const json = (file) => {
  try {
    return JSON.parse(read(file) ?? "")
  } catch {
    return undefined
  }
}
const exists = (...p) => fs.existsSync(path.join(...p))
const isPort = (p) => Number.isInteger(p) && p > 0 && p < 65536

// ---------------------------------------------------------------------------------------------
// What can be started

/** The configurations of .claude/launch.json as clank runs them, and what was wrong with the rest. */
export function launchFile(dir) {
  const file = path.join(dir, ".claude", "launch.json")
  const text = read(file)
  if (text === undefined) return { configs: [] }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (e) {
    return { configs: [], warning: `.claude/launch.json isn't valid JSON: ${e.message}` }
  }
  const configs = []
  const bad = []
  for (const c of Array.isArray(parsed?.configurations) ? parsed.configurations : []) {
    const name = typeof c?.name === "string" ? c.name.trim().slice(0, 80) : ""
    const words = typeof c?.runtimeExecutable === "string" ? [c.runtimeExecutable, ...(c.runtimeArgs ?? [])] : typeof c?.program === "string" ? ["node", c.program, ...(c.args ?? [])] : []
    const cwd = path.resolve(dir, String(c?.cwd ?? ".").replace(/^\$\{workspaceFolder\}\/?/, "./"))
    if (!name || !words.length || !words.every((w) => typeof w === "string") || (cwd !== dir && !cwd.startsWith(dir + path.sep))) {
      bad.push(name || "an entry without a name")
      continue
    }
    const env = Object.fromEntries(Object.entries(c.env ?? {}).filter(([k, v]) => /^[A-Za-z_]\w*$/.test(k) && ["string", "number", "boolean"].includes(typeof v)).map(([k, v]) => [k, String(v)]))
    configs.push({ name, command: words.map(sq).join(" "), cwd, env, port: isPort(c.port) ? c.port : undefined, autoPort: c.autoPort === true, source: ".claude/launch.json" })
  }
  return { configs, ...(bad.length ? { warning: `.claude/launch.json: skipped ${bad.join(", ")} (each needs a name and a command, in this folder)` } : {}) }
}

/** The folders worth looking at: the project, and packages one or two levels down. */
function folders(dir) {
  const out = [dir]
  const walk = (at, depth) => {
    let entries = []
    try {
      entries = fs.readdirSync(at, { withFileTypes: true })
    } catch {}
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!e.isDirectory() || e.name.startsWith(".") || SKIP.has(e.name) || out.length >= 60) continue
      out.push(path.join(at, e.name))
      if (depth < 2) walk(path.join(at, e.name), depth + 1)
    }
  }
  walk(dir, 1)
  return out
}

const LOCKS = [
  ["bun.lock", "bun install --frozen-lockfile"],
  ["bun.lockb", "bun install --frozen-lockfile"],
  // pnpm and Yarn aren't in the image; npx fetches them from the registry the install opens anyway.
  ["pnpm-lock.yaml", "npx --yes pnpm install --frozen-lockfile"],
  ["yarn.lock", "npx --yes yarn install --frozen-lockfile"],
  ["package-lock.json", "npm ci --no-audit --no-fund"],
]

/** From `cwd` up to the project's folder: the first folder `test` accepts. */
function upTo(dir, cwd, test) {
  for (let at = cwd; ; at = path.dirname(at)) {
    if (test(at)) return at
    if (at === dir || !at.startsWith(dir)) return undefined
  }
}

/** How to fetch the dependencies a folder's server needs, when they aren't there yet. */
export function installFor(dir, cwd) {
  const pkgDir = upTo(dir, cwd, (at) => exists(at, "package.json"))
  if (pkgDir) {
    const pkg = json(path.join(pkgDir, "package.json")) ?? {}
    const wants = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).length > 0
    if (wants && !upTo(dir, pkgDir, (at) => exists(at, "node_modules"))) {
      const root = upTo(dir, pkgDir, (at) => LOCKS.some(([f]) => exists(at, f)))
      return root ? { command: LOCKS.find(([f]) => exists(root, f))[1], cwd: root } : { command: "npm install --no-audit --no-fund", cwd: pkgDir }
    }
  }
  if (!exists(cwd, ".venv")) {
    if (exists(cwd, "uv.lock")) return { command: "uv sync --frozen", cwd }
    if (exists(cwd, "requirements.txt")) return { command: "uv venv -q && uv pip install -r requirements.txt", cwd }
  }
  return undefined
}

const SCRIPTS = ["dev", "start", "serve", "develop", "storybook"]

/** Guesses for a project without a launch.json, the likeliest first. */
export function detectConfigs(dir) {
  const configs = []
  const add = (cwd, name, command, extra = {}) => {
    const rel = path.relative(dir, cwd)
    configs.push({ name: rel ? `${rel}: ${name}` : name, command, cwd, env: {}, ...extra })
  }
  for (const cwd of folders(dir)) {
    const pkg = json(path.join(cwd, "package.json"))
    if (pkg?.scripts && typeof pkg.scripts === "object") {
      const run = upTo(dir, cwd, (at) => exists(at, "bun.lock") || exists(at, "bun.lockb")) ? "bun run" : "npm run"
      for (const s of SCRIPTS) if (typeof pkg.scripts[s] === "string") add(cwd, s, `${run} ${s}`, { source: "package.json" })
    }
    const venv = exists(cwd, "uv.lock") ? "uv run " : exists(cwd, ".venv") || exists(cwd, "requirements.txt") ? ".venv/bin/" : ""
    const python = venv === "uv run " ? "uv run python" : `${venv}python3`
    if (exists(cwd, "manage.py")) add(cwd, "django", `${python} manage.py runserver 127.0.0.1:8000`, { port: 8000, source: "manage.py" })
    for (const file of ["app.py", "main.py", "server.py", "streamlit_app.py"]) {
      const text = read(path.join(cwd, file), 64 * 1024)
      if (!text) continue
      const mod = file.slice(0, -3)
      const name = /^(\w+)\s*(?::[^=\n]+)?=\s*(?:FastAPI|Flask)\(/m.exec(text)?.[1]
      if (/^\s*(import|from)\s+streamlit\b/m.test(text)) add(cwd, "streamlit", `${venv}streamlit run ${file} --server.headless true --browser.gatherUsageStats false`, { port: 8501, source: file })
      else if (name && /FastAPI\(/.test(text)) add(cwd, "fastapi", `${venv}uvicorn ${mod}:${name} --reload --port 8000`, { port: 8000, source: file })
      else if (name && /Flask\(/.test(text)) add(cwd, "flask", `${venv}flask --app ${mod}:${name} run --debug --port 5000`, { port: 5000, source: file })
    }
    const gradle = read(path.join(cwd, "build.gradle")) ?? read(path.join(cwd, "build.gradle.kts")) ?? ""
    if (exists(cwd, "gradlew") && gradle.includes("org.springframework.boot")) add(cwd, "spring boot", "sh ./gradlew --no-daemon bootRun", { port: 8080, needs: ["java-21"], source: "build.gradle" })
    if (exists(cwd, "mvnw") && (read(path.join(cwd, "pom.xml")) ?? "").includes("spring-boot")) add(cwd, "spring boot", "sh ./mvnw spring-boot:run", { port: 8080, needs: ["java-21"], source: "pom.xml" })
    const go = read(path.join(cwd, "main.go"), 64 * 1024)
    if (go && /ListenAndServe|gin\.|echo\.New|fiber\.New/.test(go) && upTo(dir, cwd, (at) => exists(at, "go.mod"))) add(cwd, "go", "go run .", { source: "main.go" })
  }
  // A plain page needs no toolchain, just something to serve it.
  if (!configs.length) {
    const at = [dir, path.join(dir, "public"), path.join(dir, "docs"), path.join(dir, "dist")].find((d) => exists(d, "index.html"))
    if (at) add(at, "static", "python3 -m http.server 8000 --bind 127.0.0.1", { port: 8000, autoPort: true, static: true, source: "index.html" })
  }
  return configs.slice(0, 12)
}

/** Everything startable in `dir`, each with the install step it still needs. */
export function configsFor(dir) {
  const { configs: written, warning } = launchFile(dir)
  const found = written.length ? written : detectConfigs(dir)
  return { configs: found.map((c) => ({ ...c, install: installFor(dir, c.cwd) })), ...(warning ? { warning } : {}) }
}

// ---------------------------------------------------------------------------------------------
// Running servers

/** Every process below `root`, and any other in its process group (a parent may have exited). */
export function family(root, proc = "/proc") {
  const all = []
  for (const name of fs.readdirSync(proc)) {
    if (!/^\d+$/.test(name)) continue
    try {
      // "pid (comm) state ppid pgrp …": comm may hold spaces and brackets, so split after the last one.
      const stat = fs.readFileSync(path.join(proc, name, "stat"), "utf8")
      const [, ppid, pgrp] = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
      all.push({ pid: Number(name), ppid: Number(ppid), pgrp: Number(pgrp) })
    } catch {}
  }
  const mine = new Set(all.filter((p) => p.pid === root || p.pgrp === root).map((p) => p.pid))
  for (let grew = true; grew; ) {
    grew = false
    for (const p of all) if (!mine.has(p.pid) && mine.has(p.ppid)) (grew = true), mine.add(p.pid)
  }
  return [...mine]
}

/** Listening TCP ports in /proc/net/tcp and tcp6, as inode → port. */
export function parseListeners(text) {
  const out = new Map()
  for (const line of text.split("\n")) {
    const f = line.trim().split(/\s+/)
    if (f[3] !== "0A") continue
    const port = parseInt(f[1].split(":").at(-1), 16)
    if (isPort(port)) out.set(f[9], port)
  }
  return out
}

function listeners() {
  return parseListeners(["/proc/net/tcp", "/proc/net/tcp6"].map((f) => read(f, 4 * 1024 * 1024) ?? "").join("\n"))
}

function portsOf(pids) {
  const open = listeners()
  const ports = new Set()
  for (const pid of pids) {
    let fds = []
    try {
      fds = fs.readdirSync(`/proc/${pid}/fd`)
    } catch {}
    for (const fd of fds) {
      try {
        const inode = /^socket:\[(\d+)\]$/.exec(fs.readlinkSync(`/proc/${pid}/fd/${fd}`))?.[1]
        if (inode && open.has(inode)) ports.add(open.get(inode))
      } catch {}
    }
  }
  return [...ports].sort((a, b) => a - b)
}

/** The port to open when a server listens on several: the configured one, the first its log names, the lowest. */
export function choosePort(ports, { expected, log = "" } = {}) {
  if (ports.includes(expected)) return expected
  for (const m of log.matchAll(/https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d+)/g)) if (ports.includes(Number(m[1]))) return Number(m[1])
  return ports[0]
}

const stateFile = (id) => path.join(RUN, `${id}.json`)
const logFile = (id) => path.join(RUN, `${id}.log`)
const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
function writeState(s) {
  fs.writeFileSync(`${stateFile(s.id)}.tmp`, JSON.stringify(s))
  fs.renameSync(`${stateFile(s.id)}.tmp`, stateFile(s.id))
}

function servers() {
  let names = []
  try {
    names = fs.readdirSync(RUN).filter((n) => /^[0-9a-f]{8}\.json$/.test(n))
  } catch {}
  const out = []
  for (const n of names) {
    const s = json(path.join(RUN, n))
    if (!s) continue
    // The supervisor writes the end itself; one that was killed couldn't.
    if (s.status !== "exited" && s.supervisor && !alive(s.supervisor)) Object.assign(s, { status: "exited", exit: null })
    // Nor can one that never got to run: it says who it is as the first thing it does.
    if (s.status === "starting" && !s.supervisor && !(Date.now() - s.started < NEVER_STARTED)) Object.assign(s, { status: "exited", exit: null })
    out.push(s)
  }
  return out.sort((a, b) => a.started - b.started)
}

function forget(id) {
  fs.rmSync(stateFile(id), { force: true })
  fs.rmSync(logFile(id), { force: true })
}

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer()
    s.on("error", reject)
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })

const view = ({ id, dir, name, command, status, port, ports, exit, started }) => ({ id, dir, name, command, status, port, ports, exit, started, ...(port ? { url: `http://localhost:${port}/` } : {}) })

function projectDir(input) {
  const dir = typeof input === "string" && path.isAbsolute(input) ? path.resolve(input) : ""
  if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error("dir must be the absolute path of an existing folder")
  return dir
}

export async function start({ dir: input, name, command, port, force }) {
  const dir = projectDir(input)
  let config
  if (command !== undefined) {
    if (typeof command !== "string" || !command.trim() || command.length > 2000) throw new Error("command must be a shell command")
    if (port !== undefined && !isPort(port)) throw new Error("port must be a number from 1 to 65535")
    config = { name: "custom", command: command.trim(), cwd: dir, env: {}, port }
  } else {
    const { configs, warning } = configsFor(dir)
    if (!configs.length) throw new Error(`Nothing to start was found in ${dir}.${warning ? ` ${warning}.` : ""} Add .claude/launch.json with {"version":"0.0.1","configurations":[{"name","runtimeExecutable","runtimeArgs","port"}]}.`)
    config = name === undefined ? configs[0] : configs.find((c) => c.name === name)
    if (!config) throw new Error(`No configuration called ${name}. There is: ${configs.map((c) => c.name).join(", ")}`)
    if (config.install && !force && config.source !== ".claude/launch.json") throw new Error(`Its dependencies aren't installed. Run this first in ${config.install.cwd}: ${config.install.command}`)
  }
  const running = servers()
  const same = running.find((s) => s.dir === dir && s.name === config.name && s.base === config.command && s.status !== "exited")
  if (same) return { server: view(same), reused: true }
  if (running.filter((s) => s.status !== "exited").length >= MAX_SERVERS) throw new Error(`${MAX_SERVERS} servers are running already; stop one first`)
  for (const s of running) if (s.status === "exited" && s.dir === dir && s.name === config.name) forget(s.id)

  const env = { ...config.env }
  const busy = new Set(listeners().values())
  let expected = config.port
  let run = config.command
  if (expected && busy.has(expected)) {
    if (!config.autoPort) {
      const owner = running.find((s) => s.status !== "exited" && s.ports?.includes(expected))
      throw new Error(`Port ${expected} is in use${owner ? ` by "${owner.name}" in ${owner.dir}` : ""}. Stop that, or set "autoPort": true in .claude/launch.json if the server follows $PORT.`)
    }
    expected = await freePort()
    if (config.static) run = run.replace("http.server 8000", `http.server ${expected}`)
  }
  if (expected) env.PORT ??= String(expected)
  // Two sessions of one repo often want the same default; most servers without a fixed port follow $PORT.
  else if (busy.has(3000)) env.PORT ??= String(await freePort())

  const id = crypto.randomBytes(4).toString("hex")
  fs.mkdirSync(RUN, { recursive: true, mode: 0o700 })
  const state = { id, dir, name: config.name, base: config.command, command: run, cwd: config.cwd, env, expected, status: "starting", started: Date.now() }
  writeState(state)
  // Without the chat's id: the server is the Preview tab's, and stays when the chat is done (clank-procs.mjs).
  const { OPENCODE_SESSION_ID: _chat, ...rest } = process.env
  const sup = spawn(process.execPath, [SELF, "supervise", id], { detached: true, stdio: "ignore", cwd: "/", env: rest })
  // At the process limit this fails later, not here. Unheard, it would end this command with the state left on "starting".
  const failed = await new Promise((resolve) => sup.once("spawn", () => resolve(undefined)).once("error", resolve))
  if (failed) {
    forget(id)
    throw new Error(failed.code === "EAGAIN" ? "The server is out of processes, so nothing can start. Settings → Internet & sandbox → Container shows what is running" : failed.message)
  }
  sup.unref()
  return { server: view(state) }
}

/** Runs one server until it ends: `clank-preview supervise <id>`, detached. */
async function supervise(id) {
  const s = json(stateFile(id))
  if (!s) return
  // An open stdin pipe, never written to: many dev servers quit when their stdin ends.
  const child = spawn("/bin/bash", ["-c", s.command], {
    cwd: s.cwd,
    env: { ...process.env, BROWSER: "none", NO_COLOR: "1", ...s.env },
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  })
  child.stdin.on("error", () => {})
  let size = 0
  let head = ""
  const write = (chunk) => {
    const text = String(chunk).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\x1b\][^\x07]*\x07/g, "").replace(/\r(?!\n)/g, "\n")
    if (head.length < 20_000) head += text
    fs.appendFileSync(logFile(id), text)
    size += Buffer.byteLength(text)
    if (size > LOG_MAX) {
      const tail = fs.readFileSync(logFile(id)).subarray(-LOG_MAX / 2)
      fs.writeFileSync(logFile(id), tail)
      size = tail.length
    }
  }
  child.stdout.on("data", write)
  child.stderr.on("data", write)
  Object.assign(s, { supervisor: process.pid, pid: child.pid })
  writeState(s)

  let ended = false
  const end = (exit) => {
    if (ended) return
    ended = true
    writeState({ ...s, status: "exited", exit, port: undefined, ports: undefined })
    process.exit(0)
  }
  child.on("error", (e) => (write(`${e.message}\n`), end(127)))
  child.on("exit", (code, signal) => {
    // The shell may leave children behind (a watcher, a daemon it started): they go with it.
    kill(child.pid, "SIGKILL")
    end(signal ? null : code)
  })
  const stop = () => {
    kill(child.pid, "SIGTERM")
    setTimeout(() => (kill(child.pid, "SIGKILL"), end(null)), 3000)
  }
  process.on("SIGTERM", stop)

  const tick = () => {
    if (!fs.existsSync(s.dir) || !fs.existsSync(stateFile(id))) return stop()
    const pids = family(child.pid)
    const ports = portsOf(pids)
    // Some tools hand the server to a daemon outside this family: the configured port tells.
    if (!ports.length && s.expected && new Set(listeners().values()).has(s.expected)) ports.push(s.expected)
    const port = choosePort(ports, { expected: s.expected, log: head })
    const status = port ? "ready" : s.status === "ready" ? "starting" : s.status
    if (port !== s.port || status !== s.status || String(ports) !== String(s.ports ?? [])) {
      Object.assign(s, { port, ports, status })
      writeState(s)
    }
    setTimeout(tick, status === "ready" ? 3000 : 400)
  }
  tick()
}

function kill(root, signal) {
  for (const pid of family(root)) {
    try {
      process.kill(pid, signal)
    } catch {}
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function stop({ id }) {
  if (!ID_RE.test(String(id))) throw new Error("id must be a server's id")
  const s = servers().find((x) => x.id === id)
  // Gone is what was asked for: another window stopped it, or the container restarted.
  if (!s) return { stopped: id }
  if (s.status !== "exited" && s.supervisor) {
    try {
      process.kill(s.supervisor, "SIGTERM")
    } catch {}
    for (let i = 0; i < 40 && alive(s.supervisor); i++) await sleep(100)
  }
  forget(id)
  return { stopped: id }
}

export function logs({ id, lines = 200 }) {
  if (!ID_RE.test(String(id))) throw new Error("id must be a server's id")
  const n = Math.min(1000, Math.max(1, Math.trunc(Number(lines)) || 200))
  const s = servers().find((x) => x.id === id)
  if (!s) throw new Error("No such server (stopped already?)")
  return { server: view(s), log: (read(logFile(id), LOG_MAX * 2) ?? "").split("\n").slice(-n).join("\n") }
}

export function status({ dir: input }) {
  const dir = projectDir(input)
  const { configs, warning } = configsFor(dir)
  return { configs, warning, servers: servers().map(view) }
}

/** Waits for a started server to listen, or to end. */
export async function ready(id, timeout = 60_000) {
  const until = Date.now() + timeout
  for (;;) {
    const s = servers().find((x) => x.id === id)
    if (!s || s.status !== "starting" || Date.now() > until) return s && view(s)
    await sleep(300)
  }
}

function install({ dir: input, name }) {
  const dir = projectDir(input)
  const { configs } = configsFor(dir)
  const config = configs.find((c) => c.name === name) ?? configs[0]
  if (!config?.install) return { installed: true }
  console.log(`$ ${config.install.command}`)
  const r = spawnSync("/bin/bash", ["-c", config.install.command], { cwd: config.install.cwd, stdio: "inherit" })
  if (r.status !== 0) throw new Error(`${config.install.command} failed (exit ${r.status})`)
  return { installed: true }
}

// ---------------------------------------------------------------------------------------------
// The shared Chromium

export function devtools(method, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: BROWSER_PORT, path: pathname, method, timeout: 5000 }, (res) => {
      let data = ""
      res.setEncoding("utf8")
      res.on("data", (c) => (data += c))
      res.on("end", () => {
        try {
          resolve(JSON.parse(data))
        } catch {
          reject(new Error(`Chromium: ${data.slice(0, 200)}`))
        }
      })
    })
    req.on("timeout", () => req.destroy(new Error("Chromium didn't answer")))
    req.on("error", reject)
    req.end()
  })
}

const origin = (url) => {
  try {
    return new URL(url).origin
  } catch {
    return undefined
  }
}

/** Opens `url` in the shared Chromium: in the tab that already shows that site, a blank one, or a new one. */
export async function open({ url }) {
  const target = new URL(String(url))
  if (!["http:", "https:"].includes(target.protocol)) throw new Error("Only http and https pages can be opened")
  try {
    execFileSync("/usr/local/bin/clank-browser", ["start"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20_000 })
  } catch (e) {
    throw new Error(String(e.stderr || e.message).trim().split("\n")[0])
  }
  const pages = (await devtools("GET", "/json/list")).filter((t) => t.type === "page")
  const tab = pages.find((t) => origin(t.url) === target.origin) ?? pages.find((t) => t.url === "about:blank")
  if (!tab) return { target: (await devtools("PUT", `/json/new?${encodeURIComponent(target.href)}`)).id }
  await new Promise((resolve, reject) => {
    const ws = new WebSocket(tab.webSocketDebuggerUrl)
    const timer = setTimeout(() => (ws.close(), reject(new Error("Chromium didn't answer"))), 8000)
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Page.navigate", params: { url: target.href } }))
    ws.onmessage = (e) => JSON.parse(String(e.data)).id === 1 && (clearTimeout(timer), ws.close(), resolve())
    ws.onerror = () => (clearTimeout(timer), reject(new Error("Chromium closed the connection")))
  })
  return { target: tab.id }
}

// ---------------------------------------------------------------------------------------------

const COMMANDS = { status, start, stop, logs, install, open }

if (process.argv[1] && fs.realpathSync(process.argv[1]) === SELF) {
  const [command, arg] = process.argv.slice(2)
  if (command === "supervise" && ID_RE.test(arg ?? "")) await supervise(arg)
  else if (!Object.hasOwn(COMMANDS, command ?? "")) {
    console.error("usage: clank-preview status|start|stop|logs|install|open '<json>'")
    process.exit(2)
  } else {
    try {
      console.log(JSON.stringify(await COMMANDS[command](JSON.parse(arg ?? "{}"))))
    } catch (error) {
      console.log(JSON.stringify({ error: error.message }))
      process.exitCode = 1
    }
  }
}
