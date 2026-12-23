// Settings → Tools: MCP servers from a catalog (mcp-catalog.json) or added by hand, written into
// the user's opencode.json as plain `mcp` entries. clank remembers which entries it manages (in
// its own settings, not as a marker in opencode.json), so it updates and removes only those.
//
//   secrets   never where the agent can read them. A remote server's are kept by the gateway
//             (/state/secrets/mcp-<id>-<NAME>) and added by the sandbox port (sandboxproxy.mjs),
//             with its OAuth token if you signed in (mcpoauth.mjs). A local server that has
//             secrets runs in the mcp container (server/clank-mcp-host.mjs), the only one that
//             mounts them (/mcp-secrets/<id>/<NAME>). One without secrets runs in the agent's.
//   remote    reached through the gateway's sandbox port, so its host needn't be on the egress
//             allowlist (without that port, in tests, it joins the allowlist instead)
//   agents    which agents get its tools: a deny rule for the others (build and plan allow by
//             default; chat denies by default, so it gets an allow rule)
import fs from "node:fs"
import path from "node:path"
import { UserError, parseUrl, writeFileAtomic } from "./settings.mjs"
import { redact } from "./redact.mjs"

export const MCP_CATALOG = JSON.parse(fs.readFileSync(new URL("./mcp-catalog.json", import.meta.url), "utf8"))
export const AGENTS = ["build", "plan", "chat"]
const ID_RE = /^[a-z][a-z0-9_]{0,30}$/
const ENV_RE = /^[A-Z_][A-Z0-9_]{0,60}$/
/** opencode's MCP protocol negotiation: auto (default) probes 2026-07-28, legacy uses initialize. */
export const PROTOCOLS = ["auto", "legacy", "2026-07-28"]
/** How long a local MCP server may take to start and answer (opencode's default is 30 s). */
export const LOCAL_STARTUP_MS = 60_000

/** Checks one entry from the UI and returns it in clank's shape. */
export function normalizeEntry(input, catalog = MCP_CATALOG) {
  const base = input.catalog ? catalog.find((c) => c.id === input.catalog) : undefined
  if (input.catalog && !base) throw new UserError(`No catalog entry ${input.catalog}`, 404)
  const id = String(input.id ?? base?.id ?? "").trim()
  if (!ID_RE.test(id) || id === "clank") throw new UserError("Name: lowercase letters, digits and _, starting with a letter (and not clank)")
  const type = base?.type ?? (input.type === "remote" ? "remote" : "local")
  const entry = {
    id,
    title: String(input.title ?? base?.title ?? id).slice(0, 100),
    source: base ? "catalog" : "custom",
    catalog: base?.id,
    type,
    enabled: input.enabled !== false,
    agents: (Array.isArray(input.agents) ? input.agents : (base?.agents ?? ["build", "plan"])).filter((a) => AGENTS.includes(a)),
    environment: {},
    secrets: [],
    ...(base?.auth === "oauth" || input.auth === "oauth" ? { auth: "oauth" } : {}),
  }
  // The form sends "auto" when nothing was picked; for a catalog server that pins a protocol, that
  // must not undo the pin (auto falls back to initialize when a slow first start misses the probe).
  const picked = input.protocol === "auto" && base?.protocol ? undefined : input.protocol
  const protocol = picked ?? base?.protocol
  if (protocol !== undefined && protocol !== null && protocol !== "") {
    if (!PROTOCOLS.includes(protocol)) throw new UserError(`Protocol: one of ${PROTOCOLS.join(", ")}`)
    entry.protocol = protocol
  }
  if (type === "local") {
    const command = base?.command ?? input.command
    if (!Array.isArray(command) || !command.length || !command.every((c) => typeof c === "string" && c.length < 500)) throw new UserError("Command: the program and its arguments")
    entry.command = command
  } else {
    const url = parseUrl(base?.url ?? input.url ?? "")
    if (!url) throw new UserError("URL must be an http(s) URL")
    entry.url = url.href
  }
  for (const [k, v] of Object.entries({ ...(base?.environment ?? {}), ...(input.environment ?? {}) })) {
    if (!ENV_RE.test(k) || typeof v !== "string") throw new UserError(`Bad environment variable ${k}`)
    entry.environment[k] = v
  }
  const secretNames = [...(base?.secrets ?? []).map((s) => s.name ?? s), ...(input.secretNames ?? [])]
  for (const name of secretNames) if (!ENV_RE.test(name)) throw new UserError(`Bad secret name ${name}`)
  entry.secrets = [...new Set(secretNames)]
  return entry
}

/**
 * The opencode.json `mcp.servers.<id>` value for one entry, in opencode's native format: the V1
 * format (`mcp.<id>` with `enabled`) is migrated by opencode without `protocol`, so a pinned
 * protocol never reached it there.
 */
export function configEntry(entry, where) {
  const { secretsDir, sandboxUrl = "", mcpHostUrl = "" } = typeof where === "string" ? { secretsDir: where } : where
  const proto = entry.protocol && entry.protocol !== "auto" ? { protocol: entry.protocol } : {}
  // A local server's first start can be slow (a package download, a cold Python): give it a minute.
  const timeout = { timeout: { startup: LOCAL_STARTUP_MS, ...(entry.timeout ?? {}) } }
  const secret = (name) => `{file:${path.join(secretsDir, `mcp-${entry.id}-${name}`)}}`
  if (entry.type === "local" && entry.secrets.length && mcpHostUrl) {
    // Runs in the mcp container, which holds its secrets; opencode talks to it over HTTP. The first
    // message starts it there, so it gets the local start-up time. No OAuth: it's ours.
    return { type: "remote", url: `${mcpHostUrl.replace(/\/+$/, "")}/${entry.id}/mcp`, oauth: false, ...proto, ...timeout, disabled: !entry.enabled }
  }
  if (entry.type === "local") {
    const environment = { ...entry.environment }
    for (const name of entry.secrets) environment[name] = secret(name)
    return { type: "local", command: entry.command, ...(Object.keys(environment).length ? { environment } : {}), ...proto, ...timeout, disabled: !entry.enabled }
  }
  if (sandboxUrl) {
    // Through the gateway, which adds the headers (and an OAuth token): opencode never holds them,
    // so it mustn't try OAuth itself either (its tokens would land in /config, which the agent reads).
    return { type: "remote", url: mcpProxyUrl(sandboxUrl, entry), oauth: false, ...proto, disabled: !entry.enabled }
  }
  const headers = {}
  for (const name of entry.secrets) headers[secretHeader(name)] = secret(name)
  return { type: "remote", url: entry.url, ...(Object.keys(headers).length ? { headers } : {}), ...proto, disabled: !entry.enabled }
}

/** A secret's header name: AUTHORIZATION is Authorization, X_API_KEY is X-API-KEY. */
export const secretHeader = (name) => (name === "AUTHORIZATION" ? "Authorization" : name.replace(/_/g, "-"))

/** http://clank-gateway:8090/mcp/<id>/<the server's path>: sandboxproxy.mjs maps it back. */
export function mcpProxyUrl(sandboxUrl, entry) {
  const u = new URL(entry.url)
  return `${sandboxUrl.replace(/\/+$/, "")}/mcp/${entry.id}${u.pathname}${u.search}`
}

/**
 * opencode.json with clank's entries written in: `mcp.<id>` for each, and per-agent rules. Entries
 * clank managed before but no longer has are removed; everything else is kept.
 */
export function mergeMcpConfig(current, entries, previousIds, where) {
  const next = { ...current }
  const mcp = { ...(current.mcp ?? {}) }
  const servers = { ...(mcp.servers && typeof mcp.servers === "object" && !mcp.servers.type ? mcp.servers : {}) }
  // Entries clank wrote in the V1 place (mcp.<id>, before 0.4.21) move to mcp.servers.<id>.
  for (const id of [...previousIds, ...entries.map((e) => e.id)]) {
    delete mcp[id]
    delete servers[id]
  }
  for (const e of entries) servers[e.id] = configEntry(e, where)
  if (Object.keys(servers).length) mcp.servers = servers
  else delete mcp.servers
  if (Object.keys(mcp).length) next.mcp = mcp
  else delete next.mcp
  const managed = new Set([...previousIds, ...entries.map((e) => e.id)])
  const ours = (rule) => typeof rule?.action === "string" && managed.has(rule.action.replace(/_\*$/, "")) && rule.action.endsWith("_*")
  const agents = { ...(current.agents ?? {}) }
  for (const agent of AGENTS) {
    const kept = (agents[agent]?.permissions ?? []).filter((r) => !ours(r))
    const added = entries.flatMap((e) => {
      const on = e.agents.includes(agent)
      if (agent === "chat") return on ? [{ action: `${e.id}_*`, resource: "*", effect: "allow" }] : []
      return on ? [] : [{ action: `${e.id}_*`, resource: "*", effect: "deny" }]
    })
    const permissions = [...kept, ...added]
    if (permissions.length) agents[agent] = { ...(agents[agent] ?? {}), permissions }
    else if (agents[agent]) {
      const { permissions: _, ...rest } = agents[agent]
      if (Object.keys(rest).length) agents[agent] = rest
      else delete agents[agent]
    }
  }
  if (Object.keys(agents).length) next.agents = agents
  else delete next.agents
  return next
}

export function createMcp({ settings, configDir, stateDir = "", sandboxUrl = "", mcpHostUrl = "", mcpSecretsDir = "", oauth, request, reload, log = console }) {
  const legacyDir = path.join(configDir, "secrets")
  const opencodeFile = path.join(configDir, "opencode", "opencode.json")
  const isolated = Boolean(sandboxUrl && stateDir)
  const hosted = (e) => isolated && e.type === "local" && e.secrets.length > 0 && Boolean(mcpHostUrl && mcpSecretsDir)
  const where = { secretsDir: legacyDir, sandboxUrl: isolated ? sandboxUrl : "", mcpHostUrl: isolated && mcpSecretsDir ? mcpHostUrl : "" }

  /** Where one secret of an entry is kept (see the top of this file). */
  function secretFile(e, name) {
    if (hosted(e)) return path.join(mcpSecretsDir, e.id, name)
    if (isolated && e.type === "remote") return path.join(stateDir, "secrets", `mcp-${e.id}-${name}`)
    return path.join(legacyDir, `mcp-${e.id}-${name}`)
  }
  const readSecret = (e, name) => {
    try {
      return fs.readFileSync(secretFile(e, name), "utf8").trim()
    } catch {
      return ""
    }
  }

  function write(entries, previousIds) {
    let current = {}
    try {
      current = JSON.parse(fs.readFileSync(opencodeFile, "utf8"))
    } catch {}
    const next = JSON.stringify(mergeMcpConfig(current, entries, previousIds, where), null, 2) + "\n"
    if (next === JSON.stringify(current, null, 2) + "\n") return false
    writeFileAtomic(opencodeFile, next)
    return true
  }

  /** The mcp container's list of servers to run (server/clank-mcp-host.mjs reads it). */
  function writeHosted(entries) {
    if (!isolated || !mcpSecretsDir) return
    const list = entries.filter(hosted).map((e) => ({ id: e.id, command: e.command, environment: e.environment, secrets: e.secrets }))
    fs.mkdirSync(mcpSecretsDir, { recursive: true, mode: 0o700 })
    writeFileAtomic(path.join(mcpSecretsDir, "servers.json"), JSON.stringify(list, null, 2) + "\n", 0o600)
    // Folders of servers no longer hosted there go.
    const keep = new Set(list.map((e) => e.id))
    for (const name of fs.readdirSync(mcpSecretsDir)) {
      if (name !== "servers.json" && !keep.has(name)) fs.rmSync(path.join(mcpSecretsDir, name), { recursive: true, force: true })
    }
  }

  /**
   * Before 0.4.27 every MCP secret sat in /config/secrets, which the agent's container mounts. Moves
   * each to where it's kept now (a secret already there wins) and leaves none behind.
   */
  function moveSecrets() {
    if (!isolated) return
    for (const e of entries()) {
      for (const name of e.secrets) {
        const from = path.join(legacyDir, `mcp-${e.id}-${name}`)
        const to = secretFile(e, name)
        if (from === to || !fs.existsSync(from)) continue
        try {
          if (!fs.existsSync(to) && fs.statSync(from).size > 0) {
            fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 })
            fs.writeFileSync(to, fs.readFileSync(from), { mode: 0o600 })
          }
          fs.rmSync(from, { force: true })
          log.info?.(`moved MCP secret ${e.id}/${name} out of the agent's reach`)
        } catch (error) {
          log.warn?.(`moving MCP secret ${e.id}/${name}: ${error.message}`)
        }
      }
    }
    // Anything else mcp-* left there belongs to no entry: nothing should read it.
    try {
      for (const name of fs.readdirSync(legacyDir)) if (name.startsWith("mcp-")) fs.rmSync(path.join(legacyDir, name), { force: true })
    } catch {}
  }

  // A catalog entry runs the catalog's current command (it isn't editable), and entries saved
  // before it got a protocol (or that were saved as "auto" over the pin) pick that up too.
  function entries() {
    return Object.values(settings.get().mcp ?? {}).map((e) => {
      const base = e.catalog ? MCP_CATALOG.find((c) => c.id === e.catalog) : undefined
      if (!base) return e
      return {
        ...e,
        ...(base.command ? { command: base.command } : {}),
        ...((!e.protocol || e.protocol === "auto") && base.protocol ? { protocol: base.protocol } : {}),
        ...(base.timeout ? { timeout: base.timeout } : {}),
      }
    })
  }

  function view(status = []) {
    const byName = new Map(status.map((s) => [s.name, s]))
    return {
      catalog: MCP_CATALOG.map((c) => ({ ...c, added: Boolean(settings.get().mcp?.[c.id]) })),
      servers: entries().map((e) => {
        const st = byName.get(e.id)
        return {
          ...e,
          hasSecret: Object.fromEntries(e.secrets.map((n) => [n, fs.existsSync(secretFile(e, n))])),
          runsIn: hosted(e) ? "mcp" : e.type === "local" ? "agent" : "gateway",
          ...(e.type === "remote" && oauth ? { oauth: oauth.status(e.id) } : {}),
          status: st ? st.status.status : e.enabled ? "unknown" : "disabled",
          error: st?.status.error ? redact(st.status.error) : st?.status.error,
        }
      }),
    }
  }

  async function status() {
    const res = await request("GET", "/api/mcp", { query: { "location[directory]": "/workspace" } })
    return (res?.data ?? []).filter((s) => s.name !== "clank")
  }

  async function apply(previousIds) {
    writeHosted(entries())
    write(entries(), previousIds)
    // Remote servers are reached through the gateway; before that, their hosts joined the egress
    // allowlist. Without the gateway route (tests) they still do.
    settings.setMcpHosts(isolated ? [] : entries().filter((e) => e.type === "remote").map((e) => new URL(e.url).hostname))
    await reload().catch((e) => log.warn?.(`reload after MCP change: ${e.message}`))
  }

  /** Puts one checked entry in the list, and its secrets where they are kept. */
  function store(all, entry, input) {
    // An edit can move where the entry keeps its secrets (a secret added to a local server moves it
    // to the mcp container): secrets saved before follow it, and nothing stays behind.
    const prev = all[entry.id]
    if (prev) {
      for (const name of prev.secrets ?? []) {
        const from = secretFile(prev, name)
        const to = secretFile(entry, name)
        if (from === to || !fs.existsSync(from)) continue
        if (entry.secrets.includes(name) && !fs.existsSync(to)) {
          fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 })
          writeFileAtomic(to, fs.readFileSync(from, "utf8"), 0o600)
        }
        fs.rmSync(from, { force: true })
      }
    }
    all[entry.id] = entry
    for (const [name, value] of Object.entries(input.secretValues ?? {})) {
      if (!entry.secrets.includes(name) || typeof value !== "string") continue
      const file = secretFile(entry, name)
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
      if (value) writeFileAtomic(file, value.trim(), 0o600)
      else fs.rmSync(file, { force: true })
    }
  }

  return {
    status,
    /**
     * Rewrites opencode.json's MCP entries from settings (at start, so catalog fixes reach saved
     * entries). Returns true when that changed the file, so opencode needs a reload.
     */
    writeConfig() {
      moveSecrets()
      writeHosted(entries())
      if (isolated) settings.setMcpHosts([])
      return write(entries(), Object.keys(settings.get().mcp ?? {}))
    },
    /** One entry as saved (mcpoauth.mjs signs in to its URL). */
    server(id) {
      return entries().find((x) => x.id === id)
    },
    /** The ids of the servers that are on: opencode names their tools after them (efficiency.mjs inputBreakdown). */
    ids: () => Object.values(settings.get().mcp ?? {}).filter((e) => e.enabled).map((e) => e.id),
    /** For sandboxproxy.mjs: where /mcp/<id>/ goes and the headers it adds there. */
    remote(id) {
      const e = entries().find((x) => x.id === id && x.type === "remote" && x.enabled)
      if (!e) return undefined
      const headers = {}
      for (const name of e.secrets) {
        const value = readSecret(e, name)
        if (value) headers[secretHeader(name).toLowerCase()] = value
      }
      return { id: e.id, url: e.url, headers }
    },
    async list() {
      return view(await status().catch(() => []))
    },
    save(input) {
      return this.saveAll([input])
    },
    /** Several at once (import.mjs): all are checked before any is written, and opencode reloads once. */
    async saveAll(inputs) {
      const all = { ...(settings.get().mcp ?? {}) }
      const before = Object.keys(all)
      const entries = inputs.map((input) => ({ input, entry: normalizeEntry(input) }))
      for (const { input, entry } of entries) if (all[entry.id] && !input.update) throw new UserError(`${entry.id} is already added`, 409)
      for (const { input, entry } of entries) store(all, entry, input)
      settings.setMcp(all)
      await apply(before)
      return this.list()
    },
    async remove(id) {
      const all = { ...(settings.get().mcp ?? {}) }
      if (!all[id]) throw new UserError("No such server", 404)
      const before = Object.keys(all)
      const entry = all[id]
      delete all[id]
      for (const name of entry.secrets) fs.rmSync(secretFile(entry, name), { force: true })
      oauth?.forget(id)
      settings.setMcp(all)
      await apply(before)
      return this.list()
    },
  }
}
