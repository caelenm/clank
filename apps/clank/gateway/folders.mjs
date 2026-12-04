// Settings → Folders, on Windows, a Mac and Linux: the folders on your computer the agent may use.
// Nothing else on the disk is visible to it.
//
// The gateway can't grant a folder by itself. It asks the host helper (windows/clank-host.ps1 or
// mac/clank-host.sh (also on Linux), a small program running as you on the computer, reached at CLANK_HOST_URL with
// CLANK_HOST_TOKEN), and the helper opens the system's own folder picker. The path comes from what you pick there, never from
// the gateway or the agent. The helper then mounts the folder at /workspace/folders/<name> and
// restarts the agent's container. The agent's container has no route to the helper.
import { UserError } from "./settings.mjs"

export const FOLDERS_ROOT = "/workspace/folders"

/**
 * Settings → Resources: the agent's container's memory ("6g"), CPUs ("2", "1.5") and processes.
 * The helper checks them against the computer too (no more than it has); this checks their form,
 * so a bad value never reaches the .env. Returns the cleaned values or throws a UserError.
 */
export function checkResources({ mem, cpus, pids } = {}) {
  const out = {}
  if (mem !== undefined) {
    const m = /^([0-9]{1,4})\s*(g|gb)?$/i.exec(String(mem).trim())
    if (!m || Number(m[1]) < 1) throw new UserError("Memory: whole gigabytes, like 6g")
    out.mem = `${Number(m[1])}g`
  }
  if (cpus !== undefined) {
    const s = String(cpus).trim()
    if (!/^[0-9]{1,3}(\.[0-9])?$/.test(s) || Number(s) < 0.5) throw new UserError("CPUs: a number from 0.5, like 2 or 1.5")
    out.cpus = String(Number(s))
  }
  if (pids !== undefined) {
    const s = String(pids).trim()
    if (!/^[0-9]{3,5}$/.test(s) || Number(s) < 128 || Number(s) > 16384) throw new UserError("Processes: from 128 to 16384")
    out.pids = String(Number(s))
  }
  return out
}

export function createFolders({ url, token, hostOS = "windows", log = console, fetchImpl = (...a) => globalThis.fetch(...a) }) {
  const available = Boolean(url && token)
  const { app, reopen } = {
    mac: { app: "the Mac app", reopen: "Open clank from Applications" },
    linux: { app: "the Linux app", reopen: "Open clank from your app menu" },
  }[hostOS] ?? { app: "the Windows app", reopen: "Open clank from the Start menu" }
  async function call(method, path, body, timeoutMs = 10_000) {
    if (!available) throw new UserError("Folders are managed by the Windows, Mac and Linux apps; this clank has none.", 404)
    let res
    try {
      res = await fetchImpl(new URL(path, url), {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      log.warn?.(`host helper: ${error.message}`)
      throw new UserError(`clank's helper in ${app} isn't answering. ${reopen}, then try again.`, 503)
    }
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new UserError(String(data.error ?? `host helper answered ${res.status}`), res.status >= 500 ? 502 : res.status)
    return data
  }
  const clean = (f) => ({
    name: String(f.name ?? ""),
    path: String(f.path ?? ""),
    mode: f.mode === "rw" ? "rw" : "ro",
    mount: `${FOLDERS_ROOT}/${String(f.name ?? "")}`,
  })
  return {
    available,
    async list() {
      if (!available) return { available: false, folders: [] }
      const data = await call("GET", "/folders")
      return { available: true, folders: (data.folders ?? []).map(clean) }
    },
    /** Opens the system's folder picker; waits while you choose (up to 10 minutes). */
    async add(mode) {
      if (mode !== "ro" && mode !== "rw") throw new UserError("mode is ro or rw")
      const data = await call("POST", "/folders/pick", { mode }, 600_000)
      return { added: data.added ? clean(data.added) : undefined, restarting: Boolean(data.restarting) }
    },
    async setMode(name, mode) {
      if (mode !== "ro" && mode !== "rw") throw new UserError("mode is ro or rw")
      const data = await call("PUT", `/folders/${encodeURIComponent(name)}`, { mode })
      return { restarting: Boolean(data.restarting) }
    },
    async remove(name) {
      const data = await call("DELETE", `/folders/${encodeURIComponent(name)}`)
      return { restarting: Boolean(data.restarting) }
    },
    /** The agent's container's limits, and the most this computer has. */
    async resources() {
      const data = await call("GET", "/resources")
      return { mem: String(data.mem ?? ""), cpus: String(data.cpus ?? ""), pids: String(data.pids ?? ""), max: data.max ?? {} }
    },
    /** Changes them; the helper recreates the agent's container. */
    async setResources(body) {
      const data = await call("PUT", "/resources", checkResources(body))
      return { mem: String(data.mem ?? ""), cpus: String(data.cpus ?? ""), pids: String(data.pids ?? ""), max: data.max ?? {}, restarting: Boolean(data.restarting) }
    },
  }
}
