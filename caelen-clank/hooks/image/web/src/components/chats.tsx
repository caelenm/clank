// Settings → Internet & sandbox → Chats: deletes every chat, every Code session, or both
// (gateway/sessions.mjs). One at a time is in the sidebar, in a chat's own menu.
import { createSignal, onMount } from "solid-js"
import { app, errorText } from "../lib/state"
import { gateway, type ChatCount, type ChatKind } from "../lib/api"
import { counted, deletedText, deleteWarning } from "../lib/chats"
import { Icon } from "./icons"
import { confirm } from "./ui"

export function ChatsSection() {
  const [count, setCount] = createSignal<ChatCount>()
  const [busy, setBusy] = createSignal(false)
  const total = () => (count()?.chat ?? 0) + (count()?.code ?? 0)

  const says = () => {
    const c = count()
    return !c ? "Counting…" : total() ? `You have ${counted("all", c)}.` : "You have no chats."
  }

  onMount(() => void gateway.chatCount().then(setCount, (e) => app.toast(errorText(e), true)))

  async function remove(kind: ChatKind) {
    let now: ChatCount
    try {
      // The number you agree to is the one now, not the one from when this page opened.
      setCount((now = await gateway.chatCount()))
    } catch (e) {
      return app.toast(errorText(e), true)
    }
    const what = counted(kind, now)
    if (!what) return
    if (!(await confirm({ title: `Delete ${what}?`, body: deleteWarning(kind), ok: "Delete", danger: true }))) return
    setBusy(true)
    try {
      const r = await gateway.deleteChats(kind)
      const route = app.route()
      if (route.name === "session" && r.deleted.includes(route.id)) app.navigate("/")
      for (const id of r.deleted) app.data.session.forget(id)
      setCount(r.left)
      app.toast(deletedText(r), r.failed.length > 0)
    } catch (e) {
      app.toast(errorText(e), true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div class="card" style={{ "font-size": "14px" }}>
      <b>Chats</b>
      <p class="muted" style={{ "font-size": "13px", margin: "6px 0 10px" }}>
        {says()}{" "}
        To delete just one, use its menu in the sidebar.
      </p>
      <div class="row" style={{ gap: "8px", "flex-wrap": "wrap" }}>
        <button class="btn small" disabled={busy() || !count()?.chat} onClick={() => void remove("chat")}>Delete chats</button>
        <button class="btn small" disabled={busy() || !count()?.code} onClick={() => void remove("code")}>Delete Code sessions</button>
        <button class="btn small danger" disabled={busy() || !total()} onClick={() => void remove("all")}>
          <Icon name="trash" size={14} /> {busy() ? "Deleting…" : "Delete all chats"}
        </button>
      </div>
    </div>
  )
}
