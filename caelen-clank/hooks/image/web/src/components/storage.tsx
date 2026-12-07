// Settings → Internet & sandbox → Storage: what is on clank's disk and may be deleted, biggest
// first: caches, installed libraries and packs, speech models, git repos and the workspace's files.
// Multi-select, delete selected, or the red bin for everything. Chats, memories, settings and
// credentials are never listed.
import { createSignal, For, onMount, Show } from "solid-js"
import { app, errorText } from "../lib/state"
import { gateway, type StorageList, type StorageObject } from "../lib/api"
import { TOP, bytesOf, topBySize } from "../lib/storage"
import { formatSize } from "./files"
import { Icon } from "./icons"
import { confirm } from "./ui"

const KIND_LABEL: Record<StorageObject["kind"], string> = {
  cache: "cache",
  home: "cache",
  library: "library",
  pack: "pack",
  model: "speech model",
  repo: "git repo",
  files: "files",
}
/** What can't be downloaded again: repos (unless pushed) and files. */
const yours = (o: StorageObject) => o.kind === "repo" || o.kind === "files"

/** "Frees 1.2 GB: 3 repos (1 with unpushed work), 2 file folders and 9 caches and downloads." */
function summary(objects: StorageObject[]) {
  const repos = objects.filter((o) => o.kind === "repo")
  const unsaved = repos.filter((o) => o.warn).length
  const files = objects.filter((o) => o.kind === "files").length
  const rest = objects.length - repos.length - files
  const parts = [
    repos.length ? `${repos.length} git ${repos.length === 1 ? "repo" : "repos"}${unsaved ? ` (${unsaved} with work that isn't pushed)` : ""}` : "",
    files ? `${files} file ${files === 1 ? "folder" : "folders"}` : "",
    rest ? `${rest} ${rest === 1 ? "cache or download" : "caches and downloads"}` : "",
  ].filter(Boolean)
  return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts[0] ?? "nothing"
}

export function StorageSection() {
  const [list, setList] = createSignal<StorageList>()
  const [selected, setSelected] = createSignal<string[]>([])
  const [expanded, setExpanded] = createSignal(false)
  const [busy, setBusy] = createSignal(false)

  const objects = () => list()?.objects ?? []
  const shown = () => (expanded() ? objects() : topBySize(objects(), TOP))
  const hidden = () => objects().length - shown().length
  const chosen = () => bytesOf(objects(), selected())
  const allShown = () => shown().length > 0 && shown().every((o) => selected().includes(o.id))

  async function load() {
    try {
      setList(await gateway.storage())
      // A selection outlives a refresh; objects that are gone do not.
      const here = new Set(objects().map((o) => o.id))
      setSelected((ids) => ids.filter((id) => here.has(id)))
    } catch (e) {
      app.toast(errorText(e), true)
    }
  }
  onMount(() => void load())

  const toggle = (id: string) => setSelected((ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]))
  const toggleShown = () => setSelected(allShown() ? [] : shown().map((o) => o.id))

  async function run(body: { ids?: string[]; all?: boolean }, verb: string) {
    setBusy(true)
    try {
      const r = await gateway.deleteStorage(body)
      setList({ objects: r.objects, total: r.total })
      setSelected([])
      const freed = r.removed.reduce((t, o) => t + o.size, 0)
      const queued = r.queued.length ? `, ${r.queued.length} on its way` : ""
      const failed = r.failed.length ? `, ${r.failed.length} failed` : ""
      app.toast(r.failed[0]?.error ?? `${verb}: freed ${formatSize(freed)}${queued}${failed}`, r.failed.length > 0)
      // Packs are removed by clank-pack, which finishes in the background.
      if (r.queued.length) setTimeout(() => void load(), 2500)
      // Deleted repos leave the repo picker and the sidebar too.
      if (r.removed.some((o) => o.id.startsWith("repo:"))) void app.refreshRepos()
    } catch (e) {
      app.toast(errorText(e), true)
    } finally {
      setBusy(false)
    }
  }

  async function removeSelected() {
    const ids = [...selected()]
    if (!ids.length) return
    const picked = objects().filter((o) => ids.includes(o.id))
    const ok = await confirm({
      title: `Delete ${ids.length} ${ids.length === 1 ? "object" : "objects"}?`,
      body: `Frees ${formatSize(chosen())}: ${summary(picked)}. ${picked.some(yours) ? "Repos and files can't be downloaded again: anything not pushed is lost." : "All of it downloads again when it is needed."}`,
      ok: "Delete",
      danger: true,
    })
    if (ok) await run({ ids }, "Deleted")
  }

  async function removeAll() {
    if (!objects().length) return
    const ok = await confirm({
      title: "Delete everything in Storage?",
      body: `Frees ${formatSize(list()?.total ?? 0)}: ${summary(objects())}. Caches, libraries, packs and models download again when needed; repos and files don't, and work that isn't pushed is lost. Chats, memories, settings and credentials are not touched.`,
      ok: "Delete all",
      danger: true,
    })
    if (ok) await run({ all: true }, "Deleted everything")
  }

  return (
    <div class="card" style={{ "font-size": "14px" }}>
      <div class="row" style={{ "justify-content": "space-between" }}>
        <b>Storage</b>
        <div class="row" style={{ gap: "6px" }}>
          <button class="btn small" disabled={busy()} title="Measure again" onClick={() => void load()}>
            <Icon name="refresh" size={14} /> Refresh
          </button>
          <button class="btn small danger" disabled={busy() || !objects().length} title="Delete everything listed here" onClick={() => void removeAll()}>
            <Icon name="trash" size={14} /> Delete all
          </button>
        </div>
      </div>
      <p class="muted" style={{ "font-size": "13px", margin: "6px 0 8px" }}>
        Git repos, files, installed libraries and packs, speech models and caches
        {list() ? `, ${formatSize(list()!.total)} in all` : ""}. Caches and downloads come back when needed; repos and files don't. Chats,
        memories, settings and credentials are not in this list and cannot be deleted from it.
      </p>
      <Show
        when={objects().length}
        fallback={<div class="muted" style={{ "font-size": "13px" }}>{list() ? "Nothing to clean up." : "Measuring…"}</div>}
      >
        <table class="tbl">
          <thead>
            <tr>
              <th style={{ width: "24px" }}>
                <input type="checkbox" aria-label="Select all shown" checked={allShown()} onChange={toggleShown} />
              </th>
              <th>Object</th>
              <th class="num">Size</th>
            </tr>
          </thead>
          <tbody>
            <For each={shown()}>
              {(o) => (
                <tr>
                  <td>
                    <input type="checkbox" aria-label={o.name} checked={selected().includes(o.id)} onChange={() => toggle(o.id)} />
                  </td>
                  <td>
                    <div class="row" style={{ gap: "6px" }}>
                      <b style={{ "font-size": "13.5px" }} class={o.kind === "repo" || o.kind === "files" ? "mono" : ""}>{o.name}</b>
                      <span class="badge">{KIND_LABEL[o.kind]}</span>
                      <Show when={o.warn}>
                        <span class="badge warn" title="Uncommitted or unpushed work">not pushed</span>
                      </Show>
                    </div>
                    <div class="muted" style={{ "font-size": "12.5px" }}>
                      {o.detail}
                    </div>
                  </td>
                  <td class="num">{formatSize(o.size)}</td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
        <Show when={hidden() > 0 || expanded()}>
          <button class="linkish" style={{ "margin-top": "8px" }} onClick={() => setExpanded(!expanded())}>
            {expanded() ? `Show the top ${TOP} only` : `Show all ${objects().length} objects`}
          </button>
        </Show>
        <div class="row" style={{ "margin-top": "10px", gap: "8px" }}>
          <button class="btn small" disabled={busy() || !selected().length} onClick={() => void removeSelected()}>
            <Icon name="trash" size={14} /> Delete selected{selected().length ? ` (${selected().length})` : ""}
          </button>
          <span class="muted" style={{ "font-size": "12.5px" }}>
            {selected().length ? `${formatSize(chosen())} selected` : "Nothing selected"}
          </span>
        </div>
      </Show>
    </div>
  )
}
