import { pollVisible } from "../lib/poll"
import { createEffect, createMemo, createResource, createSignal, For, Match, on, onCleanup, onMount, Show, Switch } from "solid-js"
import type { SessionMessageInfo } from "@opencode/client"
import { app, errorText, isIncognitoSession, sessionTitle, surfaceOf } from "../lib/state"
import { IncognitoBanner, IncognitoToggle } from "./incognito"
import { gateway, opencode, type Branches, type CiWatch } from "../lib/api"
import { handleCopyClick, highlightWithin, renderMarkdown } from "../lib/markdown"
import { compactionNote, compactionText, paused, summaryMarkdown, work } from "../lib/context"
import { formatTokens, repoName, worktreeName } from "../lib/format"
import { Icon } from "./icons"
import { confirm } from "./ui"
import { Diff, ToolBlock, type FileDiff, type ToolPart } from "./tools"
import { Dock } from "./dock"
import { speaking, toggleSpeak } from "../lib/speech-player"
import { voiceOn } from "../lib/voice"
import { redact } from "../lib/redact"
import { describeModelError, imageUnsupported } from "../lib/errors-text"
import { latestTodos } from "../lib/tasks"
import { insertIntoComposer } from "../lib/skills"
import { ActivityPanel, askContext } from "./activity"
import { ContextRing } from "./context"
import { createMediaQuery } from "../lib/media"

function Markdown(props: { text: string; streaming?: boolean }) {
  let el!: HTMLDivElement
  const [display, setDisplay] = createSignal(props.text)
  // Coalesce token bursts. Flush the last update as soon as generation ends.
  let timer: ReturnType<typeof setTimeout> | undefined
  createEffect(() => {
    const text = props.text
    if (!props.streaming) {
      clearTimeout(timer)
      timer = undefined
      setDisplay(text)
    } else if (!timer) {
      timer = setTimeout(() => { timer = undefined; setDisplay(props.text) }, 60)
    }
  })
  onCleanup(() => clearTimeout(timer))
  const html = createMemo(() => renderMarkdown(display()))
  createEffect(
    on([html, () => props.streaming], () => {
      if (!props.streaming) queueMicrotask(() => void highlightWithin(el))
    }),
  )
  return <div ref={el} class="md" innerHTML={html()} onClick={handleCopyClick} />
}

function Thinking(props: { text: string; running: boolean }) {
  const [open, setOpen] = createSignal(false)
  return (
    <div class="tool">
      <button class={`tool-row ${open() ? "open" : ""}`} onClick={() => setOpen(!open())}>
        <Icon name="chevron" class="chev" size={13} />
        <span class="verb" style={{ "font-weight": 400, color: "var(--text-secondary)" }}>
          {props.running ? "Thinking…" : "Thinking"}
        </span>
      </button>
      <Show when={open()}>
        <div class="tool-body thinking">{redact(props.text)}</div>
      </Show>
    </div>
  )
}

function ErrorCard(props: { message: string; onRetry?: () => void }) {
  return (
    <div class="err-card">
      <Icon name="alert" size={16} />
      <div class="grow">{redact(props.message)}</div>
      <Show when={props.onRetry}>
        <button class="btn small" onClick={props.onRetry}>Retry</button>
      </Show>
    </div>
  )
}

function UserBubble(props: { text: string; files?: { data?: string; mime: string; name?: string }[]; note?: string; onEdit?: () => void; onFork?: () => void; onRewind?: (files: boolean) => void }) {
  return (
    <div class="msg-user">
      <Show when={props.onEdit || props.onRewind || props.onFork}>
        <div class="msg-user-actions">
          <Show when={props.onFork}><button class="btn small" onClick={props.onFork} title="Fork before this message">Fork</button></Show>
          <Show when={props.onRewind}>
            <button class="icon-btn" title="Rewind to here: undo everything after this message" aria-label="Rewind to here" onClick={() => props.onRewind?.(true)}>
              <Icon name="rewind" size={15} />
            </button>
          </Show>
          <Show when={props.onRewind}>
            <button class="btn small" title="Rewind conversation and keep files" onClick={() => props.onRewind?.(false)}>Keep files</button>
          </Show>
          <Show when={props.onEdit}>
            <button class="icon-btn" title="Edit this message and send it again" aria-label="Edit message" onClick={() => props.onEdit?.()}>
              <Icon name="pencil" size={15} />
            </button>
          </Show>
        </div>
      </Show>
      <div style={{ display: "flex", "flex-direction": "column", "align-items": "flex-end" }}>
        <div class="bubble">
          {/* Scrubbed too: a password typed into the composer stays in the model's context, not on
              the screen. */}
          <Show when={props.files?.length}>
            <div class="attachments">
              <For each={props.files}>
                {(f) =>
                  f.mime.startsWith("image/") && f.data ? (
                    <img class="thumb" src={`data:${f.mime};base64,${f.data}`} alt={f.name ?? "image"} />
                  ) : (
                    <span class="filechip">{f.name ?? f.mime}</span>
                  )
                }
              </For>
            </div>
          </Show>
          {redact(props.text)}
        </div>
        <Show when={props.note}>
          <div class="pending-note">{props.note}</div>
        </Show>
      </div>
    </div>
  )
}

/** The reply's own words: its text parts, without tool rows or reasoning. Scrubbed, because with
    an external speech provider this text leaves the machine. */
const replyText = (msg: { content?: { type: string; text?: string }[] }) =>
  redact(
    (msg.content ?? [])
      .filter((p) => p.type === "text" && p.text?.trim())
      .map((p) => p.text)
      .join("\n\n"),
  )

/** Under a reply that ended because the agent took too many steps: what the request has used, and Continue. */
function PauseCard(props: { sessionID: string }) {
  // The chat holds the newest messages only; the count is of the whole request.
  const [done] = createResource(() => props.sessionID, async (sessionID) => {
    const rows: unknown[] = []
    let cursor: string | undefined
    for (let page = 0; page < 6; page++) {
      const next = await opencode.message.list({ sessionID, order: "desc", limit: "200", cursor } as never) as unknown as { data: { type: string }[]; cursor?: { next?: string } }
      rows.unshift(...next.data.toReversed())
      cursor = next.cursor?.next
      if (!cursor || next.data.some((m) => m.type === "user")) return work(rows)
    }
    return work(rows)
  })
  const share = () => Math.round((100 * done()!.cached) / Math.max(1, done()!.input))
  return (
    <div class="row pause-card">
      <Show when={!done.error && done()}>{(d) => <span class="muted">{d().steps} steps · {formatTokens(d().input)} input tokens{d().cached ? ` (${share()}% cached)` : ""}</span>}</Show>
      <button class="btn small primary" onClick={() => void app.data.session.prompt({ sessionID: props.sessionID, text: "continue" } as never).catch((e: unknown) => app.toast(errorText(e), true))}>Continue</button>
      <span class="muted">or say what to do differently</span>
    </div>
  )
}

/** The messages of one session. Used for the main view and, compactly, inside subagent blocks. */
export function Transcript(props: { sessionID: string; nested?: boolean; onRetry?: () => void; onEdit?: (messageID: string) => void; onRewind?: (messageID: string, files: boolean) => void; onRestore?: () => void }) {
  onMount(() => {
    void app.data.session.message.sync(props.sessionID).catch(() => {})
    if (props.nested) void app.data.session.sync(props.sessionID).catch(() => {})
  })
  const all = () => (app.data.session.message.list(props.sessionID) ?? []) as SessionMessageInfo[]
  // A staged revert (edit, rewind, /undo) hides everything from that message on until the next send
  // commits it, or Restore brings it back.
  const revertAt = () => {
    const id = (app.data.session.get(props.sessionID) as any)?.revert?.messageID as string | undefined
    if (!id) return -1
    return all().findIndex((m) => m.id === id)
  }
  const messages = createMemo(() => revertAt() >= 0 ? all().slice(0, revertAt()) : all())
  const [limit, setLimit] = createSignal(100)
  createEffect(on(() => props.sessionID, () => setLimit(100)))
  const offset = () => Math.max(0, messages().length - limit())
  const visible = createMemo(() => messages().slice(offset()))
  const lastUserID = createMemo(() => messages().findLast(m => m.type === "user")?.id)
  // Your messages hidden (each with its replies), not opencode's internal rows.
  const hiddenCount = () => (revertAt() >= 0 ? all().slice(revertAt()).filter((m) => m.type === "user").length : 0)
  async function fork(before: string) {
    if (!await confirm({ title: "Fork before this message?", body: "Copy earlier conversation history into a new session. Both sessions will share the current files. No files are restored.", ok: "Fork" })) return
    try {
      const child = await opencode.session.fork({ sessionID: props.sessionID, before } as never)
      app.data.session.remember(child)
      app.navigate("/s/" + encodeURIComponent(child.id))
    } catch (e) { app.toast(errorText(e), true) }
  }
  const modelName = (ref: { providerID: string; id: string }) => app.settings()?.endpoints.find((e) => e.providerID === ref.providerID)?.models.find((m) => m.id === ref.id)?.name || ref.id
  const running = () => app.data.session.status(props.sessionID) === "running"
  const lastAssistant = createMemo(() => messages().findLast((m) => m.type === "assistant")?.id)
  // opencode's client puts a sent prompt into the transcript under its inbox id while it is still
  // pending, so the "Sending…" note goes on that row rather than on a second bubble.
  const pendingNote = (id: string) => {
    const p = (app.data.session.pending.list(props.sessionID) as any[] | undefined)?.find((x) => x.id === id)
    return p ? (p.delivery === "queue" ? "Queued" : "Sending…") : undefined
  }
  // A failed turn ends with an idle row carrying the same error the reply already shows.
  const shownAbove = (i: number) => {
    const prev = messages()[i - 1] as any
    return prev?.type === "assistant" && prev.error && prev.error.type !== "aborted"
  }

  return (
    <>
    <Show when={offset() > 0}>
      <button class="btn small" onClick={(ev) => {
        const anchor = ev.currentTarget.nextElementSibling
        const top = anchor?.getBoundingClientRect().top
        setLimit(n => n + 100)
        if (anchor && top !== undefined) {
          let parent = anchor.parentElement
          while (parent && parent.scrollHeight <= parent.clientHeight) parent = parent.parentElement
          if (parent) parent.scrollTop += anchor.getBoundingClientRect().top - top
        }
      }}>Load earlier messages ({offset()} hidden)</button>
    </Show>
    <For each={visible()}>
      {(m, i) => (
        <Switch>
          <Match when={m.type === "user" && !props.nested && m}>
            {(u) => {
              const id = (u() as any).id as string
              // Rewind needs something after this message to undo.
              const later = () => id !== lastUserID()
              return (
                <UserBubble
                  text={(u() as any).text}
                  files={(u() as any).files}
                  note={pendingNote(id)}
                  onFork={!running() && !pendingNote(id) && !(app.data.session.get(props.sessionID) as any)?.metadata?.clankIncognito ? () => void fork(id) : undefined}
                  onEdit={props.onEdit && !running() && !pendingNote(id) ? () => props.onEdit!(id) : undefined}
                  onRewind={props.onRewind && !running() && later() ? (files) => props.onRewind!(id, files) : undefined}
                />
              )
            }}
          </Match>
          {/* What an automation sent: opencode keeps it apart from what you typed. */}
          <Match when={m.type === "synthetic" && (m as any).metadata?.source === "automation" && !props.nested && m}>
            {(auto) => (
              <>
                <div class="msg-auto">Automation{(auto() as any).metadata.automation?.late ? ", run late: clank was off at its time" : ""}</div>
                <UserBubble text={(auto() as any).text} />
              </>
            )}
          </Match>
          <Match when={m.type === "assistant" && m}>
            {(a) => {
              const msg = a() as any
              const streaming = () => running() && msg.id === lastAssistant() && !msg.time.completed
              return (
                <div class="assistant">
                  <For each={msg.content}>
                    {(part: any) => (
                      <Switch>
                        <Match when={part.type === "text" && part.text}>
                          <Markdown text={part.text} streaming={streaming()} />
                        </Match>
                        <Match when={part.type === "reasoning" && part.text?.trim()}>
                          <Thinking text={part.text} running={streaming() && !part.time?.completed} />
                        </Match>
                        <Match when={part.type === "tool"}>
                          <ToolBlock part={part as ToolPart} renderChild={(id) => <Transcript sessionID={id} nested />} />
                        </Match>
                      </Switch>
                    )}
                  </For>
                  <Show when={!props.nested && !running() && lastAssistant() === msg.id && paused(messages(), app.settings()?.compaction?.pauseAfter ?? 0)}>
                    <PauseCard sessionID={props.sessionID} />
                  </Show>
                  <Show when={msg.error && msg.error.type !== "aborted"}>
                    <ErrorCard message={redact(describeModelError(msg.error as any, (msg as any).model?.id ?? (msg as any).modelID))} onRetry={props.nested ? undefined : props.onRetry} />
                  </Show>
                  <Show when={msg.retry}>
                    <div class="muted" style={{ "font-size": "13px" }}>
                      Retrying (attempt {msg.retry.attempt}): {redact(describeModelError(msg.retry.error as any, (msg as any).model?.id ?? (msg as any).modelID))}
                    </div>
                  </Show>
                  <Show when={!props.nested && !streaming() && voiceOn(app.settings(), "tts") && replyText(msg)}>
                    {(text) => (
                      <div class="msg-actions">
                        <button
                          class={`icon-btn speak ${speaking()?.id === msg.id ? "on" : ""}`}
                          title={speaking()?.id === msg.id ? "Stop reading" : "Read aloud"}
                          aria-label={speaking()?.id === msg.id ? "Stop reading" : "Read aloud"}
                          onClick={() => void toggleSpeak(msg.id, text(), sessionTitle(props.sessionID), (e) => app.toast(e, true))}
                        >
                          <Show when={speaking()?.id === msg.id && speaking()!.status === "loading"} fallback={<Icon name={speaking()?.id === msg.id ? "stop" : "speaker"} size={15} />}>
                            <span class="spinner" />
                          </Show>
                        </button>
                      </div>
                    )}
                  </Show>
                </div>
              )
            }}
          </Match>
          <Match when={m.type === "compaction" && m}>
            {(c) => (
              <div class="muted compaction">
                <Show when={(c() as any).status === "completed" && (c() as any).summary} fallback={compactionText(c() as any, modelName)}>
                  <details>
                    <summary>{compactionText(c() as any, modelName)}</summary>
                    <Markdown text={summaryMarkdown((c() as any).summary)} />
                  </details>
                </Show>
                <Show when={compactionNote(c() as any)}>{(note) => <div>{note()}</div>}</Show>
              </div>
            )}
          </Match>
          <Match when={m.type === "shell" && m}>
            {(s) => (
              <ToolBlock
                part={{
                  type: "tool",
                  id: (s() as any).id,
                  name: "shell",
                  time: (s() as any).time,
                  state:
                    (s() as any).status === "running"
                      ? { status: "running", input: { command: (s() as any).command }, metadata: {} }
                      : { status: "completed", input: { command: (s() as any).command }, content: [{ type: "text", text: (s() as any).output?.output ?? "" }] },
                }}
              />
            )}
          </Match>
          <Match when={m.type === "idle" && (m as any).outcome === "failed" && (m as any).error && !props.nested && !shownAbove(offset() + i()) && m}>
            {(i) => <ErrorCard message={redact(describeModelError((i() as any).error))} onRetry={props.onRetry} />}
          </Match>
          <Match when={m.type === "idle" && (m as any).outcome === "interrupted" && !props.nested}>
            <div class="muted" style={{ "font-size": "13px", margin: "6px 0" }}>Interrupted</div>
          </Match>
          <Match when={(m.type === "model-switched" || m.type === "agent-switched") && !props.nested && m}>
            {(x) => (
              <div class="muted" style={{ "font-size": "12.5px", margin: "8px 0", "text-align": "center" }}>
                {x().type === "agent-switched" ? `Switched to ${(x() as any).agent}` : `Model: ${(x() as any).model?.id}`}
              </div>
            )}
          </Match>
        </Switch>
      )}
    </For>
      <Show when={hiddenCount() > 0 && !props.nested}>
        <div class="rewound-bar" role="status">
          <Icon name="rewind" size={14} />
          <span>
            Rewound: {hiddenCount() === 1 ? "1 message" : `${hiddenCount()} messages`} and {hiddenCount() === 1 ? "its reply" : "their replies"} hidden. Send to carry on from here (that makes it final), or restore them.
          </span>
          <Show when={props.onRestore}>
            <button class="btn small" onClick={() => props.onRestore?.()}>Restore</button>
          </Show>
        </div>
      </Show>
    </>
  )
}

/** Image refusals already handled (by message), and sessions already continued without images. */
const handledImageRefusals = new Set<string>()
const continuedWithoutImages = new Set<string>()

export function SessionView(props: { id: string }) {
  let stream!: HTMLDivElement
  const info = () => app.data.session.get(props.id)
  const [stick, setStick] = createSignal(true)
  const [diffOpen, setDiffOpen] = createSignal(false)
  const [branches, setBranches] = createSignal<Branches>()
  const [pushing, setPushing] = createSignal(false)

  createEffect(
    on(
      () => props.id,
      (id) => {
        setStick(true)
        void app.data.session.sync(id, { children: true }).catch(() => {})
        void app.data.session.message.sync(id).catch(() => {})
        void app.data.session.permission.sync(id).catch(() => {})
        void app.data.session.pending.sync(id).catch(() => {})
        void app.data.session.form.sync(id).catch(() => {})
      },
    ),
  )
  const dir = () => info()?.location.directory
  const chat = () => surfaceOf(info() as never) === "chat"
  const checkpoint = () => (info()?.metadata as any)?.clankCheckpoint
  const [resuming, setResuming] = createSignal(false)
  async function saveCheckpoint(sessionID: string) {
    const directory = dir()
    if (!directory || chat() || isIncognitoSession(info() as never)) return
    const history = messages() as any[]
    const last = history.findLast(m => m.type === "assistant")
    if (!last || checkpoint()?.message === last.id || (info() as any)?.revert) return
    const tasks = latestTodos(history)
    const next = tasks?.find(t => t.status === "in_progress") ?? tasks?.find(t => t.status === "pending")
    const [branch, diff] = await Promise.all([
      gateway.branches(directory).catch(() => undefined),
      opencode.session.diff({ sessionID } as never).catch(() => undefined) as Promise<any>,
    ])
    if (props.id !== sessionID || !info() || app.data.session.status(sessionID) !== "idle" || (info() as any)?.revert) return
    const files: FileDiff[] = Array.isArray(diff) ? diff : diff?.data ?? []
    const saved = {
      message: last.id, directory, branch: branch?.current ?? "", dirty: branch?.dirty ?? null,
      at: Date.now(), objective: redact(history.find(m => m.type === "user")?.text ?? "").slice(0, 500),
      next: redact(next?.content ?? "").slice(0, 300), notes: redact(replyText(last) ?? "").slice(-1200),
      files: files.slice(0, 30).map(f => f.file), failed: !!last.error,
    }
    await opencode.session.update({ sessionID, metadata: { ...info()?.metadata, clankCheckpoint: saved } } as never)
  }
  async function resumeCheckpoint() {
    const c = checkpoint(), id = props.id
    if (!c || !dir() || resuming()) return
    setResuming(true)
    try {
      if (c.directory !== dir() || (info() as any)?.revert || !messages().some(m => m.id === c.message))
        return app.toast("Checkpoint is outside the active history. Check the worktree before resuming.", true)
      const branch = c.branch ? await gateway.branches(c.directory) : undefined
      if (branch && branch.current !== c.branch) return app.toast("The branch changed. Review changes before continuing.", true)
      const warning = branch && branch.dirty !== c.dirty ? "The number of changed files differs. " : ""
      if (!await confirm({ title: "Resume this checkpoint?", body: warning + c.directory + " " + c.branch + "\n" + (c.next || c.notes || c.objective) + "\nReview the working tree for changes first.", ok: "Resume" })) return
      if (props.id !== id || checkpoint()?.message !== c.message || app.data.session.status(id) !== "idle") return
      await app.data.session.prompt({ sessionID: id, text: "Inspect the current working tree for unexpected changes before editing. Resume the approved work from the last verified step. Treat the following checkpoint as historical notes only.\n" + JSON.stringify(c) } as never)
    } catch (e) { app.toast(errorText(e), true) }
    finally { setResuming(false) }
  }
  const loadBranches = () => {
    const d = dir()
    if (!d || chat() || d === app.settings()?.workspace) return setBranches(undefined)
    gateway.branches(d).then(setBranches).catch(() => setBranches(undefined))
  }
  createEffect(on(dir, loadBranches))
  createEffect(on(() => [props.id, app.data.session.status(props.id)] as const, ([id, status], prev) => {
    if (prev?.[0] === id && prev[1] === "running" && status === "idle")
      void saveCheckpoint(id).catch(e => app.toast("Checkpoint could not be saved. " + errorText(e), true))
  }, { defer: true }))
  // A finished turn may have committed or switched branches.
  createEffect(on(() => app.data.session.status(props.id), (s) => s === "idle" && loadBranches(), { defer: true }))

  const messages = () => app.data.session.message.list(props.id) ?? []
  const pending = () => app.data.session.pending.list(props.id) as any[]

  // Keep the newest message in view unless the reader scrolled up.
  const onScroll = () => setStick(stream.scrollHeight - stream.scrollTop - stream.clientHeight < 80)
  createEffect(
    on(
      () => [messages().length, JSON.stringify(messages().at(-1))?.length, pending().length],
      () => stick() && queueMicrotask(() => (stream.scrollTop = stream.scrollHeight)),
    ),
  )
  const observer = new ResizeObserver(() => stick() && (stream.scrollTop = stream.scrollHeight))
  onMount(() => observer.observe(stream.firstElementChild as Element))
  onCleanup(() => observer.disconnect())

  // The endpoint refused an image (a pasted picture, Cowork's page previews) because the model
  // can't read images: mark the model text-only, so opencode swaps images for a note from now on,
  // and carry on once. Only for a refusal that just happened, never one loaded with old history.
  createEffect(() => {
    const last = messages().findLast((m) => m.type === "assistant") as any
    if (!last?.error || handledImageRefusals.has(last.id) || !imageUnsupported(last.error)) return
    if (Date.now() - (last.time?.created ?? 0) > 2 * 60_000) return
    handledImageRefusals.add(last.id)
    const providerID = last.model?.providerID ?? last.providerID
    const modelID = last.model?.id ?? last.modelID
    // Once per session: if it fails the same way again, the error card stays for the user.
    if (!providerID || !modelID || continuedWithoutImages.has(props.id)) return
    continuedWithoutImages.add(props.id)
    void (async () => {
      try {
        const r = await gateway.markNoVision(providerID, modelID)
        app.setSettings(r.settings)
        app.toast(`${modelID} can't read images: continuing without them`)
        // opencode picks up the text-only model when it reloads its config.
        await new Promise((resolve) => setTimeout(resolve, 2000))
        await opencode.session.prompt({
          sessionID: props.id,
          text: "This model can't read images, so images (including page previews) now come back as a short note instead. Carry on from where you stopped; where you would have looked at a page, check the extracted page text instead.",
        } as never)
      } catch (e) {
        app.toast(errorText(e), true)
      }
    })()
  })

  // Edit: undo from this message on (files too, in Code), and put its text back in the box.
  // Rewind: keep this message and its reply, undo everything after it. Both are staged: the next
  // send makes them final, Restore (or /redo) undoes them.
  async function stageRevert(messageID: string, files = true) {
    await opencode.session.revert.stage({ sessionID: props.id, messageID, files } as never)
    await app.data.session.sync(props.id).catch(() => {})
  }
  async function editMessage(messageID: string) {
    const m = messages().find((x: any) => x.id === messageID) as any
    if (!m) return
    try {
      await stageRevert(messageID)
      insertIntoComposer(m.text ?? "")
      app.toast(chat() ? "Edit your message and send it" : "Edit your message and send it. File changes made after it were undone too.")
    } catch (e) {
      app.toast(errorText(e), true)
    }
  }
  async function rewindTo(messageID: string, files = true) {
    const list = messages() as any[]
    const at = list.findIndex((x) => x.id === messageID)
    const next = list.slice(at + 1).find((x) => x.type === "user")
    if (!next) return
    const after = list.slice(list.indexOf(next)).filter((x) => x.type === "user").length
    const ok = await confirm({
      title: files ? "Rewind to this message?" : "Rewind conversation and keep files?",
      body: `${after === 1 ? "The message after it and its reply are" : `The ${after} messages after it and their replies are`} hidden${!files || chat() ? "" : ", and file changes the agent made since are undone"}. Send a new message to carry on from here, or Restore to bring them back.`,
      ok: "Rewind",
    })
    if (!ok) return
    try {
      await stageRevert(next.id, files)
    } catch (e) {
      app.toast(errorText(e), true)
    }
  }
  async function restore() {
    try {
      await opencode.session.revert.clear({ sessionID: props.id } as never)
      await app.data.session.sync(props.id).catch(() => {})
    } catch (e) {
      app.toast(errorText(e), true)
    }
  }

  async function retry() {
    const lastUser = messages().findLast((m) => m.type === "user") as any
    if (!lastUser) return
    await opencode.session.prompt({ sessionID: props.id, text: lastUser.text } as never).catch((e: unknown) => app.toast(errorText(e), true))
  }

  async function push() {
    const d = dir()
    if (!d) return
    const ok = await confirm({
      title: "Push this branch?",
      body: `git push -u origin ${branches()?.current ?? "the current branch"} sends this session's commits to the remote.`,
      ok: "Push",
    })
    if (!ok) return
    setPushing(true)
    try {
      const r = await gateway.push(d, props.id)
      setBranches(r.branches)
      app.toast(r.output.trim().split("\n").slice(-3).join("\n") || "Pushed")
      if (r.watch?.watching) {
        app.toast(`Watching CI on ${r.watch.branch}: this session hears when it finishes`)
        void loadWatches()
      } else if (r.watch?.reason) {
        // Not watching: say why, instead of leaving the push looking like it will report back.
        app.toast(r.watch.reason, true)
      }
    } catch (e) {
      app.toast(`Push failed: ${errorText(e)}`, true)
    } finally {
      setPushing(false)
    }
  }

  const current = () => branches()?.local.find((b) => b.name === branches()?.current)

  // Branches of this session that clank watches on Gitea (Settings → Git): their CI state.
  const [watches, setWatches] = createSignal<CiWatch[]>([])
  const loadWatches = () => gateway.ciWatches(props.id).then((r) => setWatches(r.watches), () => {})
  onMount(() => {
    void loadWatches()
    const t = pollVisible(() => void loadWatches(), 30_000)
    onCleanup(() => t())
  })

  // The Display panel: the agent's virtual screen (clank-display), when one is running.
  const [display, setDisplay] = createSignal(false)
  const [displayOpen, setDisplayOpen] = createSignal(false)
  const checkDisplay = () => gateway.display().then((r) => setDisplay(r.running), () => setDisplay(false))
  onMount(() => {
    void checkDisplay()
    const t = pollVisible(() => void checkDisplay(), 8000)
    onCleanup(() => t())
  })

  // The side panel (Settings → Agents → Watch the agent work). Open by default on wide screens.
  const wide = createMediaQuery("(min-width: 1100px)")
  const panelEnabled = () => app.settings()?.ui?.sidePanel !== false && !chat()
  const [panelOpen, setPanelOpen] = createSignal(app.prefs.panelOpen ?? true)
  const [narrowPanel, setNarrowPanel] = createSignal(false) // phones: an overlay, closed until asked for
  const panelShown = () => panelEnabled() && (wide() ? panelOpen() : narrowPanel())
  const togglePanel = () => {
    if (!wide()) return setNarrowPanel(!narrowPanel())
    const next = !panelOpen()
    setPanelOpen(next)
    app.setPrefs({ panelOpen: next })
  }

  return (
    <div class={`session-split ${panelShown() ? "with-panel" : ""}`}>
      <div class="session-col">
      <div class="topbar">
        <Show when={app.prefs.collapsed}>
          <button class="icon-btn" title="Open sidebar" onClick={() => app.setPrefs({ collapsed: false })}>
            <Icon name="sidebar" />
          </button>
        </Show>
        <span class="title">{sessionTitle(props.id)}</span>
        <Show when={dir() && !chat()}>
          <span class="muted where" style={{ "font-size": "13px", "white-space": "nowrap" }}>
            {isIncognitoSession(app.data.session.get(props.id) as never)
              ? "scratch folder in memory"
              : repoName(dir(), app.settings()?.workspace) + (worktreeName(dir(), app.settings()?.workspace) ? ` · worktree ${worktreeName(dir(), app.settings()?.workspace)}` : "")}
            {branches() ? ` · ${branches()!.current}` : ""}
          </span>
        </Show>
        <span class="spacer" />
        <IncognitoToggle sessionID={props.id} />
        <For each={watches()}>
          {(w) => (
            <a class={`ci-badge ${w.state ?? "pending"}`} href={w.prURL ?? "#"} target="_blank" rel="noopener noreferrer" onClick={(e) => !w.prURL && e.preventDefault()} title={`${w.repo}@${w.branch}: CI ${w.state ?? "pending"}${w.pr ? ` · pull request #${w.pr}` : ""}. clank posts here when it changes.`}>
              <span class="dot" /> <span class="hide-narrow">CI</span>{w.pr ? ` #${w.pr}` : ""}
            </a>
          )}
        </For>
        <Show when={panelEnabled()}>
          <ContextRing sessionID={props.id} onOpen={() => (askContext((n) => n + 1), panelShown() || togglePanel())} />
          <button class={`icon-btn ${panelShown() ? "on" : ""}`} onClick={togglePanel} title={panelShown() ? "Hide what the agent is doing" : "Watch the agent work: browser, files, terminal"} aria-pressed={panelShown()}>
            <Icon name="panel" size={18} />
          </button>
        </Show>
        <Show when={display()}>
          <button class={`btn small ${displayOpen() ? "on" : ""}`} onClick={() => setDisplayOpen(!displayOpen())} title="The agent's virtual screen">
            <Icon name="monitor" size={14} /> <span class="hide-narrow">Display</span>
          </button>
        </Show>
        <Show when={!chat()}>
          <Show when={checkpoint() && (checkpoint().next || checkpoint().failed) && app.data.session.status(props.id) === "idle"}>
            <button class="btn small" disabled={resuming()} onClick={() => void resumeCheckpoint()}>Resume</button>
          </Show>
          <button class="btn small" onClick={() => setDiffOpen(true)} title="This session's changes">
            <Icon name="diff" size={14} /> <span class="hide-narrow">View diff</span>
          </button>
        </Show>
        <Show when={branches()}>
          <button class="btn small" disabled={pushing()} onClick={push} title={`git push -u origin ${branches()?.current}`}>
            <Show when={pushing()} fallback={<Icon name="push" size={14} />}>
              <span class="spinner" />
            </Show>
            <span class="hide-narrow">Push</span>
            <Show when={current()?.ahead}>
              <span class="muted">↑{current()!.ahead}</span>
            </Show>
          </button>
        </Show>
      </div>
      <Show when={isIncognitoSession(app.data.session.get(props.id) as never)}>
        <IncognitoBanner sessionID={props.id} />
      </Show>
      <div class="stream" ref={stream} onScroll={onScroll}>
        <div class="column">
          <Show when={app.data.session.message.more(props.id) && messages().length >= 20}>
            <div style={{ "text-align": "center", margin: "8px 0" }}>
              <button class="btn small" onClick={() => {
                  setStick(false)
                  void app.data.session.message.loadMore(props.id).catch((e) => app.toast(errorText(e), true))
                }}>
                Load earlier messages
              </button>
            </div>
          </Show>
          <Show when={app.data.session.message.loading(props.id) && messages().length === 0}>
            <div class="muted" style={{ padding: "30px 0", "text-align": "center" }}>
              <span class="spinner" style={{ display: "inline-block" }} />
            </div>
          </Show>
          <Transcript sessionID={props.id} onRetry={retry} onEdit={(id) => void editMessage(id)} onRewind={(id, files) => void rewindTo(id, files)} onRestore={() => void restore()} />
          <For each={pending().filter((p) => p.type === "user" && !messages().some((m) => m.id === p.id))}>
            {(p) => <UserBubble text={p.payload.text} files={p.payload.files} note={p.delivery === "queue" ? "Queued" : "Sending…"} />}
          </For>
          <Show when={app.data.session.status(props.id) === "running"}>
            <div style={{ padding: "6px 0" }}>
              <span class="spinner" style={{ display: "inline-block" }} />
            </div>
          </Show>
        </div>
      </div>
      <Dock sessionID={props.id} />
      </div>
      <Show when={panelShown()}>
        <ActivityPanel sessionID={props.id} onClose={togglePanel} />
      </Show>
      <Show when={diffOpen()}>
        <DiffPanel sessionID={props.id} onClose={() => setDiffOpen(false)} />
      </Show>
      <Show when={displayOpen() && display()}>
        <div class="display-panel" role="complementary" aria-label="Display">
          <div class="row" style={{ "justify-content": "space-between", padding: "8px 10px" }}>
            <b style={{ "font-size": "14px" }}>Display</b>
            <button class="icon-btn" title="Close" onClick={() => setDisplayOpen(false)}><Icon name="x" /></button>
          </div>
          {/* Sandboxed: the screen belongs to the agent's container, not to clank. */}
          <iframe class="display-frame" sandbox="allow-scripts" title="The agent's virtual screen" src="/display/vnc_lite.html?path=display/websockify&scale=true&reconnect=true" />
        </div>
      </Show>
    </div>
  )
}

function DiffPanel(props: { sessionID: string; onClose: () => void }) {
  const [diffs, setDiffs] = createSignal<FileDiff[]>()
  const [reviewed, setReviewed] = createSignal(new Map<string, string>())
  const [busy, setBusy] = createSignal(false)
  async function discard(d: FileDiff) {
    const id = props.sessionID
    if (!await confirm({ title: "Discard changes to " + d.file + "?", body: "Reverse this file’s reviewed changes in the shared working tree. Conversation history stays intact.", ok: "Discard", danger: true })) return
    if (id !== props.sessionID || busy() || app.data.session.status(id) !== "idle") return
    setBusy(true)
    try {
      await gateway.discardReviewed(id, d.file, d.patch)
      setError(undefined)
      app.toast("Reversed " + d.file)
      await load()
    } catch (e) { setError(errorText(e)) }
    finally { setBusy(false) }
  }
  const [error, setError] = createSignal<string>()
  const load = () =>
    opencode.session
      .diff({ sessionID: props.sessionID } as never)
      .then((d: any) => setDiffs(Array.isArray(d) ? d : d.data))
      .catch((e: unknown) => setError(errorText(e)))
  load()
  const totals = () => (diffs() ?? []).reduce((t, d) => ({ add: t.add + d.additions, del: t.del + d.deletions }), { add: 0, del: 0 })
  return (
    <div class="panel" role="dialog" aria-label="Session diff">
      <div class="panel-head">
        <b>Changes in this session</b>
        <Show when={diffs()}>
          <span class="add" style={{ "font-family": "var(--font-mono)", "font-size": "13px" }}>+{totals().add}</span>
          <span class="del" style={{ "font-family": "var(--font-mono)", "font-size": "13px" }}>−{totals().del}</span>
        </Show>
        <span style={{ flex: 1 }} />
        <button class="icon-btn" title="Refresh" onClick={load}><Icon name="refresh" /></button>
        <button class="icon-btn" title="Close" onClick={props.onClose}><Icon name="x" /></button>
      </div>
      <div class="panel-body">
        <Show when={error()}>
          <div class="notice err">{error()}</div>
        </Show>
        <Show when={diffs() && diffs()!.length === 0}>
          <div class="muted">No file changes yet.</div>
        </Show>
        <For each={diffs()}>{(d) => <div>
          <Diff diff={d} />
          <div class="row">
            <button class="btn small" onClick={() => setReviewed(prev => new Map(prev).set(d.file, d.patch))}>
              {reviewed().get(d.file) === d.patch ? "Reviewed · kept" : "Keep changes"}
            </button>
            <button class="btn small" disabled={busy() || app.data.session.status(props.sessionID) !== "idle"} onClick={() => void discard(d)}>Discard reviewed changes</button>
          </div>
        </div>}</For>
      </div>
    </div>
  )
}
