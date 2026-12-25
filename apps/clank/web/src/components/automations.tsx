// Automations: prompts that run at a time, at an interval or on a schedule. What needs you comes
// first: one the agent made waits here until you approve it, and one that spent its limit says so.
import { createEffect, createMemo, createResource, createSignal, For, Match, on, onCleanup, Show, Switch } from "solid-js"
import { app, errorText, WORKSPACE } from "../lib/state"
import { gateway, type Automation, type AutomationForm } from "../lib/api"
import { DAYS, describe, localZone, toTrigger, toWhen, UNITS, untilText, wallClock, whenProblem, type Unit, type When } from "../lib/automations"
import { formatCost, formatTokens, relativeTime, repoDir, repoName } from "../lib/format"
import { pollVisible } from "../lib/poll"
import { redact } from "../lib/redact"
import { defaultRefFor } from "../lib/surface-model"
import { askTrust } from "../lib/trust"
import { Icon } from "./icons"
import { openSettings } from "./settings"
import { confirm, Menu, Modal } from "./ui"

const CHAT = "chat"
const modelName = (ref?: string) => app.endpointModels().find((m) => m.ref === ref)?.name ?? ref ?? "no model"
const spentText = (a: Automation) => (a.unit === "tokens" || a.limit?.tokens ? `${formatTokens(a.spent.input + a.spent.output)} tokens` : formatCost(a.spent.usd))
const limitText = (l: Automation["limit"]) => (!l ? undefined : l.usd !== undefined ? `$${l.usd.toFixed(2)}` : `${formatTokens(l.tokens!)} tokens`)

const STOPPED: Record<string, string> = {
  limit: "It reached its spending limit, so it is paused.",
  "no-limit": "It used a model on a paid endpoint and has no spending limit, so it is paused.",
  "no-price": "The endpoint didn't say what a call cost, so a limit in dollars can't be kept. It is paused: set one in tokens.",
}

/** A worktree made for the automation, not the one of the chat that asked for it. */
const ownCopy = (a: Automation) => /\/\.worktrees\/.*\/auto-[^/]+$/.test(a.dir)

function whereText(a: Automation) {
  if (a.agent.startsWith("chat")) return "Chat"
  const workspace = app.settings()?.workspace
  const repo = repoDir(a.dir, workspace)
  return repo && repo !== a.dir ? `${repoName(repo, workspace)}, in ${ownCopy(a) ? "its own" : "that chat's"} copy` : repoName(a.dir, workspace)
}

function Form(props: { edit?: Automation; units: Record<string, string>; onClose: () => void; onSaved: () => void }) {
  const a = props.edit
  const approving = a?.state === "waiting"
  const start = a ? toWhen(a.trigger, a.nextDueAt) : ({ kind: "days", days: [1, 2, 3, 4, 5], time: "09:00" } as When)
  const [name, setName] = createSignal(a?.name ?? "")
  const [prompt, setPrompt] = createSignal(a?.prompt ?? "")
  const [dir, setDir] = createSignal(a ? (a.agent.startsWith("chat") ? CHAT : a.dir) : app.prefs.surface === "chat" ? CHAT : (app.prefs.dir ?? app.repos()[0]?.dir ?? WORKSPACE))
  const [copy, setCopy] = createSignal(true)
  const [plan, setPlan] = createSignal(a?.agent === "plan")
  const [search, setSearch] = createSignal(a ? a.agent !== "chat_offline" : true)
  const [model, setModel] = createSignal(a?.model ?? defaultRefFor(app.settings(), app.prefs.surface) ?? "")
  const [when, setWhen] = createSignal<When | undefined>(start)
  const [touched, setTouched] = createSignal(!a)
  const unit = () => props.units[model()]
  const [amount, setAmount] = createSignal(a?.limit ? String(a.limit.usd ?? a.limit.tokens) : "")
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal("")
  const chat = () => dir() === CHAT
  const change = (w: When) => (setTouched(true), setWhen(w))
  const kind = () => when()?.kind ?? "keep"
  const DEFAULTS: Record<string, () => When> = {
    once: () => ({ kind: "once", at: wallClock(Date.now() + 3_600_000) }),
    every: () => ({ kind: "every", n: 1, unit: "hours" }),
    days: () => ({ kind: "days", days: [1, 2, 3, 4, 5], time: "09:00" }),
    cron: () => ({ kind: "cron", cron: "0 9 * * 1-5" }),
  }
  // A limit in dollars means nothing in tokens, or the other way around.
  createEffect(on(unit, () => setAmount(""), { defer: true }))
  const limit = () => (amount().trim() === "" ? undefined : unit() === "tokens" ? { tokens: Number(amount()) } : { usd: Number(amount()) })
  const problem = () => {
    if (!name().trim()) return "Give it a name"
    if (!prompt().trim()) return "Write what it should do"
    if (!unit()) return "Pick a model"
    const w = when()
    if (touched() && w && whenProblem(w)) return whenProblem(w)
    if (unit() !== "free" && !limit()) return "Set a spending limit"
    return undefined
  }
  async function save(e: Event) {
    e.preventDefault()
    if (problem()) return setError(problem()!)
    setBusy(true)
    setError("")
    try {
      if (!a && !chat() && dir() !== WORKSPACE) await askTrust(dir())
      const body: AutomationForm = {
        name: name(),
        prompt: prompt(),
        trigger: touched() && when() ? toTrigger(when()!) : a!.trigger,
        agent: chat() ? (search() ? "chat" : "chat_offline") : plan() ? "plan" : "build",
        model: model(),
        limit: limit(),
      }
      if (a) await gateway.automations.update(a.id, { ...body, hash: a.hash })
      else await gateway.automations.create({ ...body, dir: chat() ? undefined : dir(), copy: copy() })
      props.onSaved()
      props.onClose()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }
  const title = approving ? "Approve this automation?" : a ? "Edit automation" : "New automation"
  return (
    <Modal label={title} onClose={props.onClose}>
      <form class="modal-body au-form" onSubmit={save} onInput={() => setError("")}>
        <h3>{title}</h3>
        <Show when={approving}>
          <p class="lede">
            {a!.fromSession ? "The agent made or changed this. " : ""}It runs once you approve it, as it says here. Read the prompt: nobody is there to stop it when it runs.
          </p>
        </Show>
        <div class="field">
          <label for="au-name">Name</label>
          <input id="au-name" value={name()} maxLength={100} placeholder="Morning test run" onInput={(e) => setName(e.currentTarget.value)} />
        </div>
        <div class="field">
          <label for="au-prompt">What it should do</label>
          <textarea id="au-prompt" rows={approving ? 8 : 5} value={prompt()} maxLength={20000} placeholder="Run the tests. If any fail, find out why and write what you found to notes/failures.md." onInput={(e) => setPrompt(e.currentTarget.value)} />
          <span class="hint">Each run is a new chat that starts with this message and knows nothing of the last one.</span>
        </div>
        <div class="grid2">
          <div class="field">
            <label for="au-dir">Where</label>
            <select id="au-dir" value={dir()} disabled={Boolean(a)} onChange={(e) => setDir(e.currentTarget.value)}>
              <Show when={a && !chat()} fallback={<>
                <For each={app.repos()}>{(r) => <option value={r.dir}>{repoName(r.dir, app.settings()?.workspace)}</option>}</For>
                <option value={WORKSPACE}>Container (no project)</option>
                <option value={CHAT}>Chat (no files or commands)</option>
              </>}>
                <option value={a!.dir}>{whereText(a!)}</option>
              </Show>
            </select>
          </div>
          <div class="field">
            <label for="au-model">Model</label>
            <select id="au-model" value={model()} onChange={(e) => setModel(e.currentTarget.value)}>
              <Show when={!app.endpointModels().some((m) => m.ref === model())}><option value={model()}>{model() || "Pick one"}</option></Show>
              <For each={app.endpointModels()}>{(m) => <option value={m.ref}>{m.name} ({m.endpointName}{m.hosting === "self" ? ", self-hosted" : ", paid"})</option>}</For>
            </select>
          </div>
        </div>
        <Show when={!chat()} fallback={<label class="choice"><input type="checkbox" checked={search()} onChange={(e) => setSearch(e.currentTarget.checked)} /> Let it search the web</label>}>
          <div class="field">
            <span class="au-label" id="au-mode">Mode</span>
            <div class="seg" role="group" aria-labelledby="au-mode" style={{ margin: 0, "align-self": "flex-start" }}>
              <button type="button" class={plan() ? "" : "on"} aria-pressed={!plan()} onClick={() => setPlan(false)}>Build</button>
              <button type="button" class={plan() ? "on" : ""} aria-pressed={plan()} onClick={() => setPlan(true)}>Plan (reads only)</button>
            </div>
            <span class="hint">It never approves its own permissions. A run that needs one waits for you, and later runs are skipped until it is done.</span>
          </div>
          <Show when={!a && dir() !== WORKSPACE}>
            <label class="choice">
              <input type="checkbox" checked={copy()} onChange={(e) => setCopy(e.currentTarget.checked)} />
              <span>Give it its own copy of the repo<br /><span class="muted" style={{ "font-size": "12px" }}>{copy() ? "A worktree on its own branch, from the commit you are on now. It doesn't follow your later commits unless the prompt says to." : "It works in the project folder itself, beside your own changes."}</span></span>
            </label>
          </Show>
        </Show>
        <div class="field" style={{ "margin-top": "14px" }}>
          <label for="au-kind">When</label>
          <div class="row au-when">
            <select id="au-kind" value={kind()} onChange={(e) => change(DEFAULTS[e.currentTarget.value]?.() ?? when()!)}>
              <Show when={a && !start}><option value="keep">{describe(a!.trigger, a!.tz)}</option></Show>
              <option value="days">On days, at a time</option>
              <option value="every">Every so often</option>
              <option value="once">Once</option>
              <option value="cron">Cron expression</option>
            </select>
            <Switch>
              <Match when={when()?.kind === "once" && (when() as When & { kind: "once" })}>
                {(w) => <input type="datetime-local" aria-label="Day and time" value={w().at} onInput={(e) => change({ kind: "once", at: e.currentTarget.value.slice(0, 16) })} />}
              </Match>
              <Match when={when()?.kind === "every" && (when() as When & { kind: "every" })}>
                {(w) => (
                  <>
                    <input type="number" min="1" step="1" aria-label="How many" style={{ width: "80px" }} value={w().n} onInput={(e) => change({ ...w(), n: e.currentTarget.valueAsNumber })} />
                    <select aria-label="Unit" value={w().unit} onChange={(e) => change({ ...w(), unit: e.currentTarget.value as Unit })}><For each={UNITS}>{(u) => <option value={u}>{u}</option>}</For></select>
                  </>
                )}
              </Match>
              <Match when={when()?.kind === "days" && (when() as When & { kind: "days" })}>
                {(w) => (
                  <>
                    <div class="au-days" role="group" aria-label="Days">
                      {/* Monday first */}
                      <For each={[1, 2, 3, 4, 5, 6, 0]}>
                        {(d) => <button type="button" class={w().days.includes(d) ? "on" : ""} aria-pressed={w().days.includes(d)} onClick={() => change({ ...w(), days: w().days.includes(d) ? w().days.filter((x) => x !== d) : [...w().days, d] })}>{DAYS[d]}</button>}
                      </For>
                    </div>
                    <input type="time" aria-label="Time" value={w().time} onInput={(e) => change({ ...w(), time: e.currentTarget.value.slice(0, 5) })} />
                  </>
                )}
              </Match>
              <Match when={when()?.kind === "cron" && (when() as When & { kind: "cron" })}>
                {(w) => <input class="mono" aria-label="Cron expression" value={w().cron} onInput={(e) => change({ kind: "cron", cron: e.currentTarget.value })} />}
              </Match>
            </Switch>
          </div>
          <span class="hint">
            {touched() ? (when() ? describe(toTrigger(when()!)) : "") : describe(a!.trigger, a!.tz, a!.nextDueAt)}
            {touched() && when()?.kind !== "every" ? `, ${localZone().replace(/_/g, " ")} time` : ""}. It runs only while clank does: if clank was off, a missed time runs once when it is back.
            <Show when={approving && a!.trigger.type === "at" && !touched() && (a!.nextDueAt ?? Infinity) < Date.now()}> <b>That time has passed, so approving runs it now.</b></Show>
          </span>
        </div>
        <Show when={unit() && unit() !== "free"} fallback={<Show when={unit() === "free"}><p class="muted au-free">This model runs on your own endpoint, so there is nothing to limit. If a run uses a paid one, it is stopped.</p></Show>}>
          <div class="field">
            <label for="au-limit">Spending limit{unit() === "tokens" ? ", in tokens" : ", in dollars"}</label>
            <input id="au-limit" type="number" min={unit() === "tokens" ? 1000 : 0.01} step={unit() === "tokens" ? 1000 : 0.01} placeholder={unit() === "tokens" ? "500000" : "5.00"} value={amount()} style={{ "max-width": "180px" }} onInput={(e) => setAmount(e.currentTarget.value)} />
            <span class="hint">
              For all its runs together, subagents too. When it is reached, the automation stops until you raise it. The call that crosses it still finishes, so it can end a little over.
              {unit() === "tokens" ? " This endpoint doesn't publish prices, so clank counts tokens." : ""}
              {a && a.spent.calls ? ` Spent so far: ${spentText(a)}.` : ""}
            </span>
          </div>
        </Show>
        <Show when={error()}><div class="notice err" role="alert">{error()}</div></Show>
        <div class="row" style={{ "justify-content": "flex-end", "margin-top": "16px" }}>
          <button type="button" class="btn" onClick={props.onClose}>Cancel</button>
          <button class="btn primary" disabled={busy()}>{busy() ? "Saving…" : approving ? "Approve" : a ? "Save" : "Create"}</button>
        </div>
      </form>
    </Modal>
  )
}

function Runs(props: { a: Automation }) {
  // Looked at again when a run starts, ends or asks for something.
  const [runs] = createResource(() => [props.a.id, props.a.runCount, props.a.running, props.a.spent.calls] as const, ([id]) => gateway.automations.runs(id))
  return (
    <Show when={!runs.error} fallback={<div class="notice err">{errorText(runs.error)}</div>}>
      <div class="au-runs">
        <For each={runs.latest?.runs} fallback={<div class="muted">{runs.loading ? "Loading…" : "No runs yet"}</div>}>
          {(r) => (
            <button class="au-run" onClick={() => app.navigate(`/s/${encodeURIComponent(r.session)}`)}>
              <span class={`dot ${r.running && !r.waiting ? "pulse" : ""}`} style={{ visibility: r.running ? "visible" : "hidden" }} />
              <span class="grow">{r.at ? relativeTime(r.at) : ""}{r.waiting ? " · waits for your permission" : r.running ? " · running" : ""}</span>
              <span class="muted">{r.spent ? (props.a.unit === "tokens" ? `${formatTokens(r.spent.input + r.spent.output)} tokens` : formatCost(r.spent.usd)) : ""}</span>
              <Icon name="chevron" size={12} />
            </button>
          )}
        </For>
        <Show when={props.a.runCount > 20}><div class="muted" style={{ "font-size": "12px", padding: "4px 8px" }}>The last 20 of {props.a.runCount}. Search finds the others.</div></Show>
      </div>
    </Show>
  )
}

function Card(props: { a: Automation; onEdit: () => void; onChanged: () => void }) {
  const a = () => props.a
  const [open, setOpen] = createSignal(false)
  const [menu, setMenu] = createSignal<HTMLElement>()
  const [busy, setBusy] = createSignal(false)
  async function act(work: () => Promise<unknown>) {
    setMenu(undefined)
    setBusy(true)
    await work().catch((e) => app.toast(errorText(e), true))
    setBusy(false)
    props.onChanged()
  }
  async function remove() {
    setMenu(undefined)
    const own = ownCopy(a())
    const runs = a().runCount
    const ok = await confirm({
      title: `Delete ${a().name}?`,
      body: `It won't run again.${runs ? ` The chat${runs === 1 ? "" : "s"} of its ${runs === 1 ? "run" : `${runs} runs`} ${runs === 1 ? "is" : "are"} deleted too.` : ""}${own ? " Its copy of the repo is deleted if everything in it is committed and pushed; otherwise it stays." : " Files it changed stay as they are."}`,
      ok: "Delete",
      danger: true,
    })
    if (!ok) return
    await act(async () => {
      const r = await gateway.automations.remove(a().id)
      if (r.kept) app.toast(`Kept its copy of the repo: ${r.kept}. Settings → Storage can delete it.`)
    })
  }
  const share = () => (!a().limit ? 0 : Math.min(1, a().limit!.usd !== undefined ? a().spent.usd / a().limit!.usd! : (a().spent.input + a().spent.output) / a().limit!.tokens!))
  const problem = () => (a().state === "stopped" ? (STOPPED[a().stopped!] ?? "Paused") : a().lastOutcome === "failed" ? `The last run didn't start: ${redact(a().lastOutput)}` : a().lastOutcome === "skipped" && a().running ? "The last run hasn't finished, so newer ones are skipped." : undefined)
  const chip = () => (a().state === "waiting" ? "Needs your approval" : a().state === "stopped" ? "Stopped" : a().running ? "Running" : a().state === "paused" ? "Paused" : a().state === "done" ? "Done" : undefined)
  return (
    <section class={`au-card ${a().state}`} aria-label={a().name}>
      <div class="au-head">
        <div class="grow">
          <div class="au-title">{a().name}<Show when={chip()}><span class={`badge au-${a().running && a().state !== "stopped" ? "running" : a().state}`}>{chip()}</span></Show></div>
          <div class="muted au-sub">
            {describe(a().trigger, a().tz, a().nextDueAt)}
            <Show when={a().state === "active" && a().nextDueAt}> · next {untilText(a().nextDueAt!)}</Show>
          </div>
          <div class="muted au-sub">{whereText(a())} · {a().agent === "plan" ? "Plan" : a().agent.startsWith("chat") ? "Chat" : "Build"} · {modelName(a().model)}</div>
        </div>
        <Show when={a().state !== "waiting"} fallback={<Show when={!a().odd}><button class="btn small primary" onClick={props.onEdit}>Review</button></Show>}>
          <Show when={a().state === "active"}><button class="btn small" disabled={busy() || a().running} title={a().running ? "It is running" : "Run it once now; its schedule stays"} onClick={() => void act(() => gateway.automations.act(a().id, "run"))}><Icon name="play" size={13} /> Run now</button></Show>
          <Show when={a().state === "paused"}><button class="btn small" disabled={busy()} onClick={() => void act(() => gateway.automations.act(a().id, "resume"))}>Resume</button></Show>
          <Show when={a().state === "stopped"}><button class="btn small primary" onClick={props.onEdit}>{a().stopped === "limit" ? "Raise the limit" : "Set a limit"}</button></Show>
        </Show>
        <button class="icon-btn" title={`More for ${a().name}`} aria-haspopup="menu" onClick={(e) => setMenu(menu() ? undefined : e.currentTarget)}><Icon name="more" size={16} /></button>
      </div>
      <Show when={a().state === "waiting"}>
        <Show when={!a().odd} fallback={<p class="au-problem">clank runs prompts at set times only. This one runs a script or waits for an event, so it can only be deleted.</p>}>
          <pre class="au-prompt">{redact(a().prompt)}</pre>
        </Show>
        <Show when={a().fromSession && app.data.session.get(a().fromSession!)}><button class="linkish" onClick={() => app.navigate(`/s/${encodeURIComponent(a().fromSession!)}`)}>Open the chat that asked for it</button></Show>
      </Show>
      <Show when={problem()}><p class="au-problem">{problem()}</p></Show>
      <Show when={a().state !== "waiting"}>
        <div class="au-foot">
          <button class="linkish" aria-expanded={open()} onClick={() => setOpen(!open())}>{a().runCount === 1 ? "1 run" : `${a().runCount} runs`}</button>
          <Show when={a().limit} fallback={<span class="muted">{a().spent.calls ? `${spentText(a())} spent` : ""}</span>}>
            <span class="au-meter" role="img" aria-label={`${Math.round(share() * 100)}% of its limit`}><i style={{ width: `${share() * 100}%` }} class={share() >= 1 ? "full" : share() >= 0.8 ? "near" : ""} /></span>
            <span class="muted">{spentText(a())} of {limitText(a().limit)}</span>
          </Show>
        </div>
      </Show>
      <Show when={open()}><Runs a={a()} /></Show>
      <Show when={menu()}>
        {(m) => (
          <Menu anchor={m()} onClose={() => setMenu(undefined)} align="right" width={210}>
            <Show when={!a().odd && a().state !== "waiting"}><button class="menu-item" role="menuitem" onClick={() => (setMenu(undefined), props.onEdit())}><Icon name="pencil" size={15} /> Edit</button></Show>
            <Show when={a().state === "active"}><button class="menu-item" role="menuitem" onClick={() => void act(() => gateway.automations.act(a().id, "pause"))}><Icon name="stop" size={15} /> Pause</button></Show>
            <Show when={a().spent.calls && a().state !== "waiting"}><button class="menu-item" role="menuitem" onClick={() => void act(() => gateway.automations.act(a().id, "reset"))}><Icon name="refresh" size={15} /> Start its count again</button></Show>
            <button class="menu-item danger" role="menuitem" onClick={() => void remove()}><Icon name="trash" size={15} /> Delete</button>
          </Menu>
        )}
      </Show>
    </section>
  )
}

export function AutomationsView() {
  const [data, { refetch }] = createResource(() => gateway.automations.list())
  const stop = pollVisible(() => void refetch(), 8000)
  onCleanup(() => stop())
  // Events from its runs and permissions: soon, not only at the next look.
  createEffect(on(() => app.busy().size, () => void refetch(), { defer: true }))
  const [form, setForm] = createSignal<{ edit?: Automation }>()
  const all = () => data.latest?.automations ?? []
  const order = { waiting: 0, stopped: 1, active: 2, paused: 3, done: 4 }
  // Cards by id, so a refresh changes what is in them and nothing you have open closes.
  const ids = createMemo(() => [...all()].sort((a, b) => order[a.state] - order[b.state]).map((a) => a.id), undefined, { equals: (a, b) => a.join() === b.join() })
  return (
    <>
      <div class="topbar">
        <Show when={app.prefs.collapsed}>
          <button class="icon-btn" title="Open sidebar" onClick={() => app.setPrefs({ collapsed: false })}><Icon name="sidebar" /></button>
        </Show>
        <span class="title">Automations</span>
        <span class="spacer" />
        <button class="btn small primary" onClick={() => setForm({})}><Icon name="plus" size={14} /> New</button>
      </div>
      <div class="au-page">
        <Show when={data.error}><div class="notice err">{errorText(data.error)}</div></Show>
        <For each={ids()}>
          {(id) => <Show when={all().find((a) => a.id === id)}>{(a) => <Card a={a()} onEdit={() => setForm({ edit: a() })} onChanged={() => void refetch()} />}</Show>}
        </For>
        <Show when={data.latest && !all().length}>
          <div class="ap-empty">
            <b>Nothing scheduled</b>
            <span>An automation sends a prompt at a time you set: run the tests every morning, sum up the week's commits on Friday. You can also ask the agent for one; it waits here until you approve it.</span>
            <Show when={app.endpointModels().length} fallback={<button class="btn" onClick={() => openSettings("endpoint")}>Add a model first</button>}>
              <button class="btn" style={{ "margin-top": "8px" }} onClick={() => setForm({})}>New automation</button>
            </Show>
          </div>
        </Show>
      </div>
      <Show when={form()} keyed>{(f) => <Form edit={f.edit} units={data.latest?.units ?? {}} onClose={() => setForm(undefined)} onSaved={() => void refetch()} />}</Show>
    </>
  )
}
