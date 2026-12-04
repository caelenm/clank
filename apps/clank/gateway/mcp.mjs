// Settings → Tools: MCP servers from a catalog (mcp-catalog.json) or added by hand, written into
// the user's opencode.json as plain `mcp` entries. clank remembers which entries it manages (in
// its own settings, not as a marker in opencode.json), so it updates and removes only those.
//
//   secrets   /config/secrets/mcp-<id>-<NAME> (0600), referenced as {file:…}: readable by the
//             agent's shell (local MCP servers run in its container), so use scoped tokens. Model
//             keys and git tokens aren't: the gateway holds them (sandboxproxy.mjs)
//   remote    a remote server's host joins the egress allowlist while the entry exists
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
export function configEntry(entry, secretsDir) {
  const proto = entry.protocol && entry.protocol !== "auto" ? { protocol: entry.protocol } : {}
  // A local server's first start can be slow (a package download, a cold Python): give it a minute.
  const timeout = { timeout: { startup: LOCAL_STARTUP_MS, ...(entry.timeout ?? {}) } }
  const secret = (name) => `{file:${path.join(secretsDir, `mcp-${entry.id}-${name}`)}}`
  if (entry.type === "local") {
    const environment = { ...entry.environment }
    for (const name of entry.secrets) environment[name] = secret(name)
    return { type: "local", command: entry.command, ...(Object.keys(environment).length ? { environment } : {}), ...proto, ...timeout, disabled: !entry.enabled }
  }
  const headers = {}
  for (const name of entry.secrets) headers[name === "AUTHORIZATION" ? "Authorization" : name.replace(/_/g, "-")] = secret(name)
  return { type: "remote", url: entry.url, ...(Object.keys(headers).length ? { headers } : {}), ...proto, disabled: !entry.enabled }
}

/**
 * opencode.json with clank's entries written in: `mcp.<id>` for each, and per-agent rules. Entries
 * clank managed before but no longer has are removed; everything else is kept.
 */
export function mergeMcpConfig(current, entries, previousIds, secretsDir) {
  const next = { ...current }
  const mcp = { ...(current.mcp ?? {}) }
  const servers = { ...(mcp.servers && typeof mcp.servers === "object" && !mcp.servers.type ? mcp.servers : {}) }
  // Entries clank wrote in the V1 place (mcp.<id>, before 0.4.21) move to mcp.servers.<id>.
  for (const id of [...previousIds, ...entries.map((e) => e.id)]) {
    delete mcp[id]
    delete servers[id]
  }
  for (const e of entries) servers[e.id] = configEntry(e, secretsDir)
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

export function createMcp({ settings, configDir, request, reload, log = console }) {
  const secretsDir = path.join(configDir, "secrets")
  const opencodeFile = path.join(configDir, "opencode", "opencode.json")

  function write(entries, previousIds) {
    let current = {}
    try {
      current = JSON.parse(fs.readFileSync(opencodeFile, "utf8"))
    } catch {}
    const next = JSON.stringify(mergeMcpConfig(current, entries, previousIds, secretsDir), null, 2) + "\n"
    if (next === JSON.stringify(current, null, 2) + "\n") return false
    writeFileAtomic(opencodeFile, next)
    return true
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
          hasSecret: Object.fromEntries(e.secrets.map((n) => [n, fs.existsSync(path.join(secretsDir, `mcp-${e.id}-${n}`))])),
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
    write(entries(), previousIds)
    // Remote hosts are reachable while their entry exists.
    settings.setMcpHosts(entries().filter((e) => e.type === "remote").map((e) => new URL(e.url).hostname))
    await reload().catch((e) => log.warn?.(`reload after MCP change: ${e.message}`))
  }

  return {
    status,
    /**
     * Rewrites opencode.json's MCP entries from settings (at start, so catalog fixes reach saved
     * entries). Returns true when that changed the file, so opencode needs a reload.
     */
    writeConfig() {
      return write(entries(), Object.keys(settings.get().mcp ?? {}))
    },
    async list() {
      return view(await status().catch(() => []))
    },
    async save(input) {
      const entry = normalizeEntry(input)
      const all = { ...(settings.get().mcp ?? {}) }
      const before = Object.keys(all)
      if (all[entry.id] && !input.update) throw new UserError(`${entry.id} is already added`, 409)
      all[entry.id] = entry
      fs.mkdirSync(secretsDir, { recursive: true, mode: 0o700 })
      for (const [name, value] of Object.entries(input.secretValues ?? {})) {
        if (!entry.secrets.includes(name) || typeof value !== "string") continue
        const file = path.join(secretsDir, `mcp-${entry.id}-${name}`)
        if (value) writeFileAtomic(file, value.trim(), 0o600)
        else fs.rmSync(file, { force: true })
      }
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
      for (const name of entry.secrets) fs.rmSync(path.join(secretsDir, `mcp-${id}-${name}`), { force: true })
      settings.setMcp(all)
      await apply(before)
      return this.list()
    },
  }
}
