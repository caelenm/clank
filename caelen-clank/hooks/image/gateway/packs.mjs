// Packs, from the gateway's side: the catalog (its own copy of the manifests, so the hosts a pack
// may open come from the image, never from the agent's container), installs and removals run
// through the server's shell API with `clank-pack`, and the install window: a pack's download
// hosts are opened in Squid for the length of its install, then closed again.
import fs from "node:fs"
import path from "node:path"
import { UserError } from "./settings.mjs"

const ID_RE = /^[a-z0-9][a-z0-9-]{0,40}$/
// By its full path: /opt/packages/bin comes first on the server's PATH and the agent can write
// there, so a bare "clank-pack" could be its own program answering for clank's.
export const CLANK_PACK = "/usr/local/bin/clank-pack"

export function loadCatalog(dirs) {
  const out = new Map()
  for (const dir of dirs) {
    let names = []
    try {
      names = fs.readdirSync(dir)
    } catch {
      continue
    }
    for (const name of names) {
      try {
        const m = JSON.parse(fs.readFileSync(path.join(dir, name, "pack.json"), "utf8"))
        if (ID_RE.test(m.id) && !out.has(m.id)) out.set(m.id, m)
      } catch {}
    }
  }
  return out
}

/** The pack and everything it requires, dependencies first. */
export function withRequires(catalog, id, seen = []) {
  const m = catalog.get(id)
  if (!m) throw new UserError(`No pack called ${id}`, 404)
  if (seen.includes(id)) return []
  return [...(m.requires ?? []).flatMap((r) => withRequires(catalog, r, [...seen, id])), m].filter((p, i, all) => all.findIndex((q) => q.id === p.id) === i)
}

export function createPacks({ dirs, settings, shellStream, shell, log = console, settle = 2500 }) {
  const catalog = loadCatalog(dirs)
  let job // { id, action, status: running|done|failed, log, started, finished, error }
  let installed = {} // id -> lock entry, as the server reported it last

  async function refresh() {
    const r = await shell("/workspace", `${CLANK_PACK} list --json`)
    if (r.exit !== 0) throw new UserError(r.output.trim() || "clank-pack list failed", 502)
    const list = JSON.parse(r.output.trim().split("\n").at(-1)).packs
    installed = Object.fromEntries(list.filter((p) => p.installed).map((p) => [p.id, p.installed]))
    // "Registries only" also opens the registries installed packs build against.
    settings.setPackRegistries(Object.keys(installed).flatMap((id) => catalog.get(id)?.registries ?? []))
    return installed
  }

  function view() {
    return {
      packs: [...catalog.values()].map((m) => ({
        id: m.id,
        version: m.version,
        title: m.title ?? m.id,
        description: m.description ?? "",
        size: m.size ?? "",
        requires: m.requires ?? [],
        egress: [...new Set(withRequires(catalog, m.id).flatMap((p) => p.egress ?? []))],
        registries: m.registries ?? [],
        hostActions: m.hostActions ?? [],
        bin: (m.bin ?? []).map((b) => path.basename(b)),
        installed: installed[m.id] ?? null,
        keptHosts: settings.get().packHosts?.[m.id] ?? [],
      })),
      job: job && { ...job, log: job.log.slice(-200) },
      window: settings.window(),
    }
  }

  async function run(action, id, command, hosts, after) {
    if (job?.status === "running") throw new UserError(`Busy: ${job.action} ${job.id} is still running`, 409)
    job = { id, action, status: "running", log: [], started: Date.now() }
    const current = job
    const close = hosts.length ? settings.openWindow(hosts) : () => {}
    if (hosts.length) current.log.push(`Opened ${hosts.join(", ")} for this install`)
    ;(async () => {
      try {
        // Squid reloads its rules within a second or two of the gateway writing them.
        if (hosts.length) await new Promise((r) => setTimeout(r, settle))
        let rest = ""
        const r = await shellStream("/workspace", command, {
          onOutput: (chunk) => {
            const lines = (rest + chunk).split("\n")
            rest = lines.pop()
            current.log.push(...lines.filter((l) => l.trim()))
            if (current.log.length > 2000) current.log.splice(0, current.log.length - 2000)
          },
        })
        if (rest.trim()) current.log.push(rest)
        if (r.exit !== 0) throw new Error(current.log.findLast((l) => l.startsWith("clank-pack:")) ?? `clank-pack exited with ${r.exit}`)
        await after?.()
        current.status = "done"
      } catch (error) {
        current.status = "failed"
        current.error = error.message.replace(/^clank-pack: /, "")
        log.warn?.(`pack ${action} ${id}: ${current.error}`)
      } finally {
        close()
        if (hosts.length) current.log.push("Closed the install window")
        current.finished = Date.now()
        await refresh().catch(() => {})
      }
    })()
    return view()
  }

  return {
    catalog,
    refresh,
    view,
    /** Waits for the running job (tests). */
    async idle() {
      while (job?.status === "running") await new Promise((r) => setTimeout(r, 100))
      return job
    },
    install(id, { keepHosts = false, also = [] } = {}) {
      const ids = [...new Set([id, ...(Array.isArray(also) ? also : [])])]
      for (const x of ids) if (!ID_RE.test(String(x))) throw new UserError("Bad pack id")
      const chain = ids.flatMap((x) => withRequires(catalog, x))
      const hosts = [...new Set(chain.flatMap((p) => p.egress ?? []))]
      return run("install", ids.join(", "), `${CLANK_PACK} install ${ids.join(" ")}`, hosts, () => {
        const m = catalog.get(id)
        if (keepHosts && m.registries?.length) settings.setPackHosts(id, m.registries)
      })
    },
    /** Any other long job with an install window: "prepare" (fetch dependencies), "mise". */
    job(action, label, command, hosts) {
      return run(action, label, command, hosts)
    },
    uninstall(id) {
      if (!catalog.has(id) && !installed[id]) throw new UserError(`No pack called ${id}`, 404)
      if (!ID_RE.test(id)) throw new UserError("Bad pack id")
      return run("uninstall", id, `${CLANK_PACK} uninstall ${id}`, [], () => settings.setPackHosts(id, []))
    },
    keepHosts(id, keep) {
      const m = catalog.get(id)
      if (!m) throw new UserError(`No pack called ${id}`, 404)
      settings.setPackHosts(id, keep ? (m.registries ?? []) : [])
      return view()
    },
    async doctor() {
      const r = await shell("/workspace", `${CLANK_PACK} doctor --json`)
      if (r.exit !== 0) throw new UserError(r.output.trim() || "clank-pack doctor failed", 502)
      return JSON.parse(r.output.trim().split("\n").at(-1)).packs
    },
  }
}
