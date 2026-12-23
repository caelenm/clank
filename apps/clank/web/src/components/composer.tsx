import { createEffect, createMemo, createResource, createSignal, For, on, onCleanup, Show } from "solid-js"
import { app, CHATS, errorText, surfaceOf, WORKSPACE } from "../lib/state"
import { gateway, opencode } from "../lib/api"
import { breakdownLine } from "../lib/breakdown"
import { costLine, formatCost, formatTokens, lastResponse, slug, sourceLabel } from "../lib/format"
import { exportMarkdown } from "../lib/export"
import { Icon } from "./icons"
import { currentSources } from "../lib/instructions"
import { redact } from "../lib/redact"
import { confirm, Menu, Modal } from "./ui"
import { openSettings } from "./settings"
import { Chips } from "./chips"
import { micBlocked } from "./voice"
import { draftMessage, latestTodos, setTaskDraft, taskDraft } from "../lib/tasks"
import { composerInsert, installedSkills, refreshSkills, skillPrompt } from "../lib/skills"

type Attachment = { name: string; mime: string; dataUrl?: string; path?: string }
type PaletteItem = { label: string; desc: string; run: () => void | Promise<void> }

const MAX_INLINE = 8 * 1024 * 1024

function readDataUrl(file: File) {
  return new Promise<string>((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result))
    r.onerror = () => reject(r.error)
    r.readAsDataURL(file)
  })
}

export function Composer(props: { sessionID?: string; answering?: boolean }) {
  let textarea!: HTMLTextAreaElement
  let fileInput!: HTMLInputElement
  const [text, setText] = createSignal("")
  const [attachments, setAttachments] = createSignal<Attachment[]>([])
  const [sending, setSending] = createSignal(false)
  const [palette, setPalette] = createSignal<{ kind: "/" | "@"; query: string; start: number }>()
  const [files, setFiles] = createSignal<string[]>([])
  const [sel, setSel] = createSignal(0)
  const [plusAnchor, setPlusAnchor] = createSignal<HTMLElement>()
  const [costOpen, setCostOpen] = createSignal(false)
  createEffect(() => {
    if (props.answering) setCostOpen(false)
  })
  // This week's input on remote endpoints (gateway/usage.mjs), fetched when the popover opens.
  const [week] = createResource(
    () => (costOpen() ? Date.now() : undefined),
    () => gateway.tokens().catch(() => undefined),
  )
  const [recording, setRecording] = createSignal<MediaRecorder>()

  const session = () => (props.sessionID ? app.data.session.get(props.sessionID) : undefined)
  const chat = () => (props.sessionID ? surfaceOf(session() as never) === "chat" : app.prefs.surface === "chat")
  const dir = () => session()?.location.directory ?? (chat() ? CHATS : (app.prefs.dir ?? WORKSPACE))
  const running = () => (props.sessionID ? app.data.session.status(props.sessionID) === "running" : false)

  const [showSources, setShowSources] = createSignal(false)
  const [sources] = createResource(() => showSources() && props.sessionID, gateway.instructions)
  const activeSources = createMemo(() => showSources() && props.sessionID && !sources.error
    ? currentSources(sources()?.paths ?? [], app.data.session.message.list(props.sessionID) ?? [])
    : [])
  const injected = createMemo(() => {
    if (!showSources() || !props.sessionID) return []
    const paths = new Set<string>()
    for (const m of app.data.session.message.list(props.sessionID) ?? []) {
      if (m.type !== "synthetic") continue
      const files = (m.metadata as { instruction?: { paths?: unknown } } | undefined)?.instruction?.paths
      if (Array.isArray(files)) for (const path of files) if (typeof path === "string" && path.startsWith("/")) paths.add(redact(path))
    }
    return [...paths]
  })

  // ---- cost line
  const last = createMemo(() => {
    if (!props.sessionID) return undefined
    const messages = (app.data.session.message.list(props.sessionID) ?? []) as any[]
    const children = app.data.session
      .family(props.sessionID)
      .filter((id) => id !== props.sessionID)
      .map((id) => app.data.session.get(id))
      .filter(Boolean) as any[]
    return lastResponse(messages, children, running())
  })

  // ---- autosize
  const resize = () => {
    textarea.style.height = "auto"
    textarea.style.height = `${Math.min(textarea.scrollHeight, window.innerHeight * 0.4)}px`
  }

  // ---- palettes
  const commands = createMemo<PaletteItem[]>(() => {
    const fromServer = (app.data.location.command.list({ directory: dir() }) ?? []) as { name: string; description?: string }[]
    const builtins: PaletteItem[] = [
      { label: "/cost", desc: "Open usage and savings", run: () => openSettings("usage") },
      { label: "/instructions", desc: "Show instruction sources and precedence", run: () => { setShowSources(true) } },
      { label: "/context", desc: "Inspect context strategy and budgets", run: () => openSettings("endpoint") },
      { label: "/model", desc: "Manage models and endpoints", run: () => openSettings("endpoint") },
      { label: "/doctor", desc: "Check runtime and connections", run: () => openSettings("doctor") },
      { label: "/resume", desc: "Prepare to resume the current task", run: () => {
        setText("Check the current working tree and saved tasks, then resume from the last verified step. Flag unexpected changes before editing.")
        textarea.value = text()
        textarea.focus()
      } },
      { label: "/review", desc: "Review current changes", run: async () => {
        const prompt = "Review the current working tree changes without editing. Check correctness, regressions and missing tests. Cite files and lines for each finding."
        const ref = app.settings()?.subagents?.reviewer
        if (ref && props.sessionID && !chat()) {
          const m = app.endpointModels().find(x => x.ref === ref)
          const info = session() as any
          const allowed = m && app.settings()?.endpoints.find(e => e.providerID === m.providerID)?.models.find(x => x.id === m.id)?.modes
          if (!m || m.blocked || (allowed?.length && !allowed.includes("plan"))) return app.toast("Choose a reviewer that supports Plan in Settings → Agents.", true)
          if (info?.metadata?.clankIncognito) return app.toast("Separate reviews are unavailable in incognito sessions.", true)
          if (!await confirm({ title: "Start independent review?", body: m.endpointName + " · " + m.name + " (" + m.hosting + ") will read files in " + dir() + ". The new session shares this working tree.", ok: "Review" })) return
          try {
            const id = await create({ location: { directory: info.location.directory }, title: "Review · " + (info.title ?? "changes"),
              agent: "plan", model: { id: m.id, providerID: m.providerID }, metadata: { clankMode: "plan", clankSurface: "code", clankReviewOf: props.sessionID } })
            app.navigate("/s/" + encodeURIComponent(id))
            await app.data.session.prompt({ sessionID: id, text: prompt } as never)
          } catch (error) { app.toast(errorText(error), true) }
          return
        }
        setText(prompt)
        textarea.value = text()
        textarea.focus()
      } },
      { label: "/compact", desc: "Summarize the conversation to free up context", run: () => compact() },
      { label: "/undo", desc: "Revert the last message and its file changes", run: () => undo() },
      { label: "/redo", desc: "Restore what /undo reverted", run: () => redo() },
      { label: "/share", desc: "Export this session as Markdown", run: async () => {
        if (props.sessionID) await exportMarkdown(props.sessionID)
      } },
    ]
    const server = fromServer.map((c) => ({
      label: `/${c.name}`,
      desc: c.description ?? "",
      run: () => {
        setText(`/${c.name} `)
        textarea.focus()
      },
    }))
    const skillItems: PaletteItem[] = installedSkills().map((sk) => ({
      label: `/${sk.name}`,
      desc: `Skill · ${sk.description}`,
      run: () => {
        setText(`/${sk.name} `)
        textarea.value = `/${sk.name} `
        textarea.focus()
      },
    }))
    const names = new Set(server.map((s) => s.label))
    const all = [...server, ...builtins.filter((b) => !names.has(b.label))]
    const taken = new Set(all.map((c) => c.label))
    return [...all, ...skillItems.filter((k) => !taken.has(k.label))]
  })
  const items = createMemo<PaletteItem[]>(() => {
    const p = palette()
    if (!p) return []
    if (p.kind === "/") return commands().filter((c) => c.label.slice(1).toLowerCase().startsWith(p.query.toLowerCase())).slice(0, 30)
    return files().map((f) => ({ label: f, desc: "", run: () => insertMention(f) }))
  })

  let findTimer: ReturnType<typeof setTimeout> | undefined
  function updatePalette() {
    const value = textarea.value
    const caret = textarea.selectionStart ?? value.length
    const before = value.slice(0, caret)
    const slashMatch = /^\/(\S*)$/.exec(before)
    const atMatch = /(?:^|\s)@([^\s@]*)$/.exec(before)
    if (slashMatch) {
      setPalette({ kind: "/", query: slashMatch[1], start: 0 })
      setSel(0)
    } else if (atMatch) {
      const start = caret - atMatch[1].length - 1
      setPalette({ kind: "@", query: atMatch[1], start })
      setSel(0)
      clearTimeout(findTimer)
      findTimer = setTimeout(async () => {
        try {
          const res: any = await opencode.file.find({ location: { directory: dir() }, query: atMatch[1] || "", limit: "20" } as never)
          const entries = (Array.isArray(res) ? res : res.data) as { path: string; type: string }[]
          setFiles(entries.map((e) => e.path + (e.type === "directory" ? "/" : "")))
        } catch {
          setFiles([])
        }
      }, 120)
    } else setPalette(undefined)
  }
  function insertMention(path: string) {
    const p = palette()
    if (!p) return
    const value = textarea.value
    const caret = textarea.selectionStart ?? value.length
    const next = value.slice(0, p.start) + "@" + path + " " + value.slice(caret)
    setText(next)
    textarea.value = next
    const pos = p.start + path.length + 2
    textarea.setSelectionRange(pos, pos)
    setPalette(undefined)
    textarea.focus()
  }

  // ---- actions
  async function compact() {
    if (!props.sessionID) return
    await app.data.session.compact({ sessionID: props.sessionID }).catch((e: unknown) => app.toast(errorText(e), true))
  }
  async function undo() {
    if (!props.sessionID) return
    const messages = (app.data.session.message.list(props.sessionID) ?? []) as any[]
    const revert = session()?.revert as { messageID: string } | undefined
    const users = messages.filter((m) => m.type === "user" && (!revert || m.id < revert.messageID))
    const target = users.at(-1)
    if (!target) return app.toast("Nothing to undo")
    try {
      void gateway.cancelCompaction(props.sessionID).catch(() => {})
      await opencode.session.revert.stage({ sessionID: props.sessionID, messageID: target.id, files: true } as never)
      void app.data.session.sync(props.sessionID)
      setText(target.text ?? "")
      app.toast("Reverted the last message. Send to continue from here, or /redo to restore it.")
    } catch (e) {
      app.toast(errorText(e), true)
    }
  }
  async function redo() {
    if (!props.sessionID) return
    try {
      await opencode.session.revert.clear({ sessionID: props.sessionID } as never)
      void app.data.session.sync(props.sessionID)
      app.toast("Restored")
    } catch (e) {
      app.toast(errorText(e), true)
    }
  }
  async function interrupt() {
    if (!props.sessionID) return
    void gateway.cancelCompaction(props.sessionID).catch(() => {})
    await opencode.session.interrupt({ sessionID: props.sessionID } as never).catch((e: unknown) => app.toast(errorText(e), true))
  }

  /** A new incognito session's folder in the server's RAM: made at the first attachment or message. */
  let incognitoFolder: Promise<string> | undefined
  const incognitoDir = () => (incognitoFolder ??= gateway.incognitoStart().then((r) => r.directory).catch((e) => ((incognitoFolder = undefined), Promise.reject(e))))

  async function addFiles(list: FileList | File[]) {
    for (const file of [...list]) {
      try {
        if (file.type.startsWith("image/") && file.size <= MAX_INLINE) {
          setAttachments([...attachments(), { name: file.name, mime: file.type, dataUrl: await readDataUrl(file) }])
          continue
        }
        // Everything else is uploaded into the repo, and the agent is told where.
        const safe = file.name.replace(/[^\w.-]+/g, "_")
        // Chat keeps uploads in its folder's uploads/ (/workspace/.chats), where its agent may read;
        // Code, in the repo. A new incognito session's go to its folder in RAM.
        const target = !props.sessionID && app.incognito() ? await incognitoDir() : dir()
        const rel = `${chat() ? "uploads" : ".clank/uploads"}/${Date.now().toString(36)}-${safe}`
        await opencode.experimental.file.write({ location: { directory: target }, path: rel, payload: file } as never)
        const path = chat() ? `${target}/${rel}` : rel
        setAttachments([...attachments(), { name: file.name, mime: file.type || "application/octet-stream", path }])
      } catch (e) {
        app.toast(`Could not attach ${file.name}: ${errorText(e)}`, true)
      }
    }
  }

  async function toggleMic() {
    const rec = recording()
    if (rec) return rec.stop()
    const blocked = micBlocked()
    if (blocked) return app.toast(blocked, true)
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      const chunks: Blob[] = []
      const r = new MediaRecorder(stream)
      r.ondataavailable = (e) => chunks.push(e.data)
      r.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop())
        setRecording(undefined)
        try {
          const { text: said, model } = await gateway.transcribe(new Blob(chunks, { type: r.mimeType }))
          if (!said) app.toast(`Heard nothing${model ? ` (${model})` : ""}. Check the microphone.`, true)
          const next = (text() ? text() + " " : "") + said
          setText(next)
          textarea.value = next
          resize()
        } catch (e) {
          app.toast(`Speech to text failed: ${errorText(e)}`, true)
        }
      }
      r.start()
      setRecording(r)
    } catch (e) {
      app.toast(`Microphone unavailable: ${errorText(e)}`, true)
    }
  }
  onCleanup(() => recording()?.stop())

  // Plugins → a skill in the sidebar puts /name into the box; the Preview tab adds output and screenshots.
  void refreshSkills()
  createEffect(
    on(
      composerInsert,
      (v) => {
        if (!v || !textarea) return
        const next = v.append ? [text().trimEnd(), v.text].filter(Boolean).join("\n\n") : v.text
        setText(next)
        textarea.value = next
        textarea.focus()
        textarea.setSelectionRange(next.length, next.length)
        if (v.files) void addFiles(v.files)
        resize()
      },
      { defer: true },
    ),
  )

  async function send() {
    const body = text().trim()
    if ((!body && !attachments().length) || sending()) return
    const p = palette()
    if (p?.kind === "/" ) {
      const exact = commands().find((c) => c.label === body)
      if (exact && ["/compact", "/undo", "/redo", "/share", "/review", "/resume", "/instructions", "/context", "/doctor", "/cost", "/model"].includes(exact.label)) {
        setText("")
        textarea.value = ""
        setPalette(undefined)
        return exact.run()
      }
    }
    setSending(true)
    const atts = attachments()
    const uploaded = atts.filter((a) => a.path)
    const fullText = uploaded.length
      ? `${body}\n\n${uploaded.map((a) => `Attached file: ${a.path} (${a.name})`).join("\n")}`
      : body
    const files = atts.filter((a) => a.dataUrl).map((a) => ({ uri: a.dataUrl!, name: a.name }))
    // The user's edits to the task list ride along with this message.
    const tasks = taskDraft(props.sessionID)
    const asSkill = skillPrompt(fullText, installedSkills().map((sk) => sk.name))
    const withTasks = tasks ? `${asSkill}\n\n${draftMessage(tasks)}` : asSkill
    try {
      let sessionID = props.sessionID
      if (!sessionID) sessionID = await createSession(body)
      const command = /^\/(\S+)\s*([\s\S]*)$/.exec(fullText)
      const known = command && asSkill === fullText && (app.data.location.command.list({ directory: dir() }) ?? []).some((c: { name: string }) => c.name === command[1])
      if (command && known) await opencode.session.command({ sessionID, name: command[1], text: command[2], files } as never)
      else await app.data.session.prompt({ sessionID, text: withTasks, ...(files.length ? { files } : {}) } as never)
      if (tasks && props.sessionID) setTaskDraft(props.sessionID, undefined)
      setText("")
      textarea.value = ""
      setAttachments([])
      resize()
      if (!props.sessionID) app.navigate(`/s/${encodeURIComponent(sessionID)}`)
    } catch (e) {
      app.toast(errorText(e), true)
    } finally {
      setSending(false)
    }
  }

  /**
   * A repo's own opencode config (MCP servers, plugins, rules) only applies once trusted. If this
   * repo has some that isn't, say exactly what it would run and let the user decide.
   */
  async function askTrust(directory: string) {
    const check = await gateway.trustCheck(directory).catch(() => undefined)
    if (!check?.needed || !check.hash) return
    const lines = check.findings.map((f) => `• ${f.name ? `${f.name}: ` : ""}${f.detail}  (${f.file})`)
    const ok = await confirm({
      title: check.changed ? "This repo's config changed" : "Trust this repo's config?",
      body:
        `${directory.split("/").slice(-2).join("/")} has its own opencode config. If you trust it, it applies to sessions here:\n\n` +
        lines.slice(0, 20).join("\n") +
        (lines.length > 20 ? `\n… and ${lines.length - 20} more` : "") +
        "\n\nMCP servers and plugins run as soon as a session opens, with the agent's access. Without trust the session starts with clank's own config only.",
      ok: "Trust and start",
      cancel: "Start without it",
    })
    if (ok) await gateway.trust(directory, check.hash).catch((e) => app.toast(errorText(e), true))
  }

  /**
   * Creates the session, then waits until its session.created event has gone through the data
   * layer. That event marks the new session's transcript as built from live events; if the session
   * view loaded the transcript before it, the stream would be applied on top and show every part twice.
   */
  async function create(body: Record<string, unknown>) {
    const seen = new Set<string>()
    let wake = () => {}
    const off = app.events.on("session.created", (e: any) => {
      seen.add(e.data?.sessionID)
      wake()
    })
    try {
      const info: any = await opencode.session.create(body as never)
      // Auto mode counts only once the gateway has it (before the first prompt is sent).
      const mode = (body.metadata as { clankMode?: string } | undefined)?.clankMode
      if (mode === "auto") await gateway.setSessionMode(info.id, mode).catch((e: unknown) => app.toast(`Auto mode is off for this session: ${errorText(e)}`, true))
      app.data.session.remember(info)
      const deadline = Date.now() + 3000
      while (!seen.has(info.id) && Date.now() < deadline) await new Promise<void>((r) => ((wake = r), setTimeout(r, 100)))
      return info.id as string
    } finally {
      off()
    }
  }

  /**
   * An incognito session: works in a folder in the server's RAM, has a fixed title (no title is
   * generated from what you write), may not save memories, and is deleted when you leave it.
   */
  async function createIncognito(surface: "chat" | "code", model: ReturnType<typeof app.newSessionModel>) {
    const directory = await incognitoDir()
    incognitoFolder = undefined
    const mode = app.prefs.mode
    const id = await create({
      location: { directory },
      title: "Incognito",
      agent: surface === "chat" ? (app.prefs.chatSearch ? "chat" : "chat_offline") : mode === "plan" ? "plan" : "build",
      ...(model ? { model: { id: model.id, providerID: model.providerID, ...(app.prefs.variant ? { variant: app.prefs.variant } : {}) } } : {}),
      metadata: { clankSurface: surface, clankIncognito: true, ...(surface === "code" ? { clankMode: mode } : {}) },
      permissions: [{ action: "clank_remember", resource: "*", effect: "deny" }],
    })
    await gateway.incognitoRegister(id).catch(() => {})
    return id
  }

  async function createSession(firstText: string) {
    const model = app.newSessionModel()
    if (app.incognito()) return createIncognito(chat() ? "chat" : "code", model)
    if (chat()) {
      return create({
        location: { directory: CHATS },
        agent: app.prefs.chatSearch ? "chat" : "chat_offline",
        ...(model ? { model: { id: model.id, providerID: model.providerID, ...(app.prefs.variant ? { variant: app.prefs.variant } : {}) } } : {}),
        metadata: { clankSurface: "chat" },
      })
    }
    const directory = app.prefs.dir ?? WORKSPACE
    const settings = app.settings()
    const endpoint = settings?.endpoints?.find((e) => e.providerID === model?.providerID)
    const facts = endpoint?.models.find((m) => m.id === model?.id)
    if (facts?.tools === false || (facts?.context && facts.context < 8192)) {
      const reason = facts.tools === false ? "Tool calling was unavailable for this model." : "This model has a small context window."
      if (!await confirm({ title: "Limited coding support", body: reason + " You can still use this model for chat or summaries.", ok: "Try anyway" }))
        throw new Error("Choose another model for coding.")
    }
    const allowed = facts?.modes
    const mode = allowed?.length && !allowed.includes(app.prefs.mode) ? allowed[0] : app.prefs.mode
    if (directory !== WORKSPACE) await askTrust(directory)
    // Its own worktree: sessions running at once in one repo never edit the same files. Trust
    // carries over from the repo (gateway/trust.mjs).
    let location = directory
    if (settings?.worktreePerSession !== false && directory !== WORKSPACE) {
      const wt = await gateway.worktree(directory, slug(firstText, 32)).catch((e) => {
        app.toast(`Working in the repo itself: no worktree (${errorText(e)})`, true)
        return undefined
      })
      if (wt) location = wt.dir
    } else if (settings?.newBranchPerSession && directory !== WORKSPACE) {
      const base = `oc/${slug(firstText, 32)}`
      const existing = await gateway.branches(directory).catch(() => undefined)
      let name = base
      for (let i = 2; existing?.local.some((b) => b.name === name); i++) name = `${base}-${i}`
      await gateway.checkout({ dir: directory, branch: name, create: true }).catch((e) => app.toast(`Could not create ${name}: ${errorText(e)}`, true))
    }
    return create({
      location: { directory: location },
      agent: mode === "plan" ? "plan" : "build",
      ...(model ? { model: { id: model.id, providerID: model.providerID, ...(app.prefs.variant ? { variant: app.prefs.variant } : {}) } } : {}),
      metadata: { clankMode: mode, clankSurface: "code", ...(location !== directory ? { clankRepo: directory } : {}) },
    })
  }

  function onKeyDown(e: KeyboardEvent) {
    const p = palette()
    if (p && items().length) {
      if (e.key === "ArrowDown") return e.preventDefault(), setSel((sel() + 1) % items().length)
      if (e.key === "ArrowUp") return e.preventDefault(), setSel((sel() - 1 + items().length) % items().length)
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && (p.kind === "@" || text().trim() !== items()[sel()]?.label))) {
        e.preventDefault()
        const item = items()[sel()]
        if (p.kind === "/") {
          const builtin = ["/compact", "/undo", "/redo", "/share"].includes(item.label)
          setPalette(undefined)
          if (builtin) {
            setText("")
            textarea.value = ""
            return void item.run()
          }
          setText(item.label + " ")
          textarea.value = item.label + " "
          return
        }
        return void item.run()
      }
      if (e.key === "Escape") return e.preventDefault(), setPalette(undefined)
    }
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault()
      void send()
    } else if (e.key === "Escape" && running()) {
      e.preventDefault()
      void interrupt()
    }
  }

  return (
    <>
      <Show when={showSources()}>
        <Modal small label="Instruction sources" onClose={() => setShowSources(false)}>
          <div class="modal-body" style={{ "overflow-wrap": "anywhere" }}>
            <h3>Instruction sources</h3>
            <p>OpenCode loads global guidance first, then project files from the current directory up to the project root, then configured instructions. Each directory gives one file: the first it has of AGENTS.md, CLAUDE.md, GEMINI.md and .github/copilot-instructions.md.</p>
            <h4>Observed prompt and instruction updates</h4>
            <Show when={!sources.error} fallback={<p>Unable to check the gateway.</p>}>
              <For each={activeSources()} fallback={<p>{sources.loading ? "Checking…" : "No local file markers recorded."}</p>}>
                {path => <div><code>{path}</code></div>}
              </For>
            </Show>
            <Show when={injected().length}>
              <h4>Additional files loaded in session history</h4>
              <For each={injected()}>{path => <div><code>{path}</code></div>}</For>
            </Show>
            <p class="muted">These are hints from metered prompts and loaded history. They can be incomplete or outdated. They do not grant trust to repository integrations.</p>
            <button class="btn" onClick={() => setShowSources(false)}>Close</button>
          </div>
        </Modal>
      </Show>
      <div class="composer" onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); if (e.dataTransfer?.files) void addFiles(e.dataTransfer.files) }}>
        <Show when={last()}>
          {(l) => (
            <button
              class={`cost-line ${l().stale ? "stale" : ""}`}
              disabled={props.answering}
              onClick={() => setCostOpen(!costOpen())}
              onMouseEnter={() => !props.answering && setCostOpen(true)}
              onMouseLeave={() => setCostOpen(false)}
              aria-label="Last response cost details"
            >
              {costLine(l().turn)}
            </button>
          )}
        </Show>
        <Show when={!props.answering && costOpen() && last()}>
          {(l) => (
            <div class="cost-pop" role="tooltip">
              <dl>
                <dt>Input tokens</dt>
                <dd>{formatTokens(l().turn.input)}</dd>
                <dt>Output tokens</dt>
                <dd>{formatTokens(l().turn.output)}</dd>
                <dt>Cache read / write</dt>
                <dd>{formatTokens(l().turn.cacheRead)} / {formatTokens(l().turn.cacheWrite)}</dd>
                <dt>Model calls</dt>
                <dd>{l().turn.calls}</dd>
                <dt>Source</dt>
                <dd>{sourceLabel(l().turn.source)}</dd>
                <dt>Session total</dt>
                <dd>{formatCost(app.data.session.cost(props.sessionID!))}</dd>
                <Show when={week()}>
                  {(w) => (
                    <>
                      <dt>Input this week (remote)</dt>
                      <dd>
                        {formatTokens(w().week.input)}
                        {w().weeklyCap > 0 ? ` of ${formatTokens(w().weeklyCap)} (${Math.round((w().share ?? 0) * 100)}%)` : ""}
                      </dd>
                      <Show when={w().lastRemote?.savings}>{(s) => <>
                        <dt>Last remote call · estimated savings</dt>
                        <dd>{formatTokens(s().avoided)} total input avoided · {s().wait} ms waiting {s().reason}</dd>
                      </>}</Show>
                      <Show when={w().lastAgent?.breakdown}>
                        {(b) => (
                          <>
                            <dt>Last step's input</dt>
                            <dd title="Tools, skills and MCP are what describes them to the model. Messages are the conversation, earlier reasoning and tool results.">
                              {breakdownLine(b())}
                            </dd>
                          </>
                        )}
                      </Show>
                    </>
                  )}
                </Show>
              </dl>
              <Show when={(week()?.share ?? 0) >= 0.8}>
                <div class="notice err" style={{ "margin-top": "8px", "font-size": "12.5px" }}>
                  Most of this week's input allowance is used. Lower the retained context for your remote model in Settings → Model endpoints.
                </div>
              </Show>
            </div>
          )}
        </Show>
        <Show when={attachments().length}>
          <div class="composer-attach">
            <For each={attachments()}>
              {(a, i) => (
                <span class="att">
                  <Show when={a.dataUrl} fallback={<Icon name="paperclip" size={14} />}>
                    <img src={a.dataUrl} alt="" />
                  </Show>
                  {a.name}
                  <button title="Remove" onClick={() => setAttachments(attachments().filter((_, j) => j !== i()))}>
                    <Icon name="x" size={13} />
                  </button>
                </span>
              )}
            </For>
          </div>
        </Show>
        <Show when={palette() && items().length}>
          <div class="palette" role="listbox">
            <For each={items()}>
              {(item, i) => (
                <button class={`pal-item ${i() === sel() ? "sel" : ""}`} onMouseDown={(e) => { e.preventDefault(); setSel(i()); onKeyDown(new KeyboardEvent("keydown", { key: "Tab" })) }}>
                  <span class="mono" style={{ "font-size": "13px" }}>{item.label}</span>
                  <span class="desc">{item.desc}</span>
                </button>
              )}
            </For>
          </div>
        </Show>
        <div class="composer-row">
          <button class="icon-btn" title="Attach files, commands" onClick={(e) => setPlusAnchor(e.currentTarget)}>
            <Icon name="plus" />
          </button>
          <textarea
            ref={textarea}
            rows={1}
            placeholder={chat() ? "How can I help?" : "Describe a task or ask a question"}
            value={text()}
            onInput={(e) => {
              setText(e.currentTarget.value)
              resize()
              updatePalette()
            }}
            onKeyDown={onKeyDown}
            onClick={updatePalette}
            onPaste={(e) => {
              const fs = [...(e.clipboardData?.files ?? [])]
              if (fs.length) {
                e.preventDefault()
                void addFiles(fs)
              }
            }}
            aria-label="Message"
          />
          <Show when={app.settings() && app.settings()!.stt.provider !== "off"}>
            <button class={`icon-btn ${recording() ? "globe on" : ""} ${micBlocked() ? "blocked" : ""}`} title={micBlocked() ? "The microphone needs HTTPS" : recording() ? "Stop and transcribe" : "Dictate"} onClick={toggleMic}>
              <Icon name="mic" />
            </button>
          </Show>
          <Show
            when={running() && !text().trim()}
            fallback={
              <button class="send" title="Send (Enter)" disabled={sending() || (!text().trim() && !attachments().length)} onClick={() => void send()}>
                <Show when={sending()} fallback={<Icon name="arrowUp" size={17} />}>
                  <span class="spinner" style={{ "border-top-color": "#fff" }} />
                </Show>
              </button>
            }
          >
            <button class="send stop" title="Stop (Esc)" onClick={() => void interrupt()}>
              <Icon name="stop" size={15} />
            </button>
          </Show>
        </div>
        <input ref={fileInput} type="file" multiple hidden onChange={(e) => { if (e.currentTarget.files) void addFiles(e.currentTarget.files); e.currentTarget.value = "" }} />
      </div>
      <Show when={plusAnchor()}>
        {(a) => (
          <Menu anchor={a()} onClose={() => setPlusAnchor(undefined)}>
            <button class="menu-item" onClick={() => { setPlusAnchor(undefined); fileInput.click() }}>
              <Icon name="paperclip" /> Attach files or images
            </button>
            <Show when={props.sessionID && !chat()}>
              <button class="menu-item" onClick={() => { setPlusAnchor(undefined); if (!taskDraft(props.sessionID)) setTaskDraft(props.sessionID!, [...(latestTodos((app.data.session.message.list(props.sessionID!) ?? []) as any[]) ?? [])]) }}>
                <Icon name="list" /> Edit the task list
              </button>
            </Show>
            <div class="menu-sep" />
            <div class="menu-label">Commands</div>
            <For each={commands()}>
              {(c) => (
                <button class="menu-item" onClick={() => { setPlusAnchor(undefined); void c.run() }}>
                  <span class="mono" style={{ "font-size": "13px" }}>{c.label}</span>
                  <span class="r" style={{ "max-width": "200px", overflow: "hidden", "text-overflow": "ellipsis", "white-space": "nowrap" }}>{c.desc}</span>
                </button>
              )}
            </For>
          </Menu>
        )}
      </Show>
      <Chips sessionID={props.sessionID} chat={chat()} />
    </>
  )
}
