// Tool calls as collapsible rows: "Bash  npm test", "Edit  server.ts  +12 −3", "Read  src/app.ts".
// opencode V2 runs most tools inside its Code Mode `execute` tool, whose metadata lists the calls
// the script made (`toolCalls`) and the files it changed (`files`); those become one row each.
import { createMemo, createSignal, For, Match, onMount, Show, Switch } from "solid-js"
import { clip, parsePatch, toolLabel } from "../lib/format"
import { hitLimit } from "../lib/process-limit"
import { redact } from "../lib/redact"
import { Icon } from "./icons"
import { SharedFileCard } from "./files"
import { app, errorText } from "../lib/state"
import { gateway } from "../lib/api"

/** What a remember call saved: the memory's id and text (for the Undo button). */
function savedMemory(part: ToolPart) {
  if (part.state.status !== "completed") return undefined
  const m = /Saved to memory \((mem_[0-9a-f]+)[^)]*\): ([\s\S]*)$/.exec(outputText(part.state).trim())
  return m ? { id: m[1], text: m[2] } : undefined
}

function MemoryRow(props: { id: string; text: string }) {
  const [undone, setUndone] = createSignal(false)
  return (
    <div class={`memory-row ${undone() ? "undone" : ""}`}>
      <Icon name="sparkle" size={14} />
      <span class="grow">
        <b>{undone() ? "Memory removed" : "Memory saved"}</b> <span class="muted">{props.text}</span>
      </span>
      <Show when={!undone()}>
        <button
          class="btn small"
          onClick={async () => {
            try {
              await gateway.removeMemory(props.id)
              setUndone(true)
            } catch (e) {
              app.toast(errorText(e), true)
            }
          }}
        >
          Undo
        </button>
      </Show>
    </div>
  )
}

/** The file a share_file call handed over: the copy in /workspace/shared. */
function sharedFile(part: ToolPart) {
  if (part.state.status !== "completed") return undefined
  const meta = (part.state.metadata ?? {}) as Record<string, any>
  const structured = meta.structuredContent ?? meta.structured ?? meta.result
  const text = outputText(part.state)
  const name = structured?.name ?? /Shared (.+?) \((\d+) bytes\)/.exec(text)?.[1]
  if (!name) return undefined
  const size = structured?.size ?? Number(/\((\d+) bytes\)/.exec(text)?.[1])
  const input = part.state.input as { title?: string; note?: string }
  return {
    name,
    path: structured?.path ?? `/workspace/shared/${name}`,
    size: Number.isFinite(size) ? size : undefined,
    title: input?.title,
    note: input?.note,
  }
}

const KINDS: [RegExp, "pdf" | "image" | "video" | "audio" | "html" | "text"][] = [
  [/\.pdf$/i, "pdf"],
  [/\.(png|jpe?g|gif|webp|avif|svg)$/i, "image"],
  [/\.(mp4|webm)$/i, "video"],
  [/\.(mp3|wav|ogg)$/i, "audio"],
  [/\.html?$/i, "html"],
  [/\.(txt|md|csv|json|tex|bib|py|js|ts|tsx|go|rs|c|h|sh|toml|ya?ml|xml|css|sql|log)$/i, "text"],
]
const kindFor = (name: string) => KINDS.find(([re]) => re.test(name))?.[1] ?? "binary"

type ToolState =
  | { status: "streaming"; input: string }
  | { status: "running"; input: Record<string, unknown>; metadata: Record<string, any> }
  | { status: "completed"; input: Record<string, unknown>; content: { type: string; text?: string; uri?: string; mime?: string }[]; metadata?: Record<string, any> }
  | { status: "error"; input: Record<string, unknown>; error: { message: string }; content?: { type: string; text?: string }[]; metadata?: Record<string, any> }
export type ToolPart = { type: "tool"; id: string; name: string; state: ToolState; time: { created: number } }
export type FileDiff = { file: string; patch: string; additions: number; deletions: number; status: string }
type Call = { tool: string; status: string; input?: Record<string, unknown> }

export const outputText = (state: ToolState) => {
  if (state.status === "error") return redact([state.error?.message, ...(state.content ?? []).map((c) => c.text ?? "")].filter(Boolean).join("\n"))
  if (state.status !== "completed") return ""
  return redact(state.content.map((c) => (c.type === "text" ? c.text ?? "" : `[${c.mime ?? "file"}]`)).join("\n"))
}

function pretty(text: string) {
  try {
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === "object" && typeof parsed.output === "string") {
      const rest = { ...parsed }
      delete rest.output
      return `${parsed.output}${Object.keys(rest).length ? `\n— ${Object.entries(rest).map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : v}`).join(", ")}` : ""}`
    }
    return JSON.stringify(parsed, null, 2)
  } catch {
    return text
  }
}

function StatusIcon(props: { status: string }) {
  return (
    <span class="status">
      <Switch fallback={<Icon name="check" class="ok-ic" size={15} />}>
        <Match when={props.status === "running" || props.status === "streaming" || props.status === "pending"}>
          <span class="spinner" />
        </Match>
        <Match when={props.status === "error" || props.status === "failed"}>
          <Icon name="x" class="err-ic" size={15} />
        </Match>
      </Switch>
    </span>
  )
}

export function Clipped(props: { text: string; limit?: number }) {
  const [all, setAll] = createSignal(false)
  const c = createMemo(() => clip(props.text, props.limit ?? 30))
  return (
    <>
      <pre class="tool-pre">{all() ? props.text : c().text}</pre>
      <Show when={c().hidden > 0 && !all()}>
        <button class="show-more" onClick={() => setAll(true)}>
          Show {c().hidden} more line{c().hidden === 1 ? "" : "s"}
        </button>
      </Show>
    </>
  )
}

/** A note on one line of a diff, written under it. */
function LineNote(props: { line: number; onDone: (note?: string) => void }) {
  let el!: HTMLTextAreaElement
  onMount(() => el.focus({ preventScroll: true }))
  const submit = () => (el.value.trim() ? props.onDone(el.value) : el.focus())
  return (
    <form
      class="cm-comment-box"
      onSubmit={(e) => (e.preventDefault(), submit())}
      onKeyDown={(e) => {
        if (e.key === "Escape") (e.stopPropagation(), props.onDone())
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) (e.preventDefault(), submit())
      }}
    >
      <label>Comment on line {props.line}<textarea ref={el} rows={2} placeholder="What should the agent know or do here?" /></label>
      <div><button type="button" class="btn small" onClick={() => props.onDone()}>Cancel</button><button class="btn small primary">Add to message</button></div>
    </form>
  )
}

export function Diff(props: { diff: FileDiff; collapsed?: boolean; onComment?: (c: { path: string; line: number; code: string; note: string }) => void; onNoting?: (writing: boolean) => void }) {
  const [noting, setNoteLine] = createSignal<object>()
  const setNoting = (line?: object) => (setNoteLine(line), props.onNoting?.(Boolean(line)))
  const lines = createMemo(() => parsePatch(props.diff.patch))
  return (
    <div class="diff">
      <div class="diff-file">
        <span class="name">{props.diff.file}</span>
        <span class="add">+{props.diff.additions}</span>
        <span class="del">−{props.diff.deletions}</span>
      </div>
      <div class="diff-lines">
        <For each={lines()}>
          {(l) => (
            <>
            <div class={`dl ${l.kind}`}>
              <span class="g" />
              <span class="n">{l.kind === "del" ? l.old : l.kind === "hunk" ? "" : l.new}</span>
              <span class="t">{l.kind === "hunk" ? l.text : l.text || " "}</span>
              <Show when={props.onComment && l.kind !== "hunk" && (l.new ?? l.old)}>
                <button class="dl-add" title="Comment on this line" onClick={() => setNoting(noting() === l ? undefined : l)}>+</button>
              </Show>
            </div>
            <Show when={noting() === l}>
              <LineNote line={(l.new ?? l.old)!} onDone={(note) => (setNoting(undefined), note && props.onComment!({ path: props.diff.file, line: (l.new ?? l.old)!, code: l.kind === "del" ? `${l.text}  (removed)` : l.text, note }))} />
            </Show>
            </>
          )}
        </For>
      </div>
    </div>
  )
}

function Row(props: {
  verb: string
  target: string
  status: string
  stat?: { add: number; del: number }
  children?: any
  defaultOpen?: boolean
}) {
  const [open, setOpen] = createSignal(props.defaultOpen ?? false)
  return (
    <div class="tool">
      <button class={`tool-row ${open() ? "open" : ""}`} onClick={() => setOpen(!open())} aria-expanded={open()}>
        <Icon name="chevron" class="chev" size={13} />
        <span class="verb">{props.verb}</span>
        <span class="target">{props.target}</span>
        <Show when={props.stat}>
          {(s) => (
            <span class="stat">
              <span class="add">+{s().add}</span> <span class="del">−{s().del}</span>
            </span>
          )}
        </Show>
        <StatusIcon status={props.status} />
      </button>
      <Show when={open()}>
        <div class="tool-body">{props.children}</div>
      </Show>
    </div>
  )
}

function inputText(tool: string, input: Record<string, unknown> | undefined) {
  const text = rawInputText(tool, input)
  // What the agent ran, with any credential in it masked: the model still had the plain text.
  return redact(text)
}

function rawInputText(tool: string, input: Record<string, unknown> | undefined) {
  if (!input) return ""
  if ((tool === "shell" || tool === "bash") && typeof input.command === "string")
    return `$ ${input.command}${input.workdir ? `\n(in ${input.workdir})` : ""}`
  if (tool === "execute" && typeof input.code === "string") return input.code
  if (tool === "edit" && typeof input.oldString === "string") return `${input.path}`
  return JSON.stringify(input, null, 2)
}

/** One assistant tool part, rendered as one or more rows. */
export function ToolBlock(props: { part: ToolPart; renderChild?: (sessionID: string) => any }) {
  const state = () => props.part.state
  const meta = () => ("metadata" in state() ? ((state() as { metadata?: Record<string, any> }).metadata ?? {}) : {})
  const files = () => (meta().files ?? []) as FileDiff[]
  const input = () => (state().status === "streaming" ? undefined : (state() as { input: Record<string, unknown> }).input)

  return (
    <Switch
      fallback={
        <Row {...toolLabel(props.part.name, input())} status={hitLimit(outputText(state())) ? "error" : state().status}>
          <Show when={input() && Object.keys(input()!).length}>
            <div class="tool-label">Input</div>
            <Clipped text={inputText(props.part.name, input())} />
          </Show>
          <Show when={outputText(state())}>
            <div class="tool-label">{state().status === "error" ? "Error" : "Output"}</div>
            <Clipped text={pretty(outputText(state()))} />
          </Show>
          <For each={files()}>{(d) => <Diff diff={d} />}</For>
        </Row>
      }
    >
      <Match when={/(^|_)remember$/.test(props.part.name) && savedMemory(props.part)}>
        {(m) => <MemoryRow id={m().id} text={m().text} />}
      </Match>
      <Match when={/share_file$/.test(props.part.name) && sharedFile(props.part)}>
        {(f) => <SharedFileCard {...f()} kind={kindFor(f().name)} />}
      </Match>
      <Match when={props.part.name === "execute"}>
        <ExecuteBlock part={props.part} />
      </Match>
      <Match when={props.part.name === "subagent" || props.part.name === "task"}>
        <SubagentBlock part={props.part} renderChild={props.renderChild} />
      </Match>
    </Switch>
  )
}

function ExecuteBlock(props: { part: ToolPart }) {
  const state = () => props.part.state
  const meta = () => ("metadata" in state() ? ((state() as { metadata?: Record<string, any> }).metadata ?? {}) : {})
  const calls = () => (meta().toolCalls ?? []) as Call[]
  const files = () => (meta().files ?? []) as FileDiff[]
  const code = () =>
    state().status === "streaming" ? (state() as { input: string }).input : String((state() as { input: { code?: string } }).input?.code ?? "")
  const output = () => pretty(outputText(state()))
  const fileFor = (call: Call) => {
    const p = String(call.input?.path ?? call.input?.filePath ?? "")
    return files().find((f) => p && (f.file === p || p.endsWith("/" + f.file) || f.file.endsWith("/" + p) || p.endsWith(f.file)))
  }
  // Which of the script's commands it was isn't known, only that what came back isn't to be trusted.
  const failed = () => state().status === "error" || hitLimit(output())
  const unmatched = () => files().filter((f) => !calls().some((c) => fileFor(c) === f))
  const finished = () => state().status === "completed" || state().status === "error"

  return (
    <Show
      when={calls().length > 0}
      fallback={
        <Row verb="Run script" target={code().split("\n").find((l) => l.trim()) ?? ""} status={failed() ? "error" : state().status}>
          <div class="tool-label">Script</div>
          <Clipped text={code()} />
          <Show when={output()}>
            <div class="tool-label">{state().status === "error" ? "Error" : "Output"}</div>
            <Clipped text={output()} />
          </Show>
          <For each={files()}>{(d) => <Diff diff={d} />}</For>
        </Row>
      }
    >
      <For each={calls()}>
        {(call, i) => {
          const label = () => toolLabel(call.tool, call.input)
          const diff = () => fileFor(call)
          const last = () => i() === calls().length - 1
          const status = () => (call.status === "completed" ? (last() && failed() ? "error" : "completed") : call.status)
          return (
            <Row
              verb={label().verb}
              target={label().target}
              status={status()}
              stat={diff() ? { add: diff()!.additions, del: diff()!.deletions } : undefined}
            >
              <Show when={diff()} fallback={<><div class="tool-label">Input</div><Clipped text={inputText(call.tool, call.input)} /></>}>
                {(d) => <Diff diff={d()} />}
              </Show>
              <Show when={last() && finished() && output()}>
                <div class="tool-label">{state().status === "error" ? "Error" : calls().length > 1 ? "Script output" : "Output"}</div>
                <Clipped text={output()} />
              </Show>
              <Show when={last() && calls().length > 1}>
                <details>
                  <summary class="muted" style={{ "font-size": "12px", cursor: "pointer" }}>Script</summary>
                  <Clipped text={code()} />
                </details>
              </Show>
            </Row>
          )
        }}
      </For>
      <For each={unmatched()}>
        {(d) => (
          <Row verb="Edit" target={d.file} status="completed" stat={{ add: d.additions, del: d.deletions }}>
            <Diff diff={d} />
          </Row>
        )}
      </For>
    </Show>
  )
}

function SubagentBlock(props: { part: ToolPart; renderChild?: (sessionID: string) => any }) {
  const [open, setOpen] = createSignal(false)
  const input = () => (props.part.state.status === "streaming" ? {} : (props.part.state as { input: Record<string, any> }).input)
  const childID = () => {
    const meta = "metadata" in props.part.state ? (props.part.state as { metadata?: Record<string, any> }).metadata : undefined
    const fromMeta = meta?.sessionID ?? meta?.childSessionID
    if (typeof fromMeta === "string") return fromMeta
    return /ses_[A-Za-z0-9]+/.exec(outputText(props.part.state))?.[0] ?? (typeof input().sessionID === "string" ? input().sessionID : undefined)
  }
  return (
    <div class="nested">
      <button class="nested-head" onClick={() => setOpen(!open())} aria-expanded={open()}>
        <Icon name="chevron" class="chev" size={13} />
        <b>Subagent</b>
        <span style={{ flex: 1, overflow: "hidden", "text-overflow": "ellipsis", "white-space": "nowrap" }}>
          {input().description ?? input().agent ?? ""}
        </span>
        <StatusIcon status={props.part.state.status} />
      </button>
      <Show when={open()}>
        <div style={{ "margin-top": "6px" }}>
          <Show when={input().prompt}>
            <div class="tool-label">Task</div>
            <Clipped text={String(input().prompt)} limit={8} />
          </Show>
          <Show when={childID() && props.renderChild} fallback={<Show when={outputText(props.part.state)}><Clipped text={outputText(props.part.state)} /></Show>}>
            {props.renderChild!(childID()!)}
          </Show>
        </div>
      </Show>
    </div>
  )
}
