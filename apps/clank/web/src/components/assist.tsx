import { pollVisible } from "../lib/poll"
// Cards that help the agent get what it needs, always with the user's click:
//   RequestCard  the agent asked (pack_request / egress_request) to install a pack or reach a host
//   RepoCard     what this repo seems to need: packs it uses, language versions it pins (mise),
//                and fetching its dependencies now so later builds work with internet off
import { createResource, createSignal, For, Show } from "solid-js"
import { app, errorText } from "../lib/state"
import { gateway, type AgentRequest } from "../lib/api"
import { openSettings } from "./settings"

const [requests, setRequests] = createSignal<AgentRequest[]>([])
let started = false
/** Polls the gateway for the agent's requests while the app is open. */
export function watchRequests() {
  if (started) return
  started = true
  const tick = () => gateway.requests().then((r) => setRequests(r.requests), () => {})
  void tick()
  pollVisible(tick, 2500)
}

export function RequestCard(props: { sessionID: string }) {
  const mine = () => {
    const family = new Set([props.sessionID, ...app.data.session.family(props.sessionID)])
    return requests().filter((r) => !r.sessionID || family.has(r.sessionID))
  }
  const [busy, setBusy] = createSignal(false)
  async function decide(r: AgentRequest, decision: "allow" | "deny") {
    setBusy(true)
    try {
      const res = await gateway.decideRequest(r.id, decision)
      setRequests(res.requests)
      if (decision === "allow") app.toast(r.type === "pack" ? `Installing ${r.pack}…` : `${r.host} allowed`)
    } catch (e) {
      app.toast(errorText(e), true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Show when={mine()[0]}>
      {(r) => (
        <div class="perm" role="alertdialog" aria-label="The agent asks">
          <div class="perm-head">
            <span class="what">{r().type === "pack" ? `Install the ${r().pack} pack?` : `Allow ${r().host}?`}</span>
            <Show when={mine().length > 1}><span class="muted">1 of {mine().length}</span></Show>
          </div>
          <div class="muted" style={{ "font-size": "13.5px" }}>
            The agent asks: “{r().reason || "no reason given"}”
            {r().type === "egress" ? " The host becomes reachable on ports 80 and 443, in every session, until you remove it in Settings → Internet & sandbox." : " Its downloads are checked against pinned checksums."}
          </div>
          <div class="perm-actions">
            <button class="btn primary" disabled={busy()} onClick={() => void decide(r(), "allow")}>{r().type === "pack" ? "Install" : "Allow"}</button>
            <button class="btn" disabled={busy()} onClick={() => void decide(r(), "deny")}>Deny</button>
          </div>
        </div>
      )}
    </Show>
  )
}

const DISMISSED = "clank.repo-card.dismissed"
const dismissed = (): Record<string, string> => {
  try {
    return JSON.parse(localStorage.getItem(DISMISSED) ?? "{}")
  } catch {
    return {}
  }
}

export function RepoCard(props: { dir: string }) {
  const [hidden, setHidden] = createSignal(false)
  const [info, { refetch }] = createResource(
    () => props.dir,
    (dir) => gateway.detect(dir).catch(() => undefined),
  )
  const missing = () => info()?.packs.filter((p) => !p.installed) ?? []
  const versions = () => info()?.versions ?? []
  const key = () => JSON.stringify([missing().map((p) => p.id), versions().map((v) => `${v.tool}@${v.version}`)])
  const show = () => !hidden() && info() && (missing().length || versions().length) && dismissed()[props.dir] !== key()
  const run = async (fn: () => Promise<unknown>, started: string) => {
    try {
      await fn()
      app.toast(`${started}. Progress is in Settings → Packs.`)
      setTimeout(() => void refetch(), 4000)
    } catch (e) {
      app.toast(errorText(e), true)
    }
  }
  return (
    <Show when={show()}>
      <div class="perm repo-card">
        <div class="perm-head">
          <span class="what">This repo may need</span>
          <span class="spacer" />
          <button
            class="linkish"
            onClick={() => {
              try {
                localStorage.setItem(DISMISSED, JSON.stringify({ ...dismissed(), [props.dir]: key() }))
              } catch {}
              setHidden(true)
            }}
          >
            Dismiss
          </button>
        </div>
        <ul class="repo-needs">
          <For each={missing()}>{(p) => <li><b>{p.title}</b> <span class="muted">(found {p.because})</span></li>}</For>
          <For each={versions()}>{(v) => <li><b>{v.tool} {v.version}</b> <span class="muted">(pinned in {v.file})</span></li>}</For>
        </ul>
        <div class="perm-actions">
          <Show when={missing().length}>
            <button class="btn primary" onClick={() => void run(() => gateway.installPacks(missing().map((p) => p.id)), `Installing ${missing().map((p) => p.id).join(", ")}`)}>
              Install {missing().length > 1 ? "all" : missing()[0].title}
            </button>
          </Show>
          <Show when={versions().length}>
            <button class="btn" onClick={() => void run(() => gateway.mise(props.dir), "mise is installing the pinned versions")}>Install with mise</button>
          </Show>
          <Show when={info()?.prepare.length}>
            <button class="btn" title={info()!.prepare.join(" && ")} onClick={() => void run(() => gateway.prepare(props.dir), "Fetching dependencies")}>Prepare for offline</button>
          </Show>
          <button class="linkish" onClick={() => openSettings("packs")}>Packs…</button>
        </div>
      </div>
    </Show>
  )
}
