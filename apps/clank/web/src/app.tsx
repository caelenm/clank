import { createMediaQuery } from "./lib/media"
import { createEffect, For, Match, onCleanup, onMount, Switch } from "solid-js"
import { app, sessionTitle } from "./lib/state"
import { Sidebar } from "./components/sidebar"
import { EmptyState } from "./components/empty"
import { SessionView } from "./components/session"
import { SettingsHost } from "./components/settings"
import { FilesView } from "./components/files"
import { CoworkView } from "./components/cowork"
import { AutomationsView } from "./components/automations"
import { ImagesView } from "./components/images"
import { AskHost, ChoiceHost, ConfirmHost } from "./components/ui"
import { watchRequests } from "./components/assist"

export function App() {
  const narrow = createMediaQuery("(max-width: 760px)")
  onMount(() => {
    // Phones start with the drawer closed.
    if (narrow()) app.setPrefs({ collapsed: true })
    const escape = (e: KeyboardEvent) => {
      if (narrow() && !app.prefs.collapsed && e.key === "Escape" && !e.defaultPrevented && !e.isComposing) {
        closeOnNarrow()
        document.querySelector<HTMLElement>('.topbar [title="Open sidebar"]')?.focus()
      }
    }
    document.addEventListener("keydown", escape)
    onCleanup(() => document.removeEventListener("keydown", escape))
    void app.start()
    watchRequests()
  })
  // Keep the tab title useful.
  createEffect(() => {
    const r = app.route()
    const title = r.name === "session" ? sessionTitle(r.id) : undefined
    const waiting = app.busy().size
    document.title = `${waiting ? `(${waiting}) ` : ""}${title ? `${title} · ` : ""}clank`
  })
  const closeOnNarrow = () => narrow() && app.setPrefs({ collapsed: true })
  return (
    <div class={`app ${app.prefs.collapsed ? "collapsed" : ""}`}>
      <aside inert={app.prefs.collapsed} class="sidebar" aria-label="Sessions">
        <Sidebar onNavigate={closeOnNarrow} />
      </aside>
      <div class="scrim" onClick={() => app.setPrefs({ collapsed: true })} />
      <main inert={narrow() && !app.prefs.collapsed} class="main">
        <Switch>
          <Match when={app.route().name === "session" && (app.route() as { id: string }).id} keyed>
            {(id) => <SessionView id={id} />}
          </Match>
          <Match when={app.route().name === "files"}>
            <FilesView />
          </Match>
          <Match when={app.route().name === "cowork"}>
            <CoworkView />
          </Match>
          <Match when={app.route().name === "images"}>
            <ImagesView />
          </Match>
          <Match when={app.route().name === "automations"}>
            <AutomationsView />
          </Match>
          <Match when={app.route().name === "new"}>
            <EmptyState />
          </Match>
        </Switch>
      </main>
      <SettingsHost />
      <ConfirmHost />
      <ChoiceHost />
      <AskHost />
      <div class="toast-wrap" aria-live="polite">
        <For each={app.toasts()}>{(t) => <div class={`toast ${t.error ? "err" : ""}`}>{t.text}</div>}</For>
      </div>
    </div>
  )
}
