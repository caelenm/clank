#!/usr/bin/env node
// clank-pack: installs toolchains ("packs") into /opt/packages without root and without rebuilding
// the image. Runs as uid 1000 in the server container, so everything it downloads goes through the
// egress proxy: the gateway opens the pack's hosts for the length of an install (Settings → Packs).
//
//   clank-pack list [--json]           packs available here, and which are installed
//   clank-pack install <id>...         install (with what they require); reinstall to update
//   clank-pack uninstall <id>...       remove a pack and its commands
//   clank-pack doctor [--json]         run each installed pack's checks, and its host actions'
//   clank-pack env <id>                the environment a pack's commands run with
//
// A pack is a pack.json (see packs/README.md). It lands in /opt/packages/packs/<id>/<version>/,
// and each of its commands gets a shim in /opt/packages/bin, first on PATH, that sets the pack's
// environment and execs the real binary, so new tools work in the very next command.
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { spawn, spawnSync } from "node:child_process"

const SOURCES = ["/opt/clank/packs", ...(process.env.CLANK_PACKS_EXTRA ?? "").split(":").filter(Boolean)]
const PACKAGES = process.env.CLANK_PACKAGES ?? "/opt/packages"
const ROOT = path.join(PACKAGES, "packs")
const BIN = path.join(PACKAGES, "bin")
const LOCK = path.join(ROOT, "lock.json")
const MUTEX = path.join(ROOT, ".install.lock")
const ARCH = { x64: "x86_64", arm64: "aarch64" }[process.arch] ?? process.arch
const ARCH_ALT = { x86_64: "x64", aarch64: "arm64" }[ARCH] ?? ARCH
const SYSTEM_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

class PackError extends Error {}
const say = (line) => process.stdout.write(line + "\n")
const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`

// ---------------------------------------------------------------------------------------------
// Manifests

const ID_RE = /^[a-z0-9][a-z0-9-]{0,40}$/
const REL_RE = /^(?!\/)(?!.*(^|\/)\.\.(\/|$))[\w.@+\-/]+$/

export function validate(m, where = "pack.json") {
  const bad = (why) => {
    throw new PackError(`${where}: ${why}`)
  }
  if (!m || typeof m !== "object") bad("not an object")
  if (!ID_RE.test(m.id ?? "")) bad("id must be lowercase letters, digits and dashes")
  if (!/^[\w.+-]{1,40}$/.test(m.version ?? "")) bad("version is missing or odd")
  for (const k of ["requires", "egress", "registries", "bin", "doctor", "detect"])
    if (m[k] !== undefined && !(Array.isArray(m[k]) && m[k].every((x) => typeof x === "string"))) bad(`${k} must be a list of strings`)
  for (const r of m.requires ?? []) if (!ID_RE.test(r)) bad(`requires: bad id ${r}`)
  for (const h of [...(m.egress ?? []), ...(m.registries ?? [])])
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(h)) bad(`bad host ${h}`)
  for (const b of m.bin ?? []) if (!REL_RE.test(b)) bad(`bin: ${b} must be a path inside the pack`)
  if (!Array.isArray(m.install) || !m.install.length) bad("install must list steps")
  for (const [i, step] of m.install.entries()) {
    const kinds = ["fetch", "run", "conda"].filter((k) => k in step)
    if (kinds.length !== 1) bad(`install[${i}] must have exactly one of fetch, run, conda`)
    if (step.fetch !== undefined) {
      const urls = typeof step.fetch === "string" ? { any: step.fetch } : step.fetch
      const sums = typeof step.sha256 === "string" ? { any: step.sha256 } : step.sha256
      if (!urls || !sums) bad(`install[${i}]: fetch needs a sha256`)
      for (const [arch, url] of Object.entries(urls)) {
        if (!/^https?:\/\//.test(url)) bad(`install[${i}]: ${url} is not an http(s) URL`)
        if (!/^[0-9a-f]{64}$/.test(sums[arch] ?? sums.any ?? "")) bad(`install[${i}]: no sha256 for ${arch}`)
      }
      if (step.unpack !== undefined && !(step.unpack === "." || REL_RE.test(step.unpack))) bad(`install[${i}]: bad unpack folder`)
      if (step.to !== undefined && !REL_RE.test(step.to)) bad(`install[${i}]: bad to`)
    }
    if (step.conda !== undefined && !(Array.isArray(step.conda) && step.conda.every((p) => /^[\w.\-=<>*]+$/.test(p)))) bad(`install[${i}]: bad conda specs`)
    if (step.run !== undefined && typeof step.run !== "string") bad(`install[${i}]: run must be a string`)
  }
  for (const [k, v] of Object.entries(m.env ?? {})) if (!/^[A-Z_][A-Z0-9_]*$/.test(k) || typeof v !== "string") bad(`env: bad ${k}`)
  for (const h of m.hostActions ?? []) if (!h.id || !h.why) bad("hostActions need an id and a why")
  if (m.arch !== undefined && !(Array.isArray(m.arch) && m.arch.every((a) => ["x86_64", "aarch64"].includes(a)))) bad("arch must list x86_64 and/or aarch64")
  return m
}

export function available() {
  const out = new Map()
  for (const dir of SOURCES) {
    let names = []
    try {
      names = fs.readdirSync(dir)
    } catch {
      continue
    }
    for (const name of names) {
      const file = path.join(dir, name, "pack.json")
      if (!fs.existsSync(file)) continue
      try {
        const m = validate(JSON.parse(fs.readFileSync(file, "utf8")), file)
        if (!out.has(m.id)) out.set(m.id, m)
      } catch (e) {
        process.stderr.write(`skipping ${file}: ${e.message}\n`)
      }
    }
  }
  return out
}

function readLock() {
  try {
    return JSON.parse(fs.readFileSync(LOCK, "utf8"))
  } catch {
    return { packs: {} }
  }
}

function writeLock(lock) {
  fs.mkdirSync(ROOT, { recursive: true })
  fs.writeFileSync(LOCK + ".tmp", JSON.stringify(lock, null, 2) + "\n")
  fs.renameSync(LOCK + ".tmp", LOCK)
}

const expand = (s, dir) =>
  String(s)
    .replace(/\$\{?PACK_DIR\}?/g, dir)
    .replace(/\$\{?ARCH_ALT\}?/g, ARCH_ALT)
    .replace(/\$\{?ARCH\}?/g, ARCH)

const dirOf = (m) => path.join(ROOT, m.id, m.version)

/** A pack's environment, with what it requires (Android tools need Java's). */
function envOf(m, packs, seen = new Set()) {
  if (seen.has(m.id)) return {}
  seen.add(m.id)
  let env = {}
  for (const r of m.requires ?? []) {
    const dep = packs.get(r)
    if (dep) env = { ...env, ...envOf(dep, packs, seen) }
  }
  for (const [k, v] of Object.entries(m.env ?? {})) env[k] = expand(v, dirOf(m))
  return env
}

function order(ids, packs) {
  const out = []
  const visit = (id, chain) => {
    if (out.includes(id)) return
    if (chain.includes(id)) throw new PackError(`requires loop: ${[...chain, id].join(" -> ")}`)
    const m = packs.get(id)
    if (!m) throw new PackError(`no pack called ${id}`)
    for (const r of m.requires ?? []) visit(r, [...chain, id])
    out.push(id)
  }
  ids.forEach((id) => visit(id, []))
  return out
}

// ---------------------------------------------------------------------------------------------
// Steps

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], ...opts })
    const relay = (stream) => {
      let rest = ""
      stream.on("data", (chunk) => {
        const lines = (rest + chunk).split(/\r?\n|\r/)
        rest = lines.pop()
        for (const l of lines) if (l.trim()) say(`  ${l}`)
      })
      stream.on("end", () => rest.trim() && say(`  ${rest}`))
    }
    relay(child.stdout)
    relay(child.stderr)
    child.on("error", reject)
    child.on("close", (code) => (code === 0 ? resolve() : reject(new PackError(`${cmd} exited with ${code}`))))
  })
}

function proxyEnv() {
  const out = {}
  for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"]) if (process.env[k]) out[k] = process.env[k]
  return out
}

function stepEnv(m, packs) {
  return {
    PATH: `${BIN}:${SYSTEM_PATH}`,
    HOME: process.env.HOME ?? "/home/oc",
    LANG: "C.UTF-8",
    TMPDIR: "/tmp",
    MAMBA_ROOT_PREFIX: process.env.MAMBA_ROOT_PREFIX ?? path.join(PACKAGES, "mamba"),
    ...proxyEnv(),
    PACK_DIR: dirOf(m),
    ARCH,
    ARCH_ALT,
    ...envOf(m, packs),
  }
}

async function sha256(file) {
  const hash = crypto.createHash("sha256")
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk)
  return hash.digest("hex")
}

function moveContents(from, to, strip) {
  // Drop `strip` leading folders, like tar --strip-components.
  let roots = [from]
  for (let i = 0; i < strip; i++)
    roots = roots.flatMap((r) => fs.readdirSync(r, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(r, d.name)))
  fs.mkdirSync(to, { recursive: true })
  for (const r of roots) for (const name of fs.readdirSync(r)) fs.renameSync(path.join(r, name), path.join(to, name))
}

async function fetchStep(step, m, dir, tmp) {
  const pick = (v) => (typeof v === "string" ? v : (v[ARCH] ?? v.any))
  const url = expand(pick(step.fetch), dir)
  const want = pick(step.sha256)
  if (!url || !want) throw new PackError(`${m.id}: no download for ${ARCH}`)
  const file = path.join(tmp, path.basename(new URL(url).pathname) || "download")
  say(`  downloading ${url}`)
  await run("curl", ["-fL", "--retry", "2", "--connect-timeout", "20", "-sS", "-o", file, url], { env: { ...proxyEnv(), PATH: SYSTEM_PATH } })
  const got = await sha256(file)
  if (got !== want) {
    fs.rmSync(file, { force: true })
    throw new PackError(`${path.basename(file)}: checksum mismatch (expected ${want.slice(0, 16)}…, got ${got.slice(0, 16)}…). Nothing was unpacked.`)
  }
  say(`  sha256 ok`)
  if (step.unpack === undefined) {
    const target = path.join(dir, step.to ?? path.basename(file))
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.copyFileSync(file, target)
    if (step.mode) fs.chmodSync(target, parseInt(step.mode, 8))
    return
  }
  const target = path.join(dir, step.unpack)
  const strip = Number(step.strip ?? 0)
  const scratch = fs.mkdtempSync(path.join(tmp, "unpack-"))
  if (/\.zip$/i.test(file)) await run("unzip", ["-q", "-o", file, "-d", scratch])
  else await run("tar", ["-xf", file, "-C", scratch, "--no-same-owner", "--no-same-permissions"])
  moveContents(scratch, target, strip)
  fs.rmSync(file, { force: true })
}

async function installOne(m, packs) {
  const dir = dirOf(m)
  const old = `${dir}.old`
  // Scratch space on the same volume: /tmp is in memory, and files are moved, not copied, into place.
  fs.mkdirSync(path.dirname(dir), { recursive: true })
  const tmp = fs.mkdtempSync(path.join(ROOT, `.tmp-${m.id}-`))
  fs.rmSync(old, { recursive: true, force: true })
  // Built in place (conda envs and SDK managers write absolute paths); the previous copy of the
  // same version waits in .old and comes back if anything fails.
  if (fs.existsSync(dir)) fs.renameSync(dir, old)
  fs.mkdirSync(dir, { recursive: true })
  try {
    for (const [i, step] of m.install.entries()) {
      const what = step.fetch ? "download" : step.conda ? `conda: ${step.conda.join(" ")}` : `run: ${step.run.split("\n")[0].slice(0, 80)}`
      say(`::step ${m.id} ${i + 1}/${m.install.length} ${what}`)
      if (step.fetch) await fetchStep(step, m, dir, tmp)
      else if (step.conda)
        await run("micromamba", ["create", "-y", "--log-level", "warning", "-p", path.join(dir, step.prefix ?? "env"), "-c", step.channel ?? "conda-forge", "--override-channels", ...step.conda], {
          cwd: dir,
          env: stepEnv(m, packs),
        })
      else await run("bash", ["-eo", "pipefail", "-c", step.run], { cwd: dir, env: stepEnv(m, packs) })
    }
    for (const b of m.bin ?? []) if (!fs.existsSync(path.join(dir, b))) throw new PackError(`${m.id}: ${b} is missing after install`)
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true })
    if (fs.existsSync(old)) fs.renameSync(old, dir)
    throw e
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
  fs.rmSync(old, { recursive: true, force: true })
  // Other versions go once this one works.
  for (const v of fs.readdirSync(path.dirname(dir))) if (v !== m.version) fs.rmSync(path.join(path.dirname(dir), v), { recursive: true, force: true })
}

function writeShims(m, packs) {
  fs.mkdirSync(BIN, { recursive: true })
  const env = envOf(m, packs)
  const names = []
  for (const b of m.bin ?? []) {
    const name = path.basename(b)
    const lines = ["#!/bin/sh", `# clank pack ${m.id} ${m.version}`]
    for (const [k, v] of Object.entries(env)) lines.push(`export ${k}=${sq(v)}`)
    lines.push(`exec ${sq(path.join(dirOf(m), b))} "$@"`)
    fs.writeFileSync(path.join(BIN, name), lines.join("\n") + "\n", { mode: 0o755 })
    names.push(name)
  }
  return names
}

function removeShims(id) {
  let names = []
  try {
    names = fs.readdirSync(BIN)
  } catch {
    return
  }
  for (const name of names) {
    const file = path.join(BIN, name)
    try {
      if (fs.readFileSync(file, "utf8").split("\n")[1]?.startsWith(`# clank pack ${id} `)) fs.rmSync(file)
    } catch {}
  }
}

function withMutex(fn) {
  fs.mkdirSync(ROOT, { recursive: true })
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(MUTEX, String(process.pid), { flag: "wx" })
      break
    } catch {
      const pid = Number(fs.readFileSync(MUTEX, "utf8"))
      let alive = false
      try {
        process.kill(pid, 0)
        alive = true
      } catch {}
      if (alive) throw new PackError(`another install is running (pid ${pid})`)
      fs.rmSync(MUTEX, { force: true })
    }
  }
  const release = () => fs.rmSync(MUTEX, { force: true })
  return Promise.resolve().then(fn).finally(release)
}

// ---------------------------------------------------------------------------------------------
// Commands

async function install(ids) {
  const packs = available()
  const lock = readLock()
  const plan = order(ids, packs)
  // What's required and already installed at the same version is kept; what was asked for is redone.
  const todo = plan.filter((id) => ids.includes(id) || lock.packs[id]?.version !== packs.get(id).version)
  for (const id of todo) {
    const m = packs.get(id)
    if (m.arch && !m.arch.includes(ARCH)) throw new PackError(`${id} is only available for ${m.arch.join(", ")}; this machine is ${ARCH}`)
  }
  await withMutex(async () => {
    for (const id of todo) {
      const m = packs.get(id)
      say(`::pack ${id} ${m.version}`)
      removeShims(id)
      await installOne(m, packs)
      const bins = writeShims(m, packs)
      lock.packs[id] = {
        version: m.version,
        installedAt: new Date().toISOString(),
        dir: dirOf(m),
        bin: bins,
        fetched: m.install.filter((s) => s.fetch).map((s) => ({ url: typeof s.fetch === "string" ? s.fetch : s.fetch[ARCH], sha256: typeof s.sha256 === "string" ? s.sha256 : s.sha256[ARCH] })),
        requires: m.requires ?? [],
      }
      writeLock(lock)
      say(`::installed ${id} ${m.version} (${bins.join(", ") || "no commands"})`)
    }
  })
}

async function uninstall(ids) {
  const lock = readLock()
  await withMutex(() => {
    for (const id of ids) {
      if (!ID_RE.test(id)) throw new PackError(`bad id ${id}`)
      const needed = Object.entries(lock.packs).filter(([other, e]) => other !== id && !ids.includes(other) && e.requires?.includes(id)).map(([o]) => o)
      if (needed.length) throw new PackError(`${id} is required by ${needed.join(", ")}`)
      removeShims(id)
      fs.rmSync(path.join(ROOT, id), { recursive: true, force: true })
      delete lock.packs[id]
      say(`::removed ${id}`)
    }
    writeLock(lock)
  })
}

function hostAction(h) {
  if (h.id === "kvm") {
    try {
      fs.accessSync("/dev/kvm", fs.constants.R_OK | fs.constants.W_OK)
      return { ok: true, detail: "/dev/kvm is available" }
    } catch {
      return { ok: false, detail: "/dev/kvm is missing or not writable" }
    }
  }
  const mem = /^memory:(\d+)g$/i.exec(h.id)
  if (mem) {
    let limit = Infinity
    try {
      const raw = fs.readFileSync("/sys/fs/cgroup/memory.max", "utf8").trim()
      if (raw !== "max") limit = Number(raw)
    } catch {}
    const want = Number(mem[1]) * 1024 ** 3
    return { ok: limit >= want * 0.98, detail: `memory limit ${limit === Infinity ? "none" : (limit / 1024 ** 3).toFixed(1) + " GB"}, wants ${mem[1]} GB` }
  }
  return { ok: false, detail: "unknown host action" }
}

function doctor() {
  const packs = available()
  const lock = readLock()
  const out = []
  for (const [id, entry] of Object.entries(lock.packs)) {
    const m = packs.get(id)
    const checks = (m?.doctor ?? []).map((cmd) => {
      const r = spawnSync("bash", ["-c", cmd], { env: { ...stepEnv(m, packs), PATH: `${BIN}:${SYSTEM_PATH}` }, encoding: "utf8", timeout: 30_000 })
      const output = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim().split("\n").slice(0, 3).join("\n")
      return { cmd, ok: r.status === 0, output }
    })
    const hostActions = (m?.hostActions ?? []).map((h) => ({ id: h.id, why: h.why, optional: Boolean(h.optional), ...hostAction(h) }))
    out.push({ id, version: entry.version, latest: m?.version, checks, hostActions })
  }
  return out
}

async function main(argv) {
  const [cmd, ...rest] = argv
  const json = rest.includes("--json")
  const args = rest.filter((a) => !a.startsWith("--"))
  switch (cmd) {
    case "list": {
      const packs = available()
      const lock = readLock()
      const list = [...packs.values()].map((m) => ({ ...m, installed: lock.packs[m.id] ?? null }))
      for (const [id, e] of Object.entries(lock.packs)) if (!packs.has(id)) list.push({ id, version: e.version, installed: e, missing: true })
      if (json) return say(JSON.stringify({ arch: ARCH, packs: list }))
      for (const p of list) say(`${p.installed ? "*" : " "} ${p.id.padEnd(20)} ${p.version.padEnd(12)} ${p.title ?? ""}`)
      return
    }
    case "install":
      if (!args.length) throw new PackError("usage: clank-pack install <id>...")
      return install(args)
    case "uninstall":
    case "remove":
      if (!args.length) throw new PackError("usage: clank-pack uninstall <id>...")
      return uninstall(args)
    case "doctor": {
      const d = doctor()
      if (json) return say(JSON.stringify({ packs: d }))
      for (const p of d) {
        say(`${p.id} ${p.version}`)
        for (const c of p.checks) say(`  ${c.ok ? "ok  " : "FAIL"} ${c.cmd}${c.ok ? "" : `: ${c.output}`}`)
        for (const h of p.hostActions) say(`  ${h.ok ? "ok  " : h.optional ? "opt " : "FAIL"} host: ${h.id} (${h.detail})`)
      }
      return
    }
    case "env": {
      const packs = available()
      const m = packs.get(args[0])
      if (!m) throw new PackError(`no pack called ${args[0]}`)
      for (const [k, v] of Object.entries(envOf(m, packs))) say(`export ${k}=${sq(v)}`)
      return
    }
    default:
      say("usage: clank-pack list|install|uninstall|doctor|env [--json]")
      if (cmd && cmd !== "help" && cmd !== "--help") process.exitCode = 2
  }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("/clank-pack")) {
  main(process.argv.slice(2)).catch((e) => {
    process.stderr.write(`clank-pack: ${e.message}\n`)
    process.exit(1)
  })
}
