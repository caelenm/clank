// The side panel's Preview tab: a project's dev server, run in the agent's container by
// clank-preview (server/clank-preview.mjs), and opened in the shared Chromium the panel shows
// (browser.mjs). Nothing is published to the network: the browser is in the sandbox with the
// server, so http://localhost there is the app, hot reload included.
//
// The answers come from the agent's container, so they're untrusted: clipped, and only known
// fields. A server starts only when you press Start, or through a tool you gave the agent.
import path from "node:path"
import { sq } from "./server-api.mjs"
import { UserError } from "./settings.mjs"

// By its full path: the agent can write to a folder that comes earlier on the server's PATH.
export const CLANK_PREVIEW = "/usr/local/bin/clank-preview"
const ID_RE = /^[0-9a-f]{8}$/
/** The pack the browser comes from (packs/chromium). */
const BROWSER_PACK = "chromium"

/** A project's folder: a repo, a session's worktree, or an incognito session's folder. */
export function previewDir(workspace, input) {
  const dir = path.posix.resolve("/", String(input ?? ""))
  const incognito = /^\/tmp\/incognito\/[\w-]+$/.test(dir)
  const inside = dir.startsWith(`${workspace}/`) && !dir.slice(workspace.length + 1).replace(/^\.worktrees\/(?=.)/, "").split("/").some((p) => p.startsWith("."))
  if (!incognito && !inside) throw new UserError("Not a project folder")
  return dir
}

const text = (v, n = 300) => (typeof v === "string" ? v.slice(0, n) : "")
const port = (v) => (Number.isInteger(v) && v > 0 && v < 65536 ? v : undefined)
const list = (v, n) => (Array.isArray(v) ? v.slice(0, n) : [])

function cleanServer(s) {
  if (!s || !ID_RE.test(String(s.id))) return undefined
  const p = port(s.port)
  return {
    id: s.id,
    dir: text(s.dir, 1000),
    name: text(s.name, 100),
    command: text(s.command, 2000),
    status: ["starting", "ready", "exited"].includes(s.status) ? s.status : "exited",
    exit: Number.isInteger(s.exit) ? s.exit : null,
    started: Number(s.started) || 0,
    ports: list(s.ports, 10).map(port).filter(Boolean),
    ...(p ? { port: p, url: `http://localhost:${p}/` } : {}),
  }
}

export function cleanStatus(r, catalog) {
  return {
    configs: list(r?.configs, 20)
      .map((c) => ({
        name: text(c?.name, 100),
        command: text(c?.command, 2000),
        source: text(c?.source, 100),
        port: port(c?.port),
        install: text(c?.install?.command) || undefined,
        needs: list(c?.needs, 5).filter((id) => catalog.has(id)),
      }))
      .filter((c) => c.name && c.command),
    warning: text(r?.warning, 1000) || undefined,
    servers: list(r?.servers, 50).map(cleanServer).filter(Boolean),
  }
}

export function createPreview({ shell, workspace, packs, registries, agentTool }) {
  async function run(command, arg, wait = 60_000) {
    const r = await shell(workspace, `${CLANK_PREVIEW} ${command} ${sq(JSON.stringify(arg))}`, { wait })
    let out
    try {
      out = JSON.parse(r.output.trim().split("\n").at(-1))
    } catch {
      throw new UserError(r.output.trim().slice(-500) || "The server's preview tool didn't answer. Is clank's server up to date?", 502)
    }
    if (out.error) throw new UserError(text(out.error, 1000), 409)
    return out
  }

  const installed = (id) => Boolean(packs.view().packs.find((p) => p.id === id)?.installed)

  return {
    async status(input) {
      const dir = previewDir(workspace, input)
      const s = cleanStatus(await run("status", { dir }), packs.catalog)
      const { packs: all, job } = packs.view()
      const packInfo = (id) => all.find((p) => p.id === id)
      return {
        dir,
        ...s,
        configs: s.configs.map((c) => ({ ...c, needs: c.needs.filter((id) => !installed(id)) })),
        servers: s.servers.map((x) => ({ ...x, here: x.dir === dir })),
        browser: { installed: installed(BROWSER_PACK), size: packInfo(BROWSER_PACK)?.size ?? "" },
        agentTool: agentTool(),
        job: job && { id: job.id, action: job.action, status: job.status, error: job.error, log: job.log.slice(-6) },
      }
    },
    /** The packs a preview needs: the browser, and what the project's server runs on. */
    setup(needs) {
      const also = list(needs, 5).filter((id) => packs.catalog.has(id) && !installed(id))
      const ids = [...(installed(BROWSER_PACK) ? [] : [BROWSER_PACK]), ...also]
      if (!ids.length) throw new UserError("Everything is installed already", 409)
      packs.install(ids[0], { also: ids.slice(1) })
      return { installing: ids }
    },
    /** The project's own dependencies, with the package registries open for the length of it. */
    install({ dir: input, name }) {
      const dir = previewDir(workspace, input)
      packs.job("prepare", dir.slice(dir.lastIndexOf("/") + 1), `${CLANK_PREVIEW} install ${sq(JSON.stringify({ dir, name: text(name, 100) }))}`, registries())
      return { installing: true }
    },
    async start({ dir: input, name, command, port: p }) {
      const dir = previewDir(workspace, input)
      const arg = command === undefined ? { dir, name: text(name, 100), force: true } : { dir, command: text(command, 2000), port: port(p) }
      return { server: cleanServer((await run("start", arg)).server) }
    },
    async stop({ id }) {
      if (!ID_RE.test(String(id))) throw new UserError("No such server")
      await run("stop", { id })
      return { stopped: id }
    },
    async logs(id) {
      if (!ID_RE.test(String(id))) throw new UserError("No such server")
      const r = await run("logs", { id, lines: 300 })
      return { server: cleanServer(r.server), log: text(r.log, 200_000) }
    },
    async open({ url }) {
      const r = await run("open", { url })
      return { target: /^[A-Za-z0-9-]{1,64}$/.test(String(r.target)) ? r.target : undefined }
    },
  }
}
