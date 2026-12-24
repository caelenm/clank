// Settings → Plugins: add and remove plugins of skills; and the sidebar's Plugins menu, whose
// skills go into the composer as /name.
import { createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { app, errorText } from "../lib/state"
import { gateway, type Plugins } from "../lib/api"
import { installedSkills, insertIntoComposer, setInstalledSkills } from "../lib/skills"
import { formatSize } from "./files"
import { Icon } from "./icons"
import { confirm, Menu } from "./ui"
import { openSettings } from "./settings"

export function PluginsPage() {
  const [data, setData] = createSignal<Plugins>()
  let timer: ReturnType<typeof setInterval> | undefined
  const apply = (d: Plugins) => {
    setData(d)
    setInstalledSkills(d.skills)
    const busy = d.plugins.some((p) => p.state === "downloading")
    if (busy && !timer) timer = setInterval(() => void load(), 1000)
    if (!busy && timer) (clearInterval(timer), (timer = undefined))
  }
  const load = () => gateway.plugins().then(apply, (e) => app.toast(errorText(e), true))
  void load()
  onCleanup(() => timer && clearInterval(timer))
  const act = (fn: () => Promise<Plugins>) => fn().then(apply, (e) => app.toast(errorText(e), true))
  return (
    <>
      <h3>Plugins</h3>
      <p class="lede">
        Plugins are sets of skills: written instructions (and their files) the agent loads when a task calls for them. Use one by typing <span class="mono">/name</span> in the message box, or from Plugins in the sidebar. The built-in ones ship with clank and are always on; each other is downloaded from its GitHub repository at a pinned commit and checked file by file, and skills that need a connector clank doesn't offer, or an API key, aren't included. A skill that uses a connector from Settings → Tools (GitHub, Linear…) says so until you connect it.
      </p>
      <For each={data()?.plugins}>
        {(p) => (
          <div class="card">
            <div class="row" style={{ "justify-content": "space-between", "flex-wrap": "nowrap" }}>
              <div style={{ "min-width": 0 }}>
                <b style={{ "font-size": "14px" }}>{p.title}</b>{" "}
                <Show when={p.readOnly}>
                  <span class="badge" title="Its agents can read and search the code but never edit, write or run commands">read-only</span>{" "}
                </Show>
                <Show when={p.repo}>
                  <span class="muted mono" style={{ "font-size": "12px" }}>{p.repo}</span>
                </Show>
                <div class="muted" style={{ "font-size": "13px" }}>{p.description}</div>
                <div class="muted" style={{ "font-size": "12px" }}>
                  {p.skills.length} skill{p.skills.length === 1 ? "" : "s"}
                  {p.agents.length ? ` · ${p.agents.length} agent${p.agents.length === 1 ? "" : "s"}` : ""}
                  {p.commands.length ? ` · ${p.commands.length} command${p.commands.length === 1 ? "" : "s"}` : ""} · {p.state === "builtin" ? "Built-in · on" : `${formatSize(p.size)} · ${p.license}`}
                </div>
                <Show when={p.agents.length && !app.settings()?.subagents?.enabled}>
                  <div class="notice warn" style={{ "margin-top": "6px", "font-size": "12.5px" }}>
                    Its skills start their own subagents: turn on subagents in{" "}
                    <a href="#" onClick={(e) => (e.preventDefault(), openSettings("agents"))}>Settings → Agents</a>.
                  </div>
                </Show>
              </div>
              {/* Built-in skills are always on: nothing to add, nothing to remove. */}
              <Show when={p.state !== "builtin"} fallback={<span class="muted" style={{ "font-size": "13px" }}>Built-in · on</span>}>
                <Show
                  when={p.state === "installed" || p.state === "outdated"}
                  fallback={
                    <button class="btn small primary" disabled={p.state === "downloading"} onClick={() => void act(() => gateway.installPlugin(p.id))}>
                      {p.state === "downloading" ? `${Math.round(((p.progress?.done ?? 0) / Math.max(1, p.progress?.total ?? 1)) * 100)}%` : "Add"}
                    </button>
                  }
                >
                  <div class="row" style={{ gap: "6px", "flex-wrap": "nowrap" }}>
                    <Show when={p.state === "outdated"}>
                      <button class="btn small" onClick={() => void act(() => gateway.installPlugin(p.id))}>Update</button>
                    </Show>
                    <button
                      class="btn small danger"
                      onClick={async () => {
                        if (await confirm({ title: `Remove ${p.title}?`, body: `Its ${p.skills.length} skill(s) are deleted. You can add it again later.`, ok: "Remove", danger: true })) void act(() => gateway.removePlugin(p.id))
                      }}
                    >
                      Remove
                    </button>
                  </div>
                </Show>
              </Show>
            </div>
            <details style={{ "margin-top": "6px", "font-size": "13px" }}>
              <summary class="muted">What it adds</summary>
              <For each={p.skills}>
                {(s) => (
                  <div style={{ margin: "4px 0" }}>
                    <span class="mono">/{s.name}</span> <span class="muted">{s.description}</span>
                    <Show when={s.needs?.length}>
                      {" "}
                      <button class="linkish" onClick={() => openSettings("tools")}>Needs: Connect {s.needs!.map((n) => n.title).join(", ")}</button>
                    </Show>
                  </div>
                )}
              </For>
              <For each={p.agents}>{(a) => <div style={{ margin: "4px 0" }}><span class="badge">agent</span> <span class="mono">{p.pluginName}:{a.name}</span> <span class="muted">{a.description}</span></div>}</For>
              <For each={p.commands}>{(c) => <div style={{ margin: "4px 0" }}><span class="badge">command</span> <span class="mono">/{p.pluginName}:{c.name}</span> <span class="muted">{c.description}</span></div>}</For>
              <Show when={p.readOnly}>
                <div style={{ margin: "4px 0" }}><span class="badge">agent</span> <span class="mono">{p.pluginName}:auditor</span> <span class="muted">clank's read-only auditor: uses these skills, never changes a file</span></div>
                <div style={{ margin: "4px 0" }}><span class="badge">command</span> <span class="mono">/{p.pluginName}:audit</span> <span class="muted">Audit a path or the whole repo with the auditor</span></div>
              </Show>
              <Show when={p.leftOut.length}>
                <div class="muted" style={{ "margin-top": "6px" }}>Not included: {p.leftOut.map((l) => `${l.name} (${l.why})`).join("; ")}</div>
              </Show>
            </details>
            <Show when={p.error}><div class="notice err" style={{ "margin-top": "6px" }}>{p.error}</div></Show>
          </div>
        )}
      </For>
    </>
  )
}

/** The sidebar's Plugins menu: installed skills by plugin; clicking one puts /name in the composer. */
export function PluginsMenu(props: { anchor: HTMLElement; onClose: () => void; onPick?: () => void }) {
  const groups = createMemo(() => {
    const by = new Map<string, { title: string; skills: string[] }>()
    for (const s of installedSkills()) {
      const g = by.get(s.plugin) ?? { title: s.pluginTitle, skills: [] }
      g.skills.push(s.name)
      by.set(s.plugin, g)
    }
    return [...by.values()]
  })
  return (
    <Menu anchor={props.anchor} onClose={props.onClose}>
      <div>
        <Show when={groups().length} fallback={<div class="menu-label">No plugins yet</div>}>
          <For each={groups()}>
            {(g) => (
              <>
                <div class="menu-label">{g.title}</div>
                <For each={g.skills}>
                  {(name) => (
                    <button class="menu-item" onClick={() => { props.onClose(); insertIntoComposer(`/${name} `); props.onPick?.() }}>
                      <Icon name="sparkle" /> <span class="mono" style={{ "font-size": "13px" }}>/{name}</span>
                    </button>
                  )}
                </For>
              </>
            )}
          </For>
        </Show>
      </div>
      <div class="menu-sep" />
      <button class="menu-item" onClick={() => { props.onClose(); openSettings("plugins") }}>
        <Icon name="plug" /> Add or remove plugins
      </button>
    </Menu>
  )
}
