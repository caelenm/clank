// Settings → Folders (the Windows, Mac and Linux apps): the folders on this computer the agent may use.
// Nothing else on the disk is visible to it. Adding one opens the system's own folder picker, so only you choose
// the path; clank mounts it at /workspace/folders/<name> and restarts the agent.
import { createResource, createSignal, For, Show } from "solid-js"
import { app, errorText } from "../lib/state"
import { gateway, type Folder } from "../lib/api"
import { Icon } from "./icons"
import { confirm } from "./ui"

/** After a change the agent's container (and the gateway) restart: wait for the gateway, then reload. */
async function waitAndReload() {
  app.toast("Restarting clank with the new folders…")
  await new Promise((r) => setTimeout(r, 3000))
  for (let i = 0; i < 60; i++) {
    const ok = await fetch("/clank/api/health", { credentials: "same-origin" }).then((r) => r.ok, () => false)
    if (ok) return location.reload()
    await new Promise((r) => setTimeout(r, 1500))
  }
  location.reload()
}

const HOSTS = {
  windows: { system: "Windows", computer: "PC", reopen: "from the Start menu" },
  mac: { system: "macOS", computer: "Mac", reopen: "from Applications" },
  // The helper opens the desktop's own folder chooser (zenity, kdialog or yad).
  linux: { system: "Your desktop", computer: "computer", reopen: "from your app menu" },
}
const host = () => HOSTS[app.settings()?.hostOS ?? "windows"] ?? HOSTS.windows
const system = () => host().system
const reopen = () => host().reopen

export function FoldersPage() {
  const [list, { refetch }] = createResource(() => gateway.folders())
  const [busy, setBusy] = createSignal<string>()
  const [msg, setMsg] = createSignal<string>()

  const restartWarning = "The agent restarts to pick up the change: running chats stop, and you can continue them after."

  async function add(mode: "ro" | "rw") {
    if (!(await confirm({ title: "Add a folder", body: `${system()} will ask which folder to share. ${restartWarning}`, ok: "Choose folder…" }))) return
    setMsg(undefined)
    setBusy("add")
    try {
      const r = await gateway.addFolder(mode)
      if (!r.added) return setMsg("No folder chosen.")
      if (r.restarting) return void waitAndReload()
      void refetch()
    } catch (e) {
      setMsg(errorText(e))
    } finally {
      setBusy(undefined)
    }
  }

  async function change(f: Folder, mode: "ro" | "rw") {
    if (!(await confirm({ title: mode === "rw" ? "Allow changes" : "Make read-only", body: `${f.path}\n\n${restartWarning}` }))) return
    setBusy(f.name)
    try {
      if ((await gateway.setFolderMode(f.name, mode)).restarting) return void waitAndReload()
      void refetch()
    } catch (e) {
      setMsg(errorText(e))
    } finally {
      setBusy(undefined)
    }
  }

  async function remove(f: Folder) {
    if (!(await confirm({ title: "Stop sharing this folder", body: `${f.path}\n\nThe agent loses access to it; the folder itself is not touched. ${restartWarning}`, ok: "Stop sharing", danger: true }))) return
    setBusy(f.name)
    try {
      if ((await gateway.removeFolder(f.name)).restarting) return void waitAndReload()
      void refetch()
    } catch (e) {
      setMsg(errorText(e))
    } finally {
      setBusy(undefined)
    }
  }

  return (
    <>
      <h3>Folders</h3>
      <p class="lede">
        The folders on this {host().computer} that the agent may use. It sees nothing else on your disk. Each one appears to the agent as{" "}
        <span class="mono">/workspace/folders/&lt;name&gt;</span>. Read-only folders can be read but not changed.
      </p>
      <Show when={msg()}>{(m) => <div class="notice err">{m()}</div>}</Show>
      <Show when={!list.error} fallback={<div class="notice err">{errorText(list.error)}</div>}>
        <Show when={list()?.folders.length} fallback={<div class="card muted" style={{ "margin-bottom": "14px" }}>{list.loading ? "Loading…" : "No folders shared. The agent works only in its own workspace."}</div>}>
          <div style={{ display: "grid", gap: "8px", "margin-bottom": "14px" }}>
            <For each={list()!.folders}>
              {(f) => (
                <div class="card row" style={{ "justify-content": "space-between", gap: "10px", "flex-wrap": "wrap" }}>
                  <div style={{ "min-width": "0" }}>
                    <div class="row" style={{ gap: "6px" }}>
                      <Icon name="folder" size={16} /> <strong>{f.name}</strong>
                      <span class="hint">{f.mode === "rw" ? "read and write" : "read-only"}</span>
                    </div>
                    <div class="hint mono" style={{ "word-break": "break-all" }}>{f.path}</div>
                  </div>
                  <div class="row" style={{ gap: "6px" }}>
                    <button class="btn small" disabled={Boolean(busy())} onClick={() => void change(f, f.mode === "rw" ? "ro" : "rw")}>
                      {f.mode === "rw" ? "Make read-only" : "Allow changes"}
                    </button>
                    <button class="btn small danger" disabled={Boolean(busy())} onClick={() => void remove(f)}>Stop sharing</button>
                  </div>
                </div>
              )}
            </For>
          </div>
        </Show>
      </Show>
      <div class="row" style={{ gap: "8px" }}>
        <button class="btn primary" disabled={Boolean(busy())} onClick={() => void add("rw")}>
          <Icon name="plus" size={16} /> {busy() === "add" ? `Waiting for ${system()}…` : "Add folder"}
        </button>
        <button class="btn" disabled={Boolean(busy())} onClick={() => void add("ro")}>Add read-only folder</button>
      </div>
      <h3 style={{ "margin-top": "28px" }}>This window</h3>
      <p class="lede">Signed in because it was opened {reopen()}. Signing out locks it until you open clank again.</p>
      <button class="btn small" onClick={() => void gateway.signOut().then(() => location.reload())}>Sign out</button>
    </>
  )
}
