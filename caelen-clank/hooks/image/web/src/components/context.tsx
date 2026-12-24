// The Context tab beside a session: how full its context is, what fills it and what each step added. And the ring in
// the top bar that opens it. What the numbers mean is in lib/context-usage.ts.
import { createEffect, createMemo, createResource, createSignal, For, on, Show } from "solid-js"
import { app, errorText } from "../lib/state"
import { opencode } from "../lib/api"
import { bars, contextView, lastRequest, PARTS, rawJSON, total, type ContextView, type Mode, type PartID, type Row } from "../lib/context-usage"
import { formatTokens } from "../lib/format"
import { redact } from "../lib/redact"
import { Icon } from "./icons"
import { openSettings } from "./settings"

const percent = (share: number) => (share > 0 && share < 0.01 ? "<1%" : `${Math.round(share * 100)}%`)
const endpointOf = (providerID?: string) => app.settings()?.endpoints.find((e) => e.providerID === providerID)
/** What a request to this model is held to: the endpoint's context limit, or the model's own size when smaller. */
const limitOf = (model: { providerID: string; id: string }) => {
  const endpoint = endpointOf(model.providerID)
  const sizes = [endpoint?.models.find((m) => m.id === model.id)?.context, endpoint?.context?.limit].filter((n): n is number => Boolean(n))
  return sizes.length ? Math.min(...sizes) : undefined
}

export function ContextRing(props: { sessionID: string; onOpen: () => void }) {
  const last = createMemo(() => lastRequest(app.data.session.message.list(props.sessionID) ?? [], limitOf))
  const turn = 2 * Math.PI * 7
  return (
    <Show when={last()}>
      {(l) => (
        <button
          class="btn small context-ring"
          onClick={props.onOpen}
          title={`Context: ${formatTokens(l().used)}${l().limit ? ` of ${formatTokens(l().limit!)} tokens` : " tokens"} in the last request. Click for what fills it.`}
        >
          <svg viewBox="0 0 18 18" width="15" height="15" aria-hidden="true">
            <circle cx="9" cy="9" r="7" fill="none" stroke="var(--divider)" stroke-width="2.5" />
            <circle cx="9" cy="9" r="7" fill="none" stroke="currentColor" stroke-width="2.5" stroke-dasharray={`${turn * (l().share ?? 0)} ${turn}`} transform="rotate(-90 9 9)" />
          </svg>
          <span class="hide-narrow">{formatTokens(l().used)}</span>
        </button>
      )}
    </Show>
  )
}

const Key = (props: { part: PartID }) => <span class="cx-key" aria-hidden="true" style={{ background: PARTS[props.part].color }} />

/** The bar across the top: each part's share of the limit, with a mark where clank steps in. */
function Bar(props: { view: ContextView }) {
  const whole = () => Math.max(props.view.limit || props.view.used, props.view.used, 1)
  return (
    <div class="cx-bar" role="img" aria-label={`${formatTokens(props.view.used)} of ${formatTokens(whole())} tokens: ${props.view.parts.map((p) => `${PARTS[p.id].label} ${formatTokens(p.tokens)}`).join(", ")}`}>
      <For each={props.view.parts}>
        {(p) => <i title={`${PARTS[p.id].label}: ${formatTokens(p.tokens)}`} style={{ width: `${(p.tokens / whole()) * 100}%`, background: PARTS[p.id].color }} />}
      </For>
      <Show when={props.view.trigger && props.view.trigger < whole()}>
        <b style={{ left: `${(props.view.trigger! / whole()) * 100}%` }} />
      </Show>
    </div>
  )
}

/** The parts as tiles sized by their tokens; small ones share a column. */
function Tiles(props: { view: ContextView; picked?: PartID; onPick: (id: PartID) => void }) {
  const sorted = () => [...props.view.parts].sort((a, b) => b.tokens - a.tokens)
  const large = () => sorted().filter((p, i) => i < 4 && p.tokens / props.view.used >= 0.12)
  const small = () => sorted().filter((p) => !large().includes(p))
  const Tile = (p: { part: ContextView["parts"][number]; small?: boolean }) => (
    <button
      class={`cx-tile ${p.small ? "small" : ""} ${props.picked === p.part.id ? "on" : ""}`}
      style={{ "flex-grow": p.small ? 0 : p.part.tokens, "--part": PARTS[p.part.id].color }}
      aria-pressed={props.picked === p.part.id}
      title={`${PARTS[p.part.id].hint}. ${formatTokens(p.part.tokens)} tokens.`}
      onClick={() => props.onPick(p.part.id)}
    >
      <span class="cx-name">{PARTS[p.part.id].label}</span>
      <span class="cx-size"><b>{percent(p.part.tokens / props.view.used)}</b> {formatTokens(p.part.tokens)}</span>
    </button>
  )
  return (
    <div class="cx-map">
      <For each={large()}>{(part) => <Tile part={part} />}</For>
      <Show when={small().length}>
        <div class="cx-rest">
          <For each={small()}>{(part) => <Tile part={part} small />}</For>
        </div>
      </Show>
    </div>
  )
}

const MODES: { id: Mode; label: string; hint: string }[] = [
  { id: "added", label: "Added", hint: "What each request had that the one before did not" },
  { id: "total", label: "Total", hint: "The size of each request" },
  { id: "cache", label: "Cache", hint: "How much of each request the provider read from its cache" },
]

function Steps(props: { view: ContextView }) {
  const [mode, setMode] = createSignal<Mode>("added")
  const chart = createMemo(() => bars(props.view.steps, mode()))
  const [at, setAt] = createSignal<number>()
  createEffect(on(() => props.view.steps.length, () => setAt(undefined)))
  const shown = () => chart().bars[at() ?? -1]
  const says = () => {
    const b = shown()
    if (!b) return MODES.find((m) => m.id === mode())!.hint
    const { step } = b
    if (mode() === "cache") return `Request ${step.index}: ${percent(b.value / 100)} from the cache, ${formatTokens(step.cached)} of ${formatTokens(step.prompt)}`
    if (mode() === "total") return `Request ${step.index}: ${formatTokens(step.prompt)} tokens`
    return step.added < 0
      ? `Request ${step.index}: ${formatTokens(-step.added)} fewer, older work was left out`
      : `Request ${step.index}: +${formatTokens(step.added)} · ${PARTS[step.part].label}${step.label ? ` · ${step.label}` : ""}`
  }
  const move = (e: KeyboardEvent) => {
    const by = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0
    if (!by) return
    e.preventDefault()
    const n = chart().bars.length
    setAt((i) => Math.min(n - 1, Math.max(0, (i ?? (by > 0 ? -1 : n)) + by)))
  }
  return (
    <section>
      <div class="cx-head">
        <h4>Over time</h4>
        <div class="seg small" role="radiogroup" aria-label="What the bars show">
          <For each={MODES}>
            {(m) => <button role="radio" aria-checked={mode() === m.id} class={mode() === m.id ? "on" : ""} title={m.hint} onClick={() => setMode(m.id)}>{m.label}</button>}
          </For>
        </div>
      </div>
      <div class="cx-steps" tabIndex={0} role="group" aria-label="Requests, oldest first. Left and right arrows read each one." onKeyDown={move} onPointerLeave={() => setAt(undefined)}>
        <For each={chart().bars}>
          {(b, i) => (
            <span class={at() === i() ? "on" : ""} onPointerEnter={() => setAt(i())} onPointerDown={() => setAt(i())}>
              <i style={{ height: `${Math.max(2, b.height * 100)}%`, background: mode() === "added" ? PARTS[b.step.part].color : "var(--clank-blue)" }} />
            </span>
          )}
        </For>
      </div>
      <div class="cx-says" aria-live="polite">{says()}</div>
    </section>
  )
}

function Rows(props: { title: string; rows: Row[]; used: number; open?: string; onOpen: (id?: string) => void }) {
  return (
    <Show when={props.rows.length}>
      <section>
        <div class="cx-head"><h4>{props.title}</h4><span class="muted">{formatTokens(total(props.rows))}</span></div>
        <div class="cx-rows">
          <For each={props.rows}>
            {(row) => (
              <>
                <button class="cx-row" disabled={!row.items.length} aria-expanded={row.items.length ? props.open === row.id : undefined} onClick={() => props.onOpen(props.open === row.id ? undefined : row.id)}>
                  <Key part={row.part} />
                  <span class="grow">{row.label}</span>
                  <span class="cx-meter"><i style={{ width: `${(row.tokens / props.used) * 100}%`, background: PARTS[row.part].color }} /></span>
                  <b>{formatTokens(row.tokens)}</b>
                  <span class="muted">{percent(row.tokens / props.used)}</span>
                </button>
                <Show when={props.open === row.id}>
                  <ol class="cx-items">
                    <For each={row.items}>{(item) => <li><span class="grow" title={item.label}>{item.label}</span><span>{formatTokens(item.tokens)}</span></li>}</For>
                    <Show when={row.count > row.items.length}><li class="muted">and {row.count - row.items.length} smaller</li></Show>
                  </ol>
                </Show>
              </>
            )}
          </For>
        </div>
      </section>
    </Show>
  )
}

/** Everything in the order the model gets it. The text of the setup opens; the conversation is in the chat already. */
function Raw(props: { sessionID: string }) {
  const [raw] = createResource(() => props.sessionID, (sessionID) => opencode.experimental.session.contextRaw({ sessionID, includePrompt: true }))
  function download() {
    const a = document.createElement("a")
    a.href = URL.createObjectURL(new Blob([rawJSON(raw()!)], { type: "application/json" }))
    a.download = `context-${props.sessionID}.json`
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  }
  return (
    <Show when={!raw.error} fallback={<div class="notice err">{errorText(raw.error)}</div>}>
      <div class="cx-head">
        <span class="muted">In the order the model gets it</span>
        <button class="btn small" disabled={!raw()} onClick={download}><Icon name="download" size={14} /> Download JSON</button>
      </div>
      <div class="cx-raw">
        <For each={raw()?.parts}>
          {(part) => {
            const head = () => <><span class="cx-role">{part.role}</span><span class="grow">{redact(part.title)}</span><span class="muted" title={part.chars && !part.tokens ? "The last request left this out to save room" : undefined}>{part.chars && !part.tokens ? "left out" : formatTokens(part.tokens)}</span></>
            return (
              <Show when={part.text} fallback={<div class="cx-part">{head()}</div>}>
                <details><summary class="cx-part">{head()}</summary><pre>{redact(part.text)}</pre></details>
              </Show>
            )
          }}
        </For>
      </div>
    </Show>
  )
}

export function ContextTab(props: { sessionID: string }) {
  // Asked again after each request the model answered and each summary, and when the limit changes.
  const version = createMemo(() => {
    const messages = (app.data.session.message.list(props.sessionID) ?? []) as { id: string; type: string; tokens?: unknown; status?: string }[]
    const last = messages.findLast((m) => (m.type === "assistant" && m.tokens) || (m.type === "compaction" && m.status === "completed"))
    return `${props.sessionID} ${last?.id ?? ""} ${JSON.stringify(app.settings()?.endpoints.map((e) => e.context))}`
  })
  const [info, { refetch }] = createResource(version, () => opencode.experimental.session.contextUsage({ sessionID: props.sessionID, topItems: 12 }))
  const view = createMemo(() => (info.latest ? contextView(info.latest) : undefined))
  const [raw, setRaw] = createSignal(false)
  const [open, setOpen] = createSignal<string>()
  const pick = (id: PartID) => {
    const row = [...(view()?.session ?? []), ...(view()?.setup ?? [])].find((r) => r.part === id && r.items.length)
    setOpen(open() === row?.id ? undefined : row?.id)
  }
  const picked = () => [...(view()?.session ?? []), ...(view()?.setup ?? [])].find((r) => r.id === open())?.part
  const trims = () => endpointOf(view()?.providerID)?.context?.mode === "trim"
  const steps = () => {
    const v = view()
    if (!v?.trigger) return ""
    const what = trims() ? "Older tool output is trimmed" : "The conversation is summarized"
    return v.trigger >= v.limit ? `${what} at the limit.` : `${what} at ${formatTokens(v.trigger)}, the mark on the bar.`
  }
  return (
    <div class="cx">
      <Show when={info.error}>
        <div class="notice err">{errorText(info.error)} <button class="btn small" onClick={() => void refetch()}>Try again</button></div>
      </Show>
      <Show when={view()} fallback={<Show when={!info.error}><div class="ap-empty"><span class="spinner" /></div></Show>}>
        {(v) => (
          <>
            <div class="cx-top">
              <Show when={v().limit} fallback={<b>{formatTokens(v().used)}</b>}>
                <b>{percent(v().used / v().limit)}</b>
                <span>{formatTokens(v().used)} of {formatTokens(v().limit)} tokens</span>
              </Show>
              <Show when={v().cached !== undefined}><span class="muted" title="Of all input in this session since the last summary, read from the provider's cache">{percent(v().cached!)} from cache</span></Show>
              <span class="spacer" />
              <button class={`btn small ${raw() ? "on" : ""}`} aria-pressed={raw()} onClick={() => setRaw(!raw())}>Raw</button>
            </div>
            <Bar view={v()} />
            <p class="muted cx-note">
              {v().measured ? "" : "Estimated: nothing has been sent yet. "}
              {steps()}
              {v().summaries ? ` Summarized ${v().summaries === 1 ? "once" : `${v().summaries} times`} so far.` : ""}{" "}
              <button class="linkish" onClick={() => openSettings("endpoint")}>Change the limit</button>
            </p>
            <Show when={!raw()} fallback={<Raw sessionID={props.sessionID} />}>
              <Tiles view={v()} picked={picked()} onPick={pick} />
              <Show when={v().steps.length > 1}><Steps view={v()} /></Show>
              <Rows title="Session" rows={v().session} used={v().used} open={open()} onOpen={setOpen} />
              <Rows title="Setup & rules" rows={v().setup} used={v().used} open={open()} onOpen={setOpen} />
              <p class="muted cx-note">
                {v().unsure
                  ? "The total is exact, the parts are not: older work was left out of the last request, and clank restarted since. They are right again after the next message."
                  : "Parts are estimates, fitted to the total the model reported."}
              </p>
            </Show>
          </>
        )}
      </Show>
    </div>
  )
}
