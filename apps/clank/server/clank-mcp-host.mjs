#!/usr/bin/env node
// clank-mcp-host: runs the local MCP servers that need a secret (an API key, a token), in the `mcp`
// container instead of the agent's, and serves each one to opencode over MCP's streamable HTTP at
// http://clank-mcp:9000/<id>/mcp.
//
// Why: the agent's commands run in the server container as the same user as opencode, so anything
// there (a file, an environment variable, another process's /proc/<pid>/environ) the agent can read.
// Here the secrets are files only this container mounts (/mcp-secrets, written by the gateway), and
// the servers' environments live in this container's processes. The agent can still use the tools,
// through opencode, which is what the secret is for; it can't read the secret and take it elsewhere.
// Servers start in this container's own home (never the workspace, which the agent can write).
//
//   /mcp-secrets/servers.json   [{ id, command: [...], environment: {...}, secrets: [NAME, ...] }]
//   /mcp-secrets/<id>/<NAME>    one secret each, passed to that server as the environment variable NAME
//
// The bridge (one child per server, started on the first message, restarted by a new `initialize`):
//   POST   JSON-RPC message(s) go to the child's stdin, one per line; the answers to the requests
//          among them come back as one JSON body (202 when there were none)
//   GET    an event stream of what the child sends on its own (notifications, its requests)
//   DELETE stops the child
// servers.json is read again when it changes; a changed or removed server's child is stopped.
import { spawn } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import path from "node:path"

const DIR = process.env.CLANK_MCP_SECRETS_DIR ?? "/mcp-secrets"
const PORT = Number(process.env.CLANK_MCP_HOST_PORT ?? 9000)
const REQUEST_TIMEOUT_MS = Number(process.env.CLANK_MCP_REQUEST_TIMEOUT_MS ?? 10 * 60_000)
const ID_RE = /^[a-z][a-z0-9_]{0,30}$/
const ENV_RE = /^[A-Z_][A-Z0-9_]{0,60}$/
// Passed on from this container: the proxy settings (egress) and the toolchain's paths.
const INHERIT = /^(PATH|HOME|USER|SHELL|LANG|LC_\w+|TZ|TMPDIR|XDG_\w+|(HTTP|HTTPS|NO)_PROXY|(http|https|no)_proxy|PYTHONUSERBASE|UV_\w+|npm_config_\w+|BUN_INSTALL|CARGO_HOME|GOPATH|GOTOOLCHAIN|MAMBA_ROOT_PREFIX|CONDA_PREFIX|MISE_\w+|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE)$/

const log = (...a) => console.log(new Date().toISOString(), ...a)

export function readServers(dir = DIR) {
  let list = []
  try {
    list = JSON.parse(fs.readFileSync(path.join(dir, "servers.json"), "utf8"))
  } catch {
    return new Map()
  }
  const out = new Map()
  for (const s of Array.isArray(list) ? list : []) {
    if (!s || !ID_RE.test(s.id) || !Array.isArray(s.command) || !s.command.length || !s.command.every((c) => typeof c === "string")) continue
    const environment = {}
    for (const [k, v] of Object.entries(s.environment ?? {})) if (ENV_RE.test(k) && typeof v === "string") environment[k] = v
    const secrets = (Array.isArray(s.secrets) ? s.secrets : []).filter((n) => ENV_RE.test(n))
    out.set(s.id, { id: s.id, command: s.command, environment, secrets })
  }
  return out
}

/** The child's environment: this container's toolchain and proxy, the entry's variables, its secrets. */
export function childEnv(server, dir = DIR, base = process.env) {
  const env = {}
  for (const [k, v] of Object.entries(base)) if (INHERIT.test(k) && v !== undefined) env[k] = v
  Object.assign(env, server.environment)
  for (const name of server.secrets) {
    try {
      env[name] = fs.readFileSync(path.join(dir, server.id, name), "utf8").trim()
    } catch {}
  }
  return env
}

const fingerprint = (s) => JSON.stringify([s.command, s.environment, s.secrets])

/** One stdio MCP server behind the HTTP bridge. */
export function createChild(server, { dir = DIR, spawnImpl = spawn, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  let proc
  let buffer = ""
  const pending = new Map() // JSON-RPC id (as a string) -> resolve
  const streams = new Set()
  let session

  function start() {
    proc = spawnImpl(server.command[0], server.command.slice(1), { cwd: process.env.HOME ?? "/tmp", env: childEnv(server, dir), stdio: ["pipe", "pipe", "pipe"] })
    session = crypto.randomUUID()
    buffer = ""
    proc.stdout.setEncoding("utf8")
    proc.stdout.on("data", (chunk) => {
      buffer += chunk
      let nl
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        if (line) received(line)
      }
    })
    proc.stderr.setEncoding("utf8")
    proc.stderr.on("data", (d) => log(`[${server.id}]`, String(d).trimEnd()))
    const me = proc
    proc.on("error", (e) => log(`[${server.id}] can't start: ${e.message}`))
    proc.on("exit", (code, signal) => {
      log(`[${server.id}] exited (${signal ?? code})`)
      if (proc !== me) return
      proc = undefined
      for (const [id, resolve] of pending) resolve({ jsonrpc: "2.0", id: JSON.parse(id), error: { code: -32000, message: `MCP server ${server.id} stopped` } })
      pending.clear()
    })
  }

  function received(line) {
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      return log(`[${server.id}] not JSON on stdout: ${line.slice(0, 200)}`)
    }
    const isResponse = msg && msg.id !== undefined && msg.method === undefined
    if (isResponse && pending.has(JSON.stringify(msg.id))) {
      const resolve = pending.get(JSON.stringify(msg.id))
      pending.delete(JSON.stringify(msg.id))
      return resolve(msg)
    }
    // The child's own notifications and requests go to an open event stream. A request with nobody
    // listening is answered here, so the child doesn't wait forever.
    if (streams.size) for (const res of streams) res.write(`event: message\ndata: ${JSON.stringify(msg)}\n\n`)
    else if (msg && msg.method !== undefined && msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "No client is listening for server requests" } })
  }

  function send(msg) {
    if (!proc) start()
    proc.stdin.write(JSON.stringify(msg) + "\n")
  }

  function stop() {
    const p = proc
    proc = undefined
    if (p) {
      p.kill("SIGTERM")
      setTimeout(() => p.kill("SIGKILL"), 5000).unref()
    }
    for (const res of streams) res.end()
    streams.clear()
  }

  /** Sends what a POST carried; resolves with the answers to its requests, in order. */
  async function post(messages) {
    if (messages.some((m) => m?.method === "initialize")) stop()
    const waits = []
    for (const m of messages) {
      if (m && m.method !== undefined && m.id !== undefined) {
        const key = JSON.stringify(m.id)
        waits.push(
          new Promise((resolve) => {
            pending.set(key, resolve)
            setTimeout(() => {
              if (pending.get(key) !== resolve) return
              pending.delete(key)
              resolve({ jsonrpc: "2.0", id: m.id, error: { code: -32001, message: `MCP server ${server.id} didn't answer in time` } })
            }, timeoutMs).unref()
          }),
        )
      }
    }
    for (const m of messages) send(m)
    return Promise.all(waits)
  }

  return {
    server,
    fingerprint: fingerprint(server),
    get session() {
      return session
    },
    post,
    stream(res) {
      streams.add(res)
      res.on("close", () => streams.delete(res))
    },
    stop,
  }
}

export function createHost({ dir = DIR, spawnImpl = spawn } = {}) {
  const children = new Map()
  let servers = readServers(dir)

  function refresh() {
    servers = readServers(dir)
    for (const [id, child] of children) {
      const s = servers.get(id)
      if (!s || fingerprint(s) !== child.fingerprint) {
        child.stop()
        children.delete(id)
        log(`[${id}] ${s ? "changed" : "removed"}; stopped`)
      }
    }
  }

  function child(id) {
    // The gateway writes servers.json and reloads opencode at once, which connects before the 2 s
    // poll sees the file: a server it doesn't know yet means reading the list again, not a 404
    // (opencode doesn't retry a failed server).
    if (!servers.has(id)) refresh()
    const s = servers.get(id)
    if (!s) return undefined
    let c = children.get(id)
    if (!c) children.set(id, (c = createChild(s, { dir, spawnImpl })))
    return c
  }

  const server = http.createServer(async (req, res) => {
    const m = /^\/([a-z][a-z0-9_]{0,30})\/mcp\/?$/.exec(new URL(req.url ?? "/", "http://mcp").pathname)
    const json = (status, body, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers })
      res.end(body === undefined ? "" : JSON.stringify(body))
    }
    if (!m) return json(404, { error: "not found" })
    const c = child(m[1])
    if (!c) return json(404, { error: `no MCP server ${m[1]}` })
    if (req.method === "DELETE") {
      c.stop()
      return json(200, {})
    }
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", ...(c.session ? { "mcp-session-id": c.session } : {}) })
      res.write(": connected\n\n")
      return c.stream(res)
    }
    if (req.method !== "POST") return json(405, { error: "method not allowed" }, { allow: "GET, POST, DELETE" })
    let body = ""
    for await (const chunk of req) {
      body += chunk
      if (body.length > 16 * 1024 * 1024) return json(413, { error: "too large" })
    }
    let parsed
    try {
      parsed = JSON.parse(body)
    } catch {
      return json(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })
    }
    const batch = Array.isArray(parsed)
    const answers = await c.post(batch ? parsed : [parsed])
    const headers = c.session ? { "mcp-session-id": c.session } : {}
    if (!answers.length) return json(202, undefined, headers)
    json(200, batch ? answers : answers[0], headers)
  })
  server.requestTimeout = 0

  return {
    refresh,
    listen: (port = PORT) => new Promise((resolve) => server.listen(port, "0.0.0.0", () => resolve(server.address().port))),
    close: () => {
      for (const c of children.values()) c.stop()
      server.close()
    },
  }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("clank-mcp-host")) {
  const host = createHost()
  let last = ""
  setInterval(() => {
    let stamp = ""
    try {
      stamp = String(fs.statSync(path.join(DIR, "servers.json")).mtimeMs)
    } catch {}
    if (stamp !== last) {
      last = stamp
      host.refresh()
    }
  }, 2000)
  const port = await host.listen()
  log(`clank-mcp-host on :${port} (servers from ${DIR}/servers.json)`)
  const quit = () => (host.close(), process.exit(0))
  process.on("SIGTERM", quit)
  process.on("SIGINT", quit)
}
