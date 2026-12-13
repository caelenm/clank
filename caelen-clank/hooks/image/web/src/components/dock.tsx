// What sits above and in the composer for an open session: the todo checklist, questions the
// agent asked (forms), the permission card, then the composer itself.
import { createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import type { PermissionRequest } from "@opencode/client"
import { app, errorText, surfaceOf } from "../lib/state"
import { gateway, opencode } from "../lib/api"
import { RepoCard, RequestCard } from "./assist"
import { Composer } from "./composer"
import { Icon } from "./icons"
import { Diff, type FileDiff } from "./tools"
import { draftMessage, latestTodos, setTaskDraft, taskDraft, type Todo } from "../lib/tasks"

function useTodos(sessionID: () => string) {
  return createMemo<Todo[] | undefined>(() => latestTodos((app.data.session.message.list(sessionID()) ?? []) as any[]))
}

/** The task list: the agent's, or the user's edited copy until it is sent. */
export function TodoCard(props: { sessionID: string; todos: Todo[] | undefined }) {
  const draft = () => taskDraft(props.sessionID)
  const list = () => draft() ?? props.todos ?? []
  const done = () => list().filter((t) => t.status === "completed").length
  const active = () => list().some((t) => t.status === "pending" || t.status === "in_progress")
  const [open, setOpen] = createSignal<boolean>()
  const [adding, setAdding] = createSignal("")
  const [sending, setSending] = createSignal(false)
  const edit = (next: Todo[]) => setTaskDraft(props.sessionID, next)
  const toggle = (i: number) => edit(list().map((t, j) => (j === i ? { ...t, status: t.status === "completed" ? "pending" : "completed" } : t)))
  const remove = (i: number) => edit(list().filter((_, j) => j !== i))
  const add = () => {
    const text = adding().trim()
    if (!text) return
    edit([...list(), { content: text.slice(0, 200), status: "pending" }])
    setAdding("")
  }
  const session = () => app.data.session.get(props.sessionID) as any
  const planning = () => session()?.agent === "plan" && surfaceOf(session()) === "code"
  async function approvePlan() {
    const sessionID = props.sessionID
    const info = session()
    const model = info?.model
    const modes = app.settings()?.endpoints.find(e => e.providerID === model?.providerID)?.models.find(m => m.id === model?.id)?.modes
    if (modes?.length && !modes.includes("build")) return app.toast("Choose a model that supports Build first.", true)
    if (!planning() || sending() || app.data.session.status(sessionID) === "running") return
    const tasks = list().map((t, i) => ({ ...t, id: t.id ?? sessionID + "-" + Date.now() + "-" + i }))
    setSending(true)
    try {
      await gateway.setSessionMode(sessionID, "build")
      await opencode.session.switchAgent({ sessionID, agent: "build" } as never)
      await opencode.session.update({ sessionID, metadata: { ...info.metadata, clankMode: "build",
        clankPlan: { tasks, approvedAt: Date.now(), directory: info.location.directory } } } as never)
      await app.data.session.prompt({ sessionID, text: "I approve this plan. Implement it and verify each acceptance criterion.\n" + draftMessage(tasks) } as never)
      setTaskDraft(sessionID, undefined)
    } catch (e) {
      app.toast(errorText(e), true)
    } finally {
      void app.data.session.sync(sessionID)
      setSending(false)
    }
  }
  async function sendNow() {
    const d = draft()
    if (!d) return
    setSending(true)
    try {
      await app.data.session.prompt({ sessionID: props.sessionID, text: draftMessage(d) } as never)
      setTaskDraft(props.sessionID, undefined)
    } catch (e) {
      app.toast(errorText(e), true)
    } finally {
      setSending(false)
    }
  }
  return (
    <div class="todo">
      <button class="nested-head" onClick={() => setOpen(!(open() ?? active()))}>
        <Icon name="list" size={15} />
        <b>Tasks</b>
        <span class="muted">{done()} of {list().length} done</span>
        <Show when={draft()}>
          <span class="badge clank">edited</span>
        </Show>
      </button>
      <Show when={open() ?? (active() || Boolean(draft()))}>
        <div class="todo-list">
          <For each={list()}>
            {(t, i) => (
              <div class={`todo-item ${t.status === "completed" || t.status === "cancelled" ? "done" : ""} ${t.status === "in_progress" ? "now" : ""}`}>
                <input type="checkbox" checked={t.status === "completed"} disabled={t.status === "cancelled"} onChange={() => toggle(i())} aria-label={`Done: ${t.content}`} />
                <div class="grow">
                  <Show when={planning()} fallback={<span>{t.content}</span>}>
                    <input aria-label="Plan task" maxLength={500} value={t.content} onChange={ev => edit(list().map((x, j) => j === i() ? { ...x, content: ev.currentTarget.value.trim() || x.content } : x))} />
                    <input aria-label="Acceptance criterion" placeholder="Done when…" maxLength={500} value={t.acceptance ?? ""} onChange={ev => edit(list().map((x, j) => j === i() ? { ...x, acceptance: ev.currentTarget.value.trim() } : x))} />
                  </Show>
                </div>
                <Show when={t.status === "in_progress"}>
                  <span class="badge">now</span>
                </Show>
                <button class="icon-btn tiny" title="Remove" onClick={() => remove(i())}><Icon name="x" size={12} /></button>
              </div>
            )}
          </For>
          <Show when={planning() && active()}>
            <button class="btn small primary" disabled={sending() || app.data.session.status(props.sessionID) === "running"} onClick={() => void approvePlan()}>Approve plan and build</button>
          </Show>
          <div class="todo-add">
            <input placeholder="Add a task" value={adding()} onInput={(e) => setAdding(e.currentTarget.value)} onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), add())} />
            <button class="btn small" disabled={!adding().trim()} onClick={add}>Add</button>
          </div>
          <Show when={draft()}>
            <div class="row todo-draft">
              <span class="muted grow">Your changes go to the agent with your next message.</span>
              <button class="btn small" onClick={() => setTaskDraft(props.sessionID, undefined)}>Discard</button>
              <button class="btn small primary" disabled={sending()} onClick={() => void sendNow()}>Send now</button>
            </div>
          </Show>
        </div>
      </Show>
    </div>
  )
}

const ACTION_LABEL: Record<string, string> = {
  shell: "Run a command",
  bash: "Run a command",
  edit: "Edit a file",
  write: "Write a file",
  read: "Read a file",
  external_directory: "Use a folder outside this repo",
  webfetch: "Fetch a web page",
  websearch: "Search the web",
}

export function PermissionCard(props: { request: PermissionRequest; count: number }) {
  const [denying, setDenying] = createSignal(false)
  const [reason, setReason] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const r = () => props.request as PermissionRequest & { metadata?: Record<string, any> }
  const diffs = () => {
    const m = r().metadata ?? {}
    const files = (m.files ?? m.diffs) as FileDiff[] | undefined
    if (Array.isArray(files)) return files.filter((f) => f && typeof f.patch === "string")
    const patch = m.diff ?? m.patch
    if (typeof patch === "string") return [{ file: String(m.path ?? m.filePath ?? r().resources[0] ?? ""), patch, additions: 0, deletions: 0, status: "modified" }]
    return []
  }
  async function reply(decision: "once" | "always" | "reject", message?: string) {
    if (busy()) return
    setBusy(true)
    try {
      await app.data.session.permission.reply({
        sessionID: r().sessionID,
        requestID: r().id,
        decision,
        ...(message ? { message } : {}),
      } as never)
    } catch (e) {
      app.toast(errorText(e), true)
    } finally {
      setBusy(false)
    }
  }
  onMount(() => {
    const key = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement
      // Typing elsewhere wins, except in an empty composer, where focus sits after sending.
      const emptyComposer = t instanceof HTMLTextAreaElement && t.closest(".composer") && t.value === ""
      if ((t.closest("input, textarea, [contenteditable]") && !emptyComposer) || e.metaKey || e.ctrlKey || e.altKey) return
      if (e.key === "1") reply("once")
      else if (e.key === "2") reply("always")
      else if (e.key === "3") setDenying(true)
      else return
      e.preventDefault()
    }
    document.addEventListener("keydown", key)
    onCleanup(() => document.removeEventListener("keydown", key))
  })
  return (
    <div class="perm" role="alertdialog" aria-label="Permission request">
      <div class="perm-head">
        <Icon name="shield" size={16} />
        <span class="what">{ACTION_LABEL[r().action] ?? r().action}</span>
        <span class="muted">({r().action})</span>
        <Show when={props.count > 1}>
          <span class="muted" style={{ "margin-left": "auto" }}>1 of {props.count}</span>
        </Show>
      </div>
      <Show when={r().message}>
        <div style={{ "font-size": "14px" }}>{r().message}</div>
      </Show>
      <Show when={r().resources.length}>
        <div class="perm-res">{r().resources.join("\n")}</div>
      </Show>
      <For each={diffs()}>{(d) => <Diff diff={d} />}</For>
      <Show
        when={!denying()}
        fallback={
          <form
            class="perm-deny"
            onSubmit={(e) => {
              e.preventDefault()
              void reply("reject", reason().trim() || undefined)
            }}
          >
            <input placeholder="Tell the agent why (optional)" value={reason()} onInput={(e) => setReason(e.currentTarget.value)} autofocus />
            <button class="btn danger" type="submit" disabled={busy()}>Deny</button>
            <button class="btn" type="button" onClick={() => setDenying(false)}>Back</button>
          </form>
        }
      >
        <div class="perm-actions">
          <button class="btn primary" disabled={busy()} onClick={() => reply("once")}>
            <span class="key">1</span> Allow once
          </button>
          <button class="btn" disabled={busy()} onClick={() => reply("always")} title={(r().save ?? r().resources).join("\n")}>
            <span class="key">2</span> Always allow
            <Show when={(r().save ?? []).length}>
              <span class="muted mono" style={{ "font-size": "12px", "max-width": "260px", overflow: "hidden", "text-overflow": "ellipsis" }}>
                {r().save!.join(", ")}
              </span>
            </Show>
          </button>
          <button class="btn danger" disabled={busy()} onClick={() => setDenying(true)}>
            <span class="key">3</span> Deny
          </button>
        </div>
      </Show>
    </div>
  )
}

type FormField = {
  key: string
  type: string
  title?: string
  description?: string
  required?: boolean
  hidden?: boolean
  options?: { value?: string; label?: string; title?: string; description?: string }[]
  custom?: boolean
  default?: unknown
  placeholder?: string
  url?: string
}

function FormCard(props: { form: { id: string; sessionID: string; title: string; fields: FormField[] } }) {
  const [answer, setAnswer] = createSignal<Record<string, unknown>>(
    Object.fromEntries(props.form.fields.filter((f) => f.default !== undefined).map((f) => [f.key, f.default])),
  )
  const set = (k: string, v: unknown) => setAnswer({ ...answer(), [k]: v })
  const [busy, setBusy] = createSignal(false)
  const optValue = (o: NonNullable<FormField["options"]>[number]) => o.value ?? o.label ?? o.title ?? ""
  const optLabel = (o: NonNullable<FormField["options"]>[number]) => o.label ?? o.title ?? o.value ?? ""
  async function send(cancel = false) {
    setBusy(true)
    try {
      if (cancel) await app.data.session.form.cancel({ sessionID: props.form.sessionID, formID: props.form.id } as never)
      else await app.data.session.form.reply({ sessionID: props.form.sessionID, formID: props.form.id, answer: answer() } as never)
    } catch (e) {
      app.toast(errorText(e), true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div class="perm">
      <div class="perm-head">
        <Icon name="alert" size={16} />
        <span class="what">{props.form.title}</span>
      </div>
      <For each={props.form.fields.filter((f) => !f.hidden)}>
        {(f) => (
          <div class="field" style={{ margin: 0 }}>
            <label>{f.title ?? f.key}</label>
            <Show when={f.description}>
              <div class="hint">{f.description}</div>
            </Show>
            <Show when={f.type === "string" && f.options?.length}>
              <div style={{ display: "flex", "flex-direction": "column", gap: "4px" }}>
                <For each={f.options}>
                  {(o) => (
                    <label class="choice">
                      <input type="radio" name={f.key} checked={answer()[f.key] === optValue(o)} onChange={() => set(f.key, optValue(o))} />
                      <span class="choice-text">
                        <span>{optLabel(o)}</span>
                        <Show when={o.description}><span class="choice-desc">{o.description}</span></Show>
                      </span>
                    </label>
                  )}
                </For>
              </div>
            </Show>
            <Show when={f.type === "multiselect"}>
              <div style={{ display: "flex", "flex-direction": "column", gap: "4px" }}>
                <For each={f.options}>
                  {(o) => {
                    const list = () => (answer()[f.key] as string[] | undefined) ?? []
                    return (
                      <label class="choice">
                        <input
                          type="checkbox"
                          checked={list().includes(optValue(o))}
                          onChange={(e) => set(f.key, e.currentTarget.checked ? [...list(), optValue(o)] : list().filter((x) => x !== optValue(o)))}
                        />
                        <span class="choice-text">
                          <span>{optLabel(o)}</span>
                          <Show when={o.description}><span class="choice-desc">{o.description}</span></Show>
                        </span>
                      </label>
                    )
                  }}
                </For>
              </div>
            </Show>
            <Show when={(f.type === "string" && (!f.options?.length || f.custom)) || f.type === "number" || f.type === "integer"}>
              <input
                class="input"
                type={f.type === "string" ? "text" : "number"}
                placeholder={f.options?.length ? "Or type your own answer" : (f.placeholder ?? "")}
                onInput={(e) => set(f.key, f.type === "string" ? e.currentTarget.value : Number(e.currentTarget.value))}
              />
            </Show>
            <Show when={f.type === "boolean"}>
              <label class="choice">
                <input type="checkbox" checked={Boolean(answer()[f.key])} onChange={(e) => set(f.key, e.currentTarget.checked)} />
                <span class="choice-text">Yes</span>
              </label>
            </Show>
            <Show when={f.type === "external" && f.url}>
              <a href={f.url} target="_blank" rel="noopener noreferrer">{f.url}</a>
            </Show>
          </div>
        )}
      </For>
      <div class="perm-actions">
        <button class="btn primary" disabled={busy()} onClick={() => send()}>Answer</button>
        <button class="btn" disabled={busy()} onClick={() => send(true)}>Dismiss</button>
      </div>
    </div>
  )
}

export function Dock(props: { sessionID: string }) {
  const repoDir = () => {
    const info = app.data.session.get(props.sessionID)
    const dir = info?.location.directory
    return dir && surfaceOf(info as never) === "code" && dir !== (app.settings()?.workspace ?? "/workspace") ? dir : undefined
  }
  const todos = useTodos(() => props.sessionID)
  const showTodos = () => Boolean(todos()?.length || taskDraft(props.sessionID))
  const permissions = createMemo(() => {
    const ids = new Set([props.sessionID, ...app.data.session.family(props.sessionID)])
    return [...ids].flatMap((id) => app.data.session.permission.list(id) ?? [])
  })
  const forms = createMemo(() => {
    const ids = new Set([props.sessionID, ...app.data.session.family(props.sessionID)])
    return [...ids].flatMap((id) => (app.data.session.form.list(id) ?? []) as any[])
  })
  return (
    <div class="dock">
      <div class="column">
        <Show when={showTodos()}>
          <TodoCard sessionID={props.sessionID} todos={todos()} />
        </Show>
        <Show when={forms()[0]}>{(f) => <FormCard form={f()} />}</Show>
        <Show when={permissions()[0]} keyed>
          {(p) => <PermissionCard request={p} count={permissions().length} />}
        </Show>
        <RequestCard sessionID={props.sessionID} />
        <Show when={repoDir()}>{(d) => <RepoCard dir={d()} />}</Show>
        <Composer sessionID={props.sessionID} answering={!!permissions().length || !!forms().length} />
      </div>
    </div>
  )
}
