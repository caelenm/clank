// Images: pictures from an endpoint of their own (Settings → Images). You ask, it is made in the
// background (gateway/images.mjs), and it lands below and in the workspace's images folder.
import { createResource, createSignal, For, onCleanup, Show } from "solid-js"
import { app, errorText } from "../lib/state"
import { fileUrl, gateway, type ImageShape, type Picture } from "../lib/api"
import { formatCost, relativeTime } from "../lib/format"
import { MAX_REFERENCES, pictureLabel, scaledSize, SHAPES } from "../lib/images"
import { pollVisible } from "../lib/poll"
import { insertIntoComposer } from "../lib/skills"
import { Icon } from "./icons"
import { openSettings } from "./settings"
import { confirm, Modal } from "./ui"

/** A picture to start from: one made here, or one of yours. */
type Reference = { name?: string; data?: string; src: string; label: string }

/** Yours, no bigger than an endpoint can use: a phone's photo is many times that. */
async function readPicture(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file).catch(() => undefined)
  if (!bitmap) throw new Error(`${file.name} isn't a picture this browser can read`)
  const { width, height, same } = scaledSize(bitmap.width, bitmap.height)
  let blob: Blob = file
  if (!same || file.size > 4 * 1024 * 1024 || !/^image\/(png|jpeg|webp)$/.test(file.type)) {
    const canvas = Object.assign(document.createElement("canvas"), { width, height })
    canvas.getContext("2d")!.drawImage(bitmap, 0, 0, width, height)
    blob = (await new Promise<Blob | null>((r) => canvas.toBlob(r, file.type === "image/png" ? "image/png" : "image/jpeg", 0.92))) ?? file
  }
  bitmap.close()
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result))
    r.onerror = () => reject(r.error)
    r.readAsDataURL(blob)
  })
}

function Viewer(props: { picture: Picture; onClose: () => void; onStartFrom: () => void; onAgain: () => void; onRemove: () => void }) {
  const p = () => props.picture
  async function toChat() {
    try {
      const res = await fetch(fileUrl(p().path))
      if (!res.ok) throw new Error(`${res.status}`)
      const blob = await res.blob()
      props.onClose()
      app.navigate("/")
      // Once the new chat's message box is there.
      setTimeout(() => insertIntoComposer("", { append: true, files: [new File([blob], p().name, { type: blob.type })] }), 0)
    } catch (e) {
      app.toast(errorText(e), true)
    }
  }
  return (
    <Modal label="Picture" onClose={props.onClose}>
      <div class="modal-body im-viewer">
        <div class="im-large"><img src={fileUrl(p().path)} alt={pictureLabel(p())} /></div>
        <Show when={p().prompt} fallback={<p class="muted">{p().name}</p>}><p class="im-prompt">{p().prompt}</p></Show>
        <p class="muted im-facts">{[p().model, relativeTime(p().at), p().cost !== undefined ? formatCost(p().cost!) : "", p().from?.length ? "made from another picture" : ""].filter(Boolean).join(" · ")}</p>
        <div class="row im-actions">
          <a class="btn small" href={fileUrl(p().path, true)} download=""><Icon name="download" size={14} /> Download</a>
          <button class="btn small" onClick={props.onStartFrom}><Icon name="image" size={14} /> Start from this</button>
          <Show when={p().prompt}><button class="btn small" onClick={props.onAgain}><Icon name="pencil" size={14} /> Use this prompt</button></Show>
          <button class="btn small" onClick={() => void toChat()}><Icon name="chat" size={14} /> Use in a chat</button>
          <span class="spacer" />
          <button class="btn small" onClick={props.onRemove}><Icon name="trash" size={14} /> Delete</button>
          <button class="btn small primary" onClick={props.onClose}>Close</button>
        </div>
      </div>
    </Modal>
  )
}

export function ImagesView() {
  let file!: HTMLInputElement
  let box!: HTMLTextAreaElement
  const [data, { refetch }] = createResource(() => gateway.images.list())
  const [prompt, setPrompt] = createSignal("")
  const [shape, setShape] = createSignal<ImageShape>("auto")
  const [n, setN] = createSignal(1)
  const [references, setReferences] = createSignal<Reference[]>([])
  const [sending, setSending] = createSignal(false)
  const [open, setOpen] = createSignal<Picture>()
  const running = () => data.latest?.jobs.some((j) => j.status === "running")
  // Often while one is being made, else now and then: the agent may add pictures too.
  let ticks = 0
  const stop = pollVisible(() => (running() || ++ticks % 10 === 0) && void refetch(), 1500)
  onCleanup(() => stop())

  async function add(files: Iterable<File>) {
    for (const f of files) {
      if (references().length >= MAX_REFERENCES) return app.toast(`${MAX_REFERENCES} pictures at most`, true)
      try {
        const data = await readPicture(f)
        setReferences([...references(), { data, src: data, label: f.name }])
      } catch (e) {
        app.toast(errorText(e), true)
      }
    }
  }
  function startFrom(p: Picture) {
    setOpen(undefined)
    if (!references().some((r) => r.name === p.name)) {
      if (references().length >= MAX_REFERENCES) return app.toast(`${MAX_REFERENCES} pictures at most`, true)
      setReferences([...references(), { name: p.name, src: fileUrl(p.path), label: pictureLabel(p) }])
    }
    box.focus()
  }
  function again(p: Picture) {
    setOpen(undefined)
    setPrompt(p.prompt ?? "")
    if (p.shape) setShape(p.shape)
    box.focus()
  }
  async function make() {
    if (!prompt().trim() || sending()) return
    setSending(true)
    try {
      await gateway.images.make({ prompt: prompt(), shape: shape(), n: n(), references: references().map((r) => (r.name ? { name: r.name } : { data: r.data })) })
      await refetch()
    } catch (e) {
      app.toast(errorText(e), true)
    } finally {
      setSending(false)
    }
  }
  async function remove(p: Picture) {
    const ok = await confirm({ title: "Delete this picture?", body: "It is deleted from the workspace for good.", ok: "Delete", danger: true })
    if (!ok) return
    try {
      await gateway.images.remove(p.name)
      setOpen(undefined)
      setReferences(references().filter((r) => r.name !== p.name))
      await refetch()
    } catch (e) {
      app.toast(errorText(e), true)
    }
  }
  const cancel = (id: string) => void gateway.images.cancel(id).then(() => refetch(), (e) => app.toast(errorText(e), true))
  return (
    <>
      <div class="topbar">
        <Show when={app.prefs.collapsed}>
          <button class="icon-btn" title="Open sidebar" onClick={() => app.setPrefs({ collapsed: false })}><Icon name="sidebar" /></button>
        </Show>
        <span class="title">Images</span>
        <span class="spacer" />
        <Show when={data.latest?.ready}>
          <button class="btn small" onClick={() => openSettings("images")} title={`${data.latest!.model} at ${data.latest!.host}`}><Icon name="settings" size={14} /> <span class="im-model">{data.latest!.model}</span></button>
        </Show>
      </div>
      <div class="im-page">
        <Show when={data.error}><div class="notice err">{errorText(data.error)}</div></Show>
        <Show when={data.latest} keyed={false}>
          <Show
            when={data.latest!.ready}
            fallback={
              <div class="ap-empty">
                <b>No image endpoint yet</b>
                <span>Images come from an endpoint of their own, apart from your chat models: OpenAI, OpenRouter, xAI, or your own server.</span>
                <button class="btn" style={{ "margin-top": "8px" }} onClick={() => openSettings("images")}>Set one up</button>
              </div>
            }
          >
            <form
              class="im-form"
              onSubmit={(e) => (e.preventDefault(), void make())}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => (e.preventDefault(), void add([...(e.dataTransfer?.files ?? [])].filter((f) => f.type.startsWith("image/"))))}
            >
              <textarea
                ref={box}
                rows={3}
                value={prompt()}
                maxLength={32000}
                aria-label="What the picture should show"
                placeholder={references().length ? "What should change?" : "Describe a picture"}
                onInput={(e) => setPrompt(e.currentTarget.value)}
                onKeyDown={(e) => e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.isComposing && (e.preventDefault(), void make())}
                onPaste={(e) => {
                  const files = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith("image/"))
                  if (files.length) (e.preventDefault(), void add(files))
                }}
              />
              <Show when={references().length}>
                <div class="im-refs">
                  <For each={references()}>
                    {(r) => (
                      <span class="im-ref"><img src={r.src} alt={r.label} /><button type="button" title={`Remove ${r.label}`} onClick={() => setReferences(references().filter((x) => x !== r))}><Icon name="x" size={11} /></button></span>
                    )}
                  </For>
                </div>
              </Show>
              <div class="row im-controls">
                <button type="button" class="btn small" onClick={() => file.click()} title="Change or combine pictures of your own"><Icon name="plus" size={14} /> Start from a picture</button>
                <input ref={file} type="file" accept="image/*" multiple hidden onChange={(e) => (void add([...(e.currentTarget.files ?? [])]), (e.currentTarget.value = ""))} />
                <select aria-label="Shape" value={shape()} onChange={(e) => setShape(e.currentTarget.value as ImageShape)}>
                  <For each={SHAPES}>{(s) => <option value={s.id}>{s.label}</option>}</For>
                </select>
                <select aria-label="How many" value={String(n())} onChange={(e) => setN(Number(e.currentTarget.value))}>
                  <For each={[1, 2, 3, 4]}>{(x) => <option value={String(x)}>{x === 1 ? "1 picture" : `${x} pictures`}</option>}</For>
                </select>
                <span class="spacer" />
                <button class="btn primary" disabled={sending() || !prompt().trim()} title="Ctrl+Enter">{sending() ? "Sending…" : "Make"}</button>
              </div>
            </form>
            <Show when={data.latest!.hosting === "remote"}>
              <p class="muted im-paid">
                Each picture is paid for at {data.latest!.host}.
                {data.latest!.month.pictures ? ` This month: ${data.latest!.month.pictures} picture${data.latest!.month.pictures === 1 ? "" : "s"}${data.latest!.month.cost ? `, ${formatCost(data.latest!.month.cost)}` : ". The endpoint doesn't say what they cost"}.` : ""}
              </p>
            </Show>
          </Show>
          <div class="im-grid">
            <For each={data.latest!.jobs}>
              {(j) => (
                <div class={`im-card im-job ${j.status}`} role="status">
                  <Show when={j.status === "running"} fallback={<b>It didn't work</b>}><span class="spinner" /></Show>
                  <span class="im-why">{j.status === "running" ? j.prompt : j.error}</span>
                  <div class="row" style={{ "justify-content": "center" }}>
                    <Show when={j.status === "failed"}><button class="btn small" onClick={() => (setPrompt(j.prompt), setShape(j.shape), cancel(j.id), box?.focus())}>Edit the prompt</button></Show>
                    <button class="btn small" onClick={() => cancel(j.id)} title={j.status === "running" ? "The endpoint may charge for it all the same" : undefined}>{j.status === "running" ? "Cancel" : "Dismiss"}</button>
                  </div>
                </div>
              )}
            </For>
            <For each={data.latest!.pictures}>
              {(p) => <button class="im-card" onClick={() => setOpen(p)} title={p.prompt ?? p.name}><img src={fileUrl(p.path)} alt={pictureLabel(p)} loading="lazy" decoding="async" /></button>}
            </For>
          </div>
          <Show when={data.latest!.more}><p class="muted">{data.latest!.more} older ones are in the workspace's images folder.</p></Show>
        </Show>
      </div>
      <Show when={open()} keyed>
        {(p) => <Viewer picture={p} onClose={() => setOpen(undefined)} onStartFrom={() => startFrom(p)} onAgain={() => again(p)} onRemove={() => void remove(p)} />}
      </Show>
    </>
  )
}

/** Settings → Images. */
export function ImagesPage() {
  const saved = () => app.settings()?.images
  const [baseURL, setBaseURL] = createSignal(saved()?.baseURL ?? "")
  const [model, setModel] = createSignal(saved()?.model ?? "")
  const [key, setKey] = createSignal("")
  const [hosting, setHosting] = createSignal<string>(saved()?.hosting ?? "")
  const [models, setModels] = createSignal<string[]>([])
  const [busy, setBusy] = createSignal("")
  const [msg, setMsg] = createSignal<{ ok: boolean; text: string }>()
  const edit = (set: () => unknown) => (set(), setMsg(undefined))
  async function run(what: string, work: () => Promise<string>) {
    setBusy(what)
    setMsg(undefined)
    await work().then((text) => setMsg({ ok: true, text }), (e) => setMsg({ ok: false, text: errorText(e) }))
    setBusy("")
  }
  const find = () =>
    run("models", async () => {
      const r = await gateway.images.models({ baseURL: baseURL(), ...(key() ? { apiKey: key() } : {}) })
      setModels(r.models)
      if (!model() && r.models.length === 1) setModel(r.models[0])
      return r.models.length ? `It answered, with ${r.models.length} model${r.models.length === 1 ? "" : "s"}. Pick the one that makes pictures.` : "It answered, but lists no models. Type the model's name."
    })
  const save = () =>
    run("save", async () => {
      app.setSettings(await gateway.images.setEndpoint({ baseURL: baseURL(), model: model(), hosting: hosting(), ...(key() ? { apiKey: key() } : {}) }))
      setKey("")
      setBaseURL(saved()?.baseURL ?? "")
      return "Saved"
    })
  async function off() {
    if (!await confirm({ title: "Remove the image endpoint?", body: "Its key is deleted. Pictures you made stay.", ok: "Remove", danger: true })) return
    await run("save", async () => {
      app.setSettings(await gateway.images.setEndpoint({ baseURL: "", model: "" }))
      setBaseURL("")
      setModel("")
      setModels([])
      setHosting("")
      return "Removed"
    })
  }
  return (
    <>
      <h3>Images</h3>
      <p class="lede">The endpoint the Images page makes pictures with, apart from your chat models. It takes any server with OpenAI's image API: OpenAI, OpenRouter, xAI, LiteLLM, LocalAI. Only you use it: the agent doesn't get its key.</p>
      <form onSubmit={(e) => (e.preventDefault(), void save())}>
        <div class="field">
          <label for="im-url">Base URL</label>
          <input id="im-url" type="url" required placeholder="https://api.openai.com/v1" value={baseURL()} onInput={(e) => edit(() => setBaseURL(e.currentTarget.value))} />
        </div>
        <div class="field">
          <label for="im-key">API key</label>
          <input id="im-key" type="password" autocomplete="off" placeholder={saved()?.hasKey ? "Saved. Type a new one to replace it" : "None needed for most servers of your own"} value={key()} onInput={(e) => edit(() => setKey(e.currentTarget.value))} />
          <span class="hint">Kept in the gateway, away from the agent, and sent only to this address. At another address it is forgotten.</span>
        </div>
        <div class="field">
          <label for="im-model">Model</label>
          <div class="row" style={{ "flex-wrap": "nowrap" }}>
            <input id="im-model" required list="im-models" placeholder="gpt-image-1" value={model()} onInput={(e) => edit(() => setModel(e.currentTarget.value))} />
            <datalist id="im-models"><For each={models()}>{(m) => <option value={m} />}</For></datalist>
            <button type="button" class="btn" disabled={Boolean(busy()) || !baseURL()} onClick={() => void find()}>{busy() === "models" ? "Asking…" : "List models"}</button>
          </div>
          <span class="hint">Listing models costs nothing. Making a picture may, so clank doesn't make one to test.</span>
        </div>
        <div class="field">
          <label for="im-hosting">Whose is it?</label>
          <select id="im-hosting" value={hosting()} onChange={(e) => edit(() => setHosting(e.currentTarget.value))}>
            <option value="">Tell by the address</option>
            <option value="self">My own server</option>
            <option value="remote">A paid service</option>
          </select>
          <span class="hint">With the network kill switch on, only your own server is reached.</span>
        </div>
        <Show when={msg()}>{(m) => <div class={`notice ${m().ok ? "ok" : "err"}`} role="status">{m().text}</div>}</Show>
        <div class="row" style={{ "justify-content": "flex-end" }}>
          <Show when={saved()?.baseURL}><button type="button" class="btn" disabled={Boolean(busy())} onClick={() => void off()}>Remove</button></Show>
          <button class="btn primary" disabled={Boolean(busy())}>{busy() === "save" ? "Saving…" : "Save"}</button>
        </div>
      </form>
    </>
  )
}
