// Settings → Personalization: your name (for the greeting) and memories, short facts about you
// that every new session starts with. Only you can edit or delete them; the agent can add some
// if you let it.
import { createSignal, For, Show } from "solid-js"
import { app, errorText } from "../lib/state"
import { gateway, type Memories, type Memory } from "../lib/api"
import { relativeTime } from "../lib/format"
import { Icon } from "./icons"
import { confirm, Switch } from "./ui"

/** The profile picture from Personalization, or the first letter of the name, or "U". */
export function Avatar(props: { size?: number }) {
  const p = () => app.settings()?.personalization
  const size = () => `${props.size ?? 26}px`
  return (
    <Show
      when={p()?.avatar}
      fallback={
        <span class="avatar" style={props.size ? { width: size(), height: size(), "font-size": `${Math.round((props.size ?? 26) / 2.2)}px` } : undefined}>
          {(p()?.name?.trim()[0] ?? "U").toUpperCase()}
        </span>
      }
    >
      {(src) => <img class="avatar" src={src()} alt="" style={{ width: size(), height: size(), "object-fit": "cover", padding: 0 }} />}
    </Show>
  )
}

/** Center-crop to a square and shrink to 128 px, as a WebP (or PNG) data URL well under the gateway's limit. */
export async function squareAvatar(file: File): Promise<string> {
  if (file.size > 20 * 1024 * 1024) throw new Error("Pick an image under 20 MB")
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error("That file isn't an image this browser can read")
  })
  const side = Math.min(bitmap.width, bitmap.height)
  const canvas = document.createElement("canvas")
  canvas.width = canvas.height = 128
  canvas.getContext("2d")!.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, 128, 128)
  bitmap.close()
  const webp = canvas.toDataURL("image/webp", 0.85)
  return webp.startsWith("data:image/webp") ? webp : canvas.toDataURL("image/png")
}

function MemoryItem(props: { m: Memory; left: boolean; onChange: (m: Memories) => void }) {
  const [editing, setEditing] = createSignal(false)
  const [text, setText] = createSignal(props.m.text)
  const [repo, setRepo] = createSignal(props.m.repo ?? "")
  const act = async (fn: () => Promise<Memories>) => {
    try {
      props.onChange(await fn())
      setEditing(false)
    } catch (e) {
      app.toast(errorText(e), true)
    }
  }
  return (
    <div class="mem">
      <div style={{ flex: 1, "min-width": 0 }}>
        <Show
          when={editing()}
          fallback={
            <>
              <div style={{ "font-size": "14px" }}>{props.m.text}</div>
              <div class="row" style={{ gap: "6px", "margin-top": "3px", "font-size": "12px" }}>
                <span class={`badge ${props.m.source}`}>{props.m.source === "you" ? "You" : "clank"}</span>
                <Show when={props.m.repo}><span class="badge">only in {props.m.repo}</span></Show>
                <span class="muted">{relativeTime(props.m.updated)}</span>
                <Show when={props.m.sessionID}>
                  <button class="linkish" onClick={() => app.navigate(`/s/${encodeURIComponent(props.m.sessionID!)}`)}>session</button>
                </Show>
                <Show when={props.left}><span class="muted">· left out (over the 4 KB limit)</span></Show>
              </div>
            </>
          }
        >
          <input class="input" value={text()} maxLength={200} onInput={(e) => setText(e.currentTarget.value)} />
          <input class="input" style={{ "margin-top": "6px" }} placeholder="Only in a repo (owner/name), optional" value={repo()} onInput={(e) => setRepo(e.currentTarget.value)} />
          <div class="row" style={{ "justify-content": "flex-end", "margin-top": "6px" }}>
            <button class="btn small" onClick={() => setEditing(false)}>Cancel</button>
            <button class="btn small primary" onClick={() => void act(() => gateway.updateMemory(props.m.id, { text: text(), repo: repo() }))}>Save</button>
          </div>
        </Show>
      </div>
      <Show when={!editing()}>
        <button class="icon-btn" title="Edit" onClick={() => setEditing(true)}><Icon name="pencil" size={15} /></button>
        <button class="icon-btn" title="Delete" onClick={() => void act(() => gateway.removeMemory(props.m.id))}><Icon name="trash" size={15} /></button>
      </Show>
    </div>
  )
}

export function PersonalizationPage() {
  const [data, setData] = createSignal<Memories>()
  const [name, setName] = createSignal(app.settings()?.personalization?.name ?? "")
  const [adding, setAdding] = createSignal("")
  const [repo, setRepo] = createSignal("")
  void gateway.memories().then(setData, (e) => app.toast(errorText(e), true))
  const p = () => data()?.personalization ?? app.settings()?.personalization
  async function setPrefs(patch: Record<string, unknown>) {
    try {
      const r = await gateway.setPersonalization(patch)
      app.setSettings(r.settings)
      setData(r)
    } catch (e) {
      app.toast(errorText(e), true)
    }
  }
  async function add() {
    if (!adding().trim()) return
    try {
      setData(await gateway.addMemory(adding(), repo() || undefined))
      setAdding("")
      setRepo("")
    } catch (e) {
      app.toast(errorText(e), true)
    }
  }
  async function exportMd() {
    try {
      const { markdown } = await gateway.memoriesMarkdown()
      const a = document.createElement("a")
      a.href = URL.createObjectURL(new Blob([markdown], { type: "text/markdown" }))
      a.download = "clank-memories.md"
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 1000)
    } catch (e) {
      app.toast(errorText(e), true)
    }
  }
  return (
    <>
      <h3>Personalization</h3>
      <div class="field">
        <label>Your name</label>
        <div class="row">
          <input style={{ flex: 1, width: "auto" }} value={name()} maxLength={60} placeholder="Used in the greeting" onInput={(e) => setName(e.currentTarget.value)} />
          <button class="btn" onClick={() => void setPrefs({ name: name() })}>Save</button>
        </div>
        <span class="hint">Shown in the greeting and at the bottom of the sidebar.</span>
      </div>
      <div class="field">
        <label>Profile picture</label>
        <div class="row">
          <Avatar size={44} />
          <label class="btn small" style={{ cursor: "pointer" }}>
            Choose image…
            <input
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              style={{ display: "none" }}
              onChange={async (e) => {
                const file = e.currentTarget.files?.[0]
                e.currentTarget.value = ""
                if (!file) return
                try {
                  await setPrefs({ avatar: await squareAvatar(file) })
                } catch (err) {
                  app.toast(errorText(err), true)
                }
              }}
            />
          </label>
          <Show when={p()?.avatar}>
            <button class="btn small" onClick={() => void setPrefs({ avatar: "" })}>Remove</button>
          </Show>
        </div>
        <span class="hint">Stays on your own server; it isn't sent to the model.</span>
      </div>
      <div class="card">
        <div class="row" style={{ "justify-content": "space-between", "flex-wrap": "nowrap" }}>
          <div style={{ flex: 1, "min-width": 0 }}>
            <b style={{ "font-size": "14px" }}>Use memories</b>
            <div class="muted" style={{ "font-size": "13px" }}>New sessions, in Chat and Code, start with what's below. Off: none are given to the model.</div>
          </div>
          <Switch label="Use memories" on={p()?.useMemories ?? true} onChange={(on) => void setPrefs({ useMemories: on })} />
        </div>
        <div class="row" style={{ "justify-content": "space-between", "margin-top": "10px", "flex-wrap": "nowrap" }}>
          <div style={{ flex: 1, "min-width": 0 }}>
            <b style={{ "font-size": "14px" }}>Let clank save memories</b>
            <div class="muted" style={{ "font-size": "13px" }}>The agent may save a fact you told it (and says so). Off: only you can add them.</div>
          </div>
          <Switch label="Let clank save memories" on={(p()?.useMemories ?? true) && (p()?.agentMemories ?? true)} onChange={(on) => void setPrefs({ agentMemories: on })} />
        </div>
      </div>
      <div class="row" style={{ "justify-content": "space-between", margin: "14px 0 6px" }}>
        <b style={{ "font-size": "14px" }}>Memories {data() ? `(${data()!.memories.length})` : ""}</b>
        <div class="row" style={{ gap: "6px" }}>
          <button class="btn small" disabled={!data()?.memories.length} onClick={() => void exportMd()}>Export as Markdown</button>
          <button
            class="btn small danger"
            disabled={!data()?.memories.length}
            onClick={async () => {
              if (await confirm({ title: "Clear all memories?", body: "Every memory, yours and clank's, is deleted.", ok: "Clear all", danger: true })) {
                try {
                  setData(await gateway.clearMemories())
                } catch (e) {
                  app.toast(errorText(e), true)
                }
              }
            }}
          >
            Clear all
          </button>
        </div>
      </div>
      <div class="row" style={{ "margin-bottom": "6px" }}>
        <input class="input" style={{ flex: 2, width: "auto" }} placeholder="Add a memory, e.g. Prefers uv over pip" maxLength={200} value={adding()} onInput={(e) => setAdding(e.currentTarget.value)} onKeyDown={(e) => e.key === "Enter" && void add()} />
        <input class="input" style={{ flex: 1, width: "auto" }} placeholder="owner/repo (optional)" value={repo()} onInput={(e) => setRepo(e.currentTarget.value)} />
        <button class="btn primary" onClick={() => void add()}>Add</button>
      </div>
      <div class="memory-list">
        <For each={data()?.memories} fallback={<div class="muted" style={{ "font-size": "13px", padding: "8px 2px" }}>No memories yet.</div>}>
          {(m) => <MemoryItem m={m} left={data()!.left.includes(m.id)} onChange={setData} />}
        </For>
      </div>
    </>
  )
}
