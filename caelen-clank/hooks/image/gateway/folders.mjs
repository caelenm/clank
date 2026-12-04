// Settings → Folders, on Windows: the folders on your PC the agent may use. Nothing else on the
// disk is visible to it.
//
// The gateway can't grant a folder by itself. It asks the host helper (windows/clank-host.ps1, a
// small program running as you on Windows, reached at CLANK_HOST_URL with CLANK_HOST_TOKEN), and
// the helper opens Windows' own folder picker. The path comes from what you pick there, never from
// the gateway or the agent. The helper then mounts the folder at /workspace/folders/<name> and
// restarts the agent's container. The agent's container has no route to the helper.
import { UserError } from "./settings.mjs"

export const FOLDERS_ROOT = "/workspace/folders"

export function createFolders({ url, token, log = console, fetchImpl = (...a) => globalThis.fetch(...a) }) {
  const available = Boolean(url && token)
  async function call(method, path, body, timeoutMs = 10_000) {
    if (!available) throw new UserError("Folders are managed by the Windows app; this clank has none.", 404)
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
      throw new UserError("The clank app on Windows isn't answering. Open clank from the Start menu, then try again.", 503)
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
    /** Opens the folder picker on Windows; waits while you choose (up to 10 minutes). */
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
  }
}
