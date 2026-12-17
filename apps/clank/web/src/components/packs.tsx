// Settings → Packs (toolchains installed into /opt/packages without rebuilding the image) and
// Settings → Doctor (what's working and what isn't, each with a fix).
import { createResource, createSignal, For, onCleanup, Show } from "solid-js"
import { app, errorText } from "../lib/state"
import { gateway, type DoctorRow, type Pack, type Packs } from "../lib/api"
import { relativeTime } from "../lib/format"
import { Icon } from "./icons"
import { confirm } from "./ui"

/** The lines to add to docker-compose.yml for a host action. */
export function hostActionLines(id: string) {
  if (id === "kvm") return "    devices:\n      - /dev/kvm:/dev/kvm"
  const mem = /^memory:(\d+)g$/i.exec(id)
  if (mem) return `    mem_limit: ${mem[1]}g`
  return ""
}

function PackCard(props: { pack: Pack; busy: boolean; onInstall: (keep: boolean) => void; onRemove: () => void; onKeep: (keep: boolean) => void }) {
  const [keep, setKeep] = createSignal(props.pack.keptHosts.length > 0)
  const [hostsOpen, setHostsOpen] = createSignal(false)
  const p = () => props.pack
  const update = () => p().installed && p().installed!.version !== p().version
  return (
    <div class="card pack-card">
      <div class="row" style={{ "justify-content": "space-between", "flex-wrap": "nowrap", "align-items": "flex-start" }}>
        <div style={{ "min-width": 0 }}>
          <b style={{ "font-size": "14.5px" }}>{p().title}</b>{" "}
          <span class="muted" style={{ "font-size": "12.5px" }}>
            {p().installed ? `${p().installed!.version} installed` : p().version}
            {p().size ? ` · ${p().size}` : ""}
          </span>
          <div class="muted" style={{ "font-size": "13px", "margin-top": "2px" }}>{p().description}</div>
          <Show when={p().bin.length}>
            <div class="muted mono" style={{ "font-size": "12px", "margin-top": "4px" }}>{p().bin.join(" · ")}</div>
          </Show>
        </div>
        <div class="row" style={{ gap: "6px", "flex-wrap": "nowrap" }}>
          <Show when={!p().installed || update()}>
            <button class="btn small primary" disabled={props.busy} onClick={() => props.onInstall(keep())}>{update() ? `Update to ${p().version}` : "Install"}</button>
          </Show>
          <Show when={p().installed}>
            <button class="btn small danger" disabled={props.busy} onClick={props.onRemove}>Remove</button>
          </Show>
        </div>
      </div>
      <div class="pack-meta">
        <Show when={p().requires.length}>
          <span>Requires {p().requires.join(", ")}</span>
        </Show>
        <Show when={p().egress.length}>
          <button class="linkish" onClick={() => setHostsOpen(!hostsOpen())}>Downloads from {p().egress.length} host(s)</button>
        </Show>
      </div>
      <Show when={hostsOpen()}>
        <div class="muted mono" style={{ "font-size": "12px" }}>{p().egress.join(", ")}</div>
        <div class="muted" style={{ "font-size": "12px" }}>Opened in the egress proxy only while the install runs.</div>
      </Show>
      <Show when={p().registries.length}>
        <label class="row" style={{ gap: "6px", "font-size": "13px", "margin-top": "6px" }}>
          <input
            type="checkbox"
            checked={keep()}
            onChange={(e) => {
              setKeep(e.currentTarget.checked)
              if (p().installed) props.onKeep(e.currentTarget.checked)
            }}
          />
          Keep <span class="mono" style={{ "font-size": "12px" }}>{p().registries.join(", ")}</span> reachable for builds, even with internet off
        </label>
      </Show>
      <For each={p().hostActions}>
        {(h) => (
          <div class="host-action">
            <div style={{ "font-size": "13px" }}>
              <b>Host action{h.optional ? " (optional)" : ""}:</b> {h.why}. A container can't do this for itself; add to the <span class="mono">server</span> service in{" "}
              <span class="mono">apps/clank/umbrel/docker-compose.yml</span>, then reinstall clank:
            </div>
            <pre class="tool-pre" style={{ margin: "6px 0 0" }}>{hostActionLines(h.id)}</pre>
          </div>
        )}
      </For>
    </div>
  )
}

export function PacksPage() {
  const [documents, {refetch: refreshDocuments}] = createResource(gateway.documents)
  async function installDocuments() {
    if (!await confirm({title:"Install LaTeX?", body:"On the next launch Clank will download a larger server image with TeX Live and latexmk.", ok:"Schedule install"})) return
    try {
      await gateway.installDocuments()
      await refreshDocuments()
    } catch (e) { app.toast(errorText(e), true) }
  }
  const [data, setData] = createSignal<Packs>()
  const [error, setError] = createSignal<string>()
  let timer: ReturnType<typeof setInterval> | undefined
  const load = async (refresh = true) => {
    try {
      const next = await gateway.packs(refresh)
      setData(next)
      setError(undefined)
      const running = next.job?.status === "running"
      if (running && !timer) timer = setInterval(() => void load(false), 1000)
      if (!running && timer) {
        clearInterval(timer)
        timer = undefined
        void load(true)
      }
    } catch (e) {
      setError(errorText(e))
    }
  }
  void load()
  onCleanup(() => timer && clearInterval(timer))
  const act = async (fn: () => Promise<Packs>) => {
    try {
      setData(await fn())
      void load(false)
    } catch (e) {
      app.toast(errorText(e), true)
    }
  }
  const busy = () => data()?.job?.status === "running"
  return (
    <>
      <h3>Packs</h3>
      <Show when={!documents.error && documents()?.installed === false}>
        <Show when={!documents()?.pending} fallback={<p>LaTeX installation scheduled. Restart Clank through its launcher.</p>}>
          <button class="btn small" onClick={installDocuments}>Install LaTeX on next launch</button>
        </Show>
      </Show>
      <p class="lede">
        Toolchains the agent can use, installed into <span class="mono">/opt/packages</span> without rebuilding clank. Downloads are checked against pinned checksums,
        and a pack's hosts are opened only while it installs. The agent can run <span class="mono">clank-pack</span> too.
      </p>
      <Show when={error()}>{(e) => <div class="notice err">{e()}</div>}</Show>
      <Show when={data()?.job}>
        {(j) => (
          <div class={`notice ${j().status === "failed" ? "err" : j().status === "done" ? "ok" : ""}`}>
            <div class="row" style={{ "justify-content": "space-between" }}>
              <b>
                {j().action === "install" ? "Installing" : "Removing"} {j().id}: {j().status === "running" ? "running…" : j().status === "done" ? "done" : `failed: ${j().error}`}
              </b>
              <Show when={j().status === "running"}><span class="spinner" /></Show>
            </div>
            <pre class="tool-pre pack-log">{j().log.slice(-12).join("\n")}</pre>
          </div>
        )}
      </Show>
      <Show when={data()} fallback={<div class="muted">Loading…</div>}>
        <For each={data()!.packs} fallback={<div class="muted">No packs in this build.</div>}>
          {(p) => (
            <PackCard
              pack={p}
              busy={busy()}
              onInstall={(keep) => act(() => gateway.installPack(p.id, keep))}
              onRemove={async () => {
                if (await confirm({ title: `Remove ${p.title}?`, body: "Its folder and commands are deleted. You can install it again.", ok: "Remove", danger: true })) void act(() => gateway.removePack(p.id))
              }}
              onKeep={(keep) => void act(() => gateway.keepPackHosts(p.id, keep))}
            />
          )}
        </For>
      </Show>
    </>
  )
}

// ---------------------------------------------------------------------------------------------

export function DoctorPage(props: { open: (page: string) => void }) {
  const [rows, { refetch }] = createResource(() => gateway.doctor().then((r) => r.rows))
  const [denialsOpen, setDenialsOpen] = createSignal(false)
  async function fix(r: DoctorRow) {
    const f = r.fix!
    if (f.page) return props.open(f.page)
    try {
      if (f.egress) app.setSettings(await gateway.setEgress(f.egress))
      if (f.pack) await gateway.installPack(f.pack)
      if (f.command) {
        // The clipboard API needs HTTPS; over plain http the command is shown to select instead.
        if (!navigator.clipboard) return app.toast("Select the command shown and copy it")
        await navigator.clipboard.writeText(f.command)
      }
      app.toast(f.command ? "Copied" : "Done")
      setTimeout(() => void refetch(), 1500)
    } catch (e) {
      app.toast(errorText(e), true)
    }
  }
  return (
    <>
      <div class="row" style={{ "justify-content": "space-between" }}>
        <h3>Doctor</h3>
        <button class="btn small" disabled={!rows()} onClick={() => {
          // Deliberately omit details, endpoint names, paths, URLs, commands and denial logs.
          const report = { generated: new Date().toISOString(), checks: rows()?.map(({ id, status }) => ({ check: id.split("-")[0], status })),
            endpoints: app.settings()?.endpoints.map(e => ({ hosting: e.hosting, models: e.models.length,
              efficiency: e.efficiency, savingsMode: e.savingsMode, compactorConfigured: !!e.compactor })) }
          const link = document.createElement("a")
          link.href = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }))
          link.download = "clank-doctor.json"
          link.click()
          setTimeout(() => URL.revokeObjectURL(link.href), 1000)
        }}>Download status report</button>
        <button class="btn small" disabled={rows.loading} onClick={() => void refetch()}>
          <Icon name="refresh" size={14} /> {rows.loading ? "Checking…" : "Check again"}
        </button>
      </div>
      <p class="lede">What clank can reach and run right now.</p>
      <Show when={rows.error}><div class="notice err">{errorText(rows.error)}</div></Show>
      <For each={rows()}>
        {(r) => (
          <div class={`doctor-row ${r.status}`}>
            <span class="doctor-dot" title={r.status} />
            <div style={{ flex: 1, "min-width": 0 }}>
              <b style={{ "font-size": "14px" }}>{r.title}</b>
              <div class="muted" style={{ "font-size": "13px", "white-space": "pre-wrap" }}>{r.detail}</div>
              <Show when={r.denials?.length}>
                <button class="linkish" onClick={() => setDenialsOpen(!denialsOpen())}>{denialsOpen() ? "Hide" : "Show"} recent refusals</button>
                <Show when={denialsOpen()}>
                  <table class="tbl" style={{ "margin-top": "4px" }}>
                    <tbody>
                      <For each={r.denials}>
                        {(d) => (
                          <tr>
                            <td class="mono" style={{ "font-size": "12px" }}>{d.host}</td>
                            <td class="muted" style={{ "font-size": "12px" }}>{d.method}</td>
                            <td class="muted num" style={{ "font-size": "12px" }}>{relativeTime(d.time)}</td>
                          </tr>
                        )}
                      </For>
                    </tbody>
                  </table>
                </Show>
              </Show>
              <Show when={r.fix?.command}>
                <pre class="tool-pre" style={{ "margin-top": "6px", "user-select": "all" }}>{r.fix!.command}</pre>
              </Show>
            </div>
            <Show when={r.fix}>
              <button class="btn small" onClick={() => void fix(r)}>{r.fix!.label}</button>
            </Show>
          </div>
        )}
      </For>
    </>
  )
}
