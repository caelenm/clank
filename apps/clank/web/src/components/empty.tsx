import { createMemo, createSignal, For, Show } from "solid-js"
import { app, WORKSPACE } from "../lib/state"
import { greeting, repoName } from "../lib/format"
import { Glyph, Icon, Mascot } from "./icons"
import { Composer } from "./composer"
import { RepoPicker } from "./chips"
import { openSettings } from "./settings"
import { IncognitoBanner, IncognitoToggle } from "./incognito"

export function EmptyState() {
  const [picker, setPicker] = createSignal(false)
  const workspaces = createMemo(() => app.repos().slice(0, 3))
  const others = createMemo(() =>
    [...app.busy()]
      .map(([id, state]) => ({ id, state, info: app.data.session.get(id) }))
      .filter((x) => x.info)
      .slice(0, 4),
  )
  const noEndpoint = () => app.settings() && !(app.settings()!.endpoints ?? []).some((e) => e.baseURL)
  const chat = () => app.prefs.surface === "chat"
  return (
    <>
      <div class="topbar">
        <Show when={app.prefs.collapsed}>
          <button class="icon-btn" title="Open sidebar" onClick={() => app.setPrefs({ collapsed: false })}>
            <Icon name="sidebar" />
          </button>
        </Show>
        <span>{app.incognito() ? (chat() ? "New incognito chat" : "New incognito session") : chat() ? "New chat" : "New session"}</span>
        <span class="spacer" />
        <IncognitoToggle />
      </div>
      <IncognitoBanner />
      <div class={`empty ${chat() ? "chat" : ""}`}>
        <div class="greeting">
          <Glyph />
          <span>{greeting()}{app.settings()?.personalization?.name ? `, ${app.settings()!.personalization!.name}` : ""}</span>
        </div>
        <Show when={!chat()}>
        <div class="env-card" style={{ "margin-top": "34px" }}>
          <Mascot class="mascot" />
          <Show when={!app.prefs.dir && workspaces().length}><div class="env-ask">Pick where to work</div></Show>
          <For each={workspaces()}>
            {(r) => (
              <button class={`env-row ${app.prefs.dir === r.dir ? "selected" : ""}`} onClick={() => app.setPrefs({ dir: r.dir })}>
                <Icon name={app.prefs.dir === r.dir ? "check" : "monitor"} />
                <span>{repoName(r.dir, app.settings()?.workspace)}</span>
                <span class="sub">· {r.branch}</span>
              </button>
            )}
          </For>
          <button class={`env-row ${workspaces().length ? "sep" : ""} ${app.prefs.dir === WORKSPACE || (!app.prefs.dir && !workspaces().length) ? "selected" : ""}`} onClick={() => app.setPrefs({ dir: WORKSPACE })}>
            <Icon name={app.prefs.dir === WORKSPACE ? "check" : "box"} />
            <span>Container</span>
            <span class="sub">{app.settings()?.offline ? "· fully offline" : app.settings()?.egress === "registries" ? "· registries only" : app.settings()?.internet ? "· internet on" : "· internet off"}</span>
          </button>
          <button class="env-row choose" onClick={() => setPicker(true)}>
            <span>Choose environment</span>
            <Icon name="caret" size={14} />
          </button>
        </div>
        </Show>
        <Show when={noEndpoint()}>
          <button class="wait-card" onClick={() => openSettings("endpoint")}>
            <span class="label">Set up</span> a model endpoint to start
          </button>
        </Show>
        <Show when={chat()}>
          <div class="chat-start">
            <Composer />
          </div>
        </Show>
        <For each={chat() ? [] : others()}>
          {(o) => (
            <button class="wait-card" onClick={() => app.navigate(`/s/${encodeURIComponent(o.id)}`)}>
              <span class={`label ${o.state === "running" ? "running" : ""}`}>{o.state === "waiting" ? "Waiting" : "Running"}</span>
              <span>{o.info!.title ?? "Untitled"}</span>
            </button>
          )}
        </For>
      </div>
      <Show when={!chat()}>
        <div class="dock">
          <div class="column">
            <Composer />
          </div>
        </div>
      </Show>
      <Show when={picker()}>
        <RepoPicker onClose={() => setPicker(false)} />
      </Show>
    </>
  )
}
