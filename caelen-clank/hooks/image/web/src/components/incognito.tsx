// Incognito, the ghost at the top right: the next session leaves nothing behind. It works in a
// folder in the server's RAM, isn't listed, searched or remembered, and is deleted with its folder
// when you leave it; Usage keeps only its cost, as "Untitled".
import { Show } from "solid-js"
import { app, isIncognitoSession } from "../lib/state"
import { Icon } from "./icons"
import { confirm } from "./ui"

/** The ghost button. In an incognito session, turning it off ends (deletes) that session. */
export function IncognitoToggle(props: { sessionID?: string }) {
  const inSession = () => Boolean(props.sessionID && isIncognitoSession(app.data.session.get(props.sessionID) as never))
  async function toggle() {
    if (app.incognito() && inSession()) {
      const ok = await confirm({
        title: "Leave incognito?",
        body: "This session is deleted with everything in its folder. Only what it cost stays in Usage, as Untitled.",
        ok: "Delete and leave",
        danger: true,
      })
      if (!ok) return
    }
    app.setIncognito(!app.incognito())
    if (!app.incognito()) return
    app.toast("Incognito: the next session is not saved")
    // From a normal session, turning it on starts a new (incognito) one.
    if (props.sessionID && !inSession()) app.navigate("/")
  }
  return (
    <button
      class={`icon-btn incognito-btn ${app.incognito() ? "on" : ""}`}
      title={app.incognito() ? "Incognito is on: nothing from this session is saved. Click to turn it off." : "Incognito: start a session that leaves nothing behind"}
      aria-pressed={app.incognito()}
      onClick={() => void toggle()}
    >
      <Icon name="ghost" />
    </button>
  )
}

/** A strip under the top bar while incognito is on. */
export function IncognitoBanner(props: { sessionID?: string }) {
  return (
    <Show when={app.incognito()}>
      <div class="incognito-banner" role="status">
        <Icon name="ghost" size={15} />
        <span>
          {props.sessionID
            ? "Incognito: this session is deleted when you leave it. Its files live in memory only."
            : "Incognito: nothing from the next session is saved. It works in a scratch folder in memory, not in your repos."}
        </span>
      </div>
    </Show>
  )
}
