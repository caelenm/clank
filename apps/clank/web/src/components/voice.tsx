// Settings → Voice: speech-to-text and text-to-speech. Each can be off, built in
// (models that run in clank's own speech container, downloaded on request), or an external
// OpenAI-compatible endpoint.
import { createResource, createSignal, For, onCleanup, Show } from "solid-js"
import { app, errorText } from "../lib/state"
import { gateway, type SpeechModel, type SpeechModels } from "../lib/api"
import { formatSize } from "./files"
import { confirm } from "./ui"
import { onDockerHost } from "../lib/voice"

type Provider = "off" | "builtin" | "external"

/** Why the browser won't give us the microphone here, or undefined when it will. */
export function micBlocked(): string | undefined {
  if (!window.isSecureContext)
    return "Browsers allow the microphone only over HTTPS or on localhost, and this page is plain http. Open clank over HTTPS, for example with Tailscale Serve (https://<your-server>.<tailnet>.ts.net), and the mic works."
  if (!navigator.mediaDevices?.getUserMedia) return "This browser can't record audio."
  return undefined
}

/** Records `ms` of audio from the microphone. */
export async function recordFor(ms: number): Promise<Blob> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
  const chunks: Blob[] = []
  const r = new MediaRecorder(stream)
  r.ondataavailable = (e) => chunks.push(e.data)
  const done = new Promise<Blob>((resolve) => (r.onstop = () => resolve(new Blob(chunks, { type: r.mimeType }))))
  r.start()
  setTimeout(() => r.stop(), ms)
  const blob = await done
  stream.getTracks().forEach((t) => t.stop())
  return blob
}

// ---------------------------------------------------------------------------------------------
// The built-in models: shared state, polled while a download runs.

const [speech, setSpeech] = createSignal<SpeechModels>()
let polling: ReturnType<typeof setInterval> | undefined
export async function refreshSpeech() {
  try {
    const next = await gateway.speechModels()
    setSpeech(next)
    const busy = next.models.some((m) => m.state === "downloading")
    if (busy && !polling) polling = setInterval(() => void refreshSpeech(), 1000)
    if (!busy && polling) {
      clearInterval(polling)
      polling = undefined
    }
  } catch (e) {
    app.toast(errorText(e), true)
  }
}

/** The container is missing until clank is started again in a way that adds it. */
const missing = () => app.settings()?.speechInstalled === false

/** The step only the owner can take: nothing in clank may start containers on the host. */
function FinishInstall() {
  return (
    <div class="notice" style={{ margin: "8px 0" }}>
      <Show when={onDockerHost(app.settings())} fallback={<>Local speech isn't installed yet. Close clank and open it again: it downloads speech as it starts, which can take a while.</>}>
        <b>One step left, on the server that runs clank</b>
        <ul style={{ margin: "6px 0", "padding-left": "18px" }}>
          <li>If you start clank with <span class="mono">clank.sh</span>: run <span class="mono">./clank.sh</span> again.</li>
          <li>
            If you start it with Docker Compose or another tool: set <span class="mono">COMPOSE_PROFILES=voice</span> in clank's <span class="mono">.env</span>, then bring it up
            again (<span class="mono">docker compose up -d</span>).
          </li>
        </ul>
        Restarting the containers, or updating without that setting, doesn't add speech. Then download a voice model here.
      </Show>
    </div>
  )
}

/** Every built-in model of a kind. With an NVIDIA GPU the larger ones are recommended. */
export function ModelCard(props: { kind: "stt" | "tts" }) {
  async function requestVoice() {
    if (!await confirm({title:"Install local speech?",body:`${onDockerHost(app.settings()) ? "Then finish on the server: the next step is shown here." : "Clank will download the speech image the next time you open it."} It can use several GB of disk space. Voice models are downloaded separately.`,ok:"Schedule install"})) return
    try {
      await gateway.installVoice()
      await refreshSpeech()
    } catch (error) { app.toast(errorText(error), true) }
  }
  const onGpu = () => speech()?.service.provider === "cuda"
  const models = () => (speech()?.models ?? []).filter((m) => m.kind === props.kind).sort((a, b) => Number(Boolean(b.gpu) === onGpu()) - Number(Boolean(a.gpu) === onGpu()))
  return (
    <Show when={models().length} fallback={<div class="muted" style={{ "font-size": "13px" }}>Loading…</div>}>
      <Show when={speech()?.service.ok}>
        <div class="muted" style={{ "font-size": "12.5px", "margin-bottom": "6px" }}>
          {onGpu() ? `Running on the GPU (${speech()!.service.gpu ?? "NVIDIA"}).` : "Running on the CPU."} clank uses the best downloaded model for it.
        </div>
      </Show>
      <Show when={!speech()?.service.optional} fallback={
        <Show when={!speech()?.service.pending} fallback={<FinishInstall />}>
          <p class="muted">{speech()?.service.error}</p>
          <button class="btn small primary" onClick={requestVoice}>Install local speech</button>
        </Show>
      }>
        <For each={models()}>{(m) => <OneModel model={m} recommended={Boolean(m.gpu) === onGpu()} />}</For>
      </Show>
    </Show>
  )
}

function OneModel(props: { model: SpeechModel; recommended: boolean }) {
  const model = () => props.model
  /** Set when the model loaded but failed its self-check: clank leaves it out of the rotation. */
  const broken = () => speech()?.service.broken?.find((b) => b.id === model().id)?.error
  /** What it heard in clank's fixed clip, once it has been loaded. */
  const selftest = () => speech()?.service.selftest?.[props.model.id]
  async function download(m: SpeechModel) {
    try {
      await gateway.downloadSpeechModel(m.id)
      await refreshSpeech()
    } catch (e) {
      app.toast(errorText(e), true)
    }
  }
  async function remove(m: SpeechModel) {
    const ok = await confirm({ title: `Remove ${m.title}?`, body: `Frees ${formatSize(m.size)}. You can download it again later.`, ok: "Remove", danger: true })
    if (!ok) return
    await gateway.removeSpeechModel(m.id).catch((e) => app.toast(errorText(e), true))
    await refreshSpeech()
  }
  return (
    <Show when={model()} fallback={<div class="muted" style={{ "font-size": "13px" }}>Loading…</div>}>
      {(m) => (
        <div class="model-card">
          <div class="row" style={{ "justify-content": "space-between", "flex-wrap": "nowrap" }}>
            <div style={{ "min-width": 0 }}>
              <b style={{ "font-size": "14px" }}>{m().title}</b>{" "}
              <Show when={props.recommended}><span class="badge clank">recommended{m().gpu ? " for your GPU" : ""}</span></Show>{" "}
              <Show when={speech()?.service.active?.includes(m().id)}><span class="badge">in use</span></Show>
              <div class="muted" style={{ "font-size": "12.5px" }}>
                {m().by} · {m().license} · {formatSize(m().size)} · {m().languages}
              </div>
              <Show when={m().note}><div class="muted" style={{ "font-size": "12.5px" }}>{m().note}</div></Show>
            </div>
            <Show when={m().state === "absent" || m().state === "outdated"}>
              <button class="btn small primary" onClick={() => download(m())}>{m().state === "outdated" ? "Update" : "Download"}</button>
            </Show>
            <Show when={m().state === "downloading"}>
              <button class="btn small" onClick={() => remove(m())}>Cancel</button>
            </Show>
            <Show when={m().state === "ready"}>
              <button class="btn small danger" onClick={() => remove(m())}>Remove</button>
            </Show>
          </div>
          <Show when={m().state === "downloading" && m().progress}>
            {(p) => (
              <div style={{ "margin-top": "8px" }}>
                <div class="progress"><i style={{ width: `${Math.round((p().done / p().total) * 100)}%` }} /></div>
                <div class="muted" style={{ "font-size": "12px", "margin-top": "4px" }}>
                  {formatSize(p().done)} of {formatSize(p().total)} · {p().file}
                </div>
              </div>
            )}
          </Show>
          <Show when={m().state === "ready"}>
            <div class="muted" style={{ "font-size": "12.5px", "margin-top": "6px" }}>
              Downloaded and checked.{" "}
              <Show when={selftest()}>{(heard) => <>Last load it heard: “{heard()}”. </>}</Show>
              {speech()?.service.ok
                ? speech()!.service.loaded?.includes(m().id)
                  ? "Loaded in memory now."
                  : "Loaded on first use, unloaded after 10 minutes idle."
                : `The speech service isn't answering: ${speech()?.service.error ?? ""}`}
            </div>
          </Show>
          <Show when={m().error && m().state !== "downloading"}>
            <div class="notice err" style={{ "margin-top": "8px" }}>{m().error}</div>
          </Show>
          <Show when={broken()}>
            {(why) => (
              <div class="notice err" style={{ "margin-top": "8px" }}>
                This model loaded but didn't pass its self-check — {why()}. clank is using another model instead. Remove and download it again; if it still
                fails, the speech log says why.
              </div>
            )}
          </Show>
        </div>
      )}
    </Show>
  )
}

function ProviderPicker(props: { value: Provider; onChange: (p: Provider) => void; builtin: string }) {
  const options: { id: Provider; label: string; desc: string }[] = [
    { id: "off", label: "Off", desc: "" },
    { id: "builtin", label: "Built-in", desc: props.builtin },
    { id: "external", label: "External endpoint", desc: "Any OpenAI-compatible server" },
  ]
  return (
    <div class="seg" role="radiogroup">
      <For each={options}>
        {(o) => (
          <button role="radio" aria-checked={props.value === o.id} class={props.value === o.id ? "on" : ""} onClick={() => props.onChange(o.id)} title={o.desc}>
            {o.label}
          </button>
        )}
      </For>
    </div>
  )
}

// ---------------------------------------------------------------------------------------------

function SttCard() {
  const s = app.settings()!.stt
  const [provider, setProvider] = createSignal<Provider>(s.provider)
  const [baseURL, setBaseURL] = createSignal(s.baseURL)
  const [model, setModel] = createSignal(s.model)
  const [key, setKey] = createSignal("")
  const [msg, setMsg] = createSignal<{ ok: boolean; text: string }>()
  const [testing, setTesting] = createSignal<string>()
  async function save() {
    setMsg(undefined)
    try {
      app.setSettings(await gateway.saveStt({ provider: provider(), baseURL: baseURL(), model: model(), ...(key() ? { apiKey: key() } : {}) }))
      setKey("")
      setMsg({ ok: true, text: provider() === "off" ? "Saved. The mic button is hidden." : provider() === "builtin" && missing() ? "Saved. The mic button appears once local speech is installed." : "Saved. The mic button is in the composer." })
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) })
    }
  }
  async function test() {
    setMsg(undefined)
    const blocked = micBlocked()
    if (blocked) return setMsg({ ok: false, text: blocked })
    try {
      setTesting("Recording for 3 seconds… say something")
      const audio = await recordFor(3000)
      setTesting("Transcribing…")
      const { text, model: heardBy } = await gateway.transcribe(audio)
      const by = heardBy ? ` (${heardBy})` : ""
      setMsg({ ok: true, text: text ? `Heard${by}: “${text}”` : `Heard nothing${by}. Check the microphone.` })
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) })
    } finally {
      setTesting(undefined)
    }
  }
  const saved = () => app.settings()!.stt.provider === provider() && provider() !== "off" && !(provider() === "builtin" && missing())
  return (
    <div class="card">
      <b style={{ "font-size": "15px" }}>Speech to text</b>
      <p class="muted" style={{ "font-size": "13px", margin: "4px 0 0" }}>Dictate into the composer with the mic button.</p>
      <ProviderPicker value={provider()} onChange={setProvider} builtin="NVIDIA Parakeet, on this server's CPU" />
      <Show when={provider() === "builtin"}>
        <ModelCard kind="stt" />
        <p class="muted" style={{ "font-size": "12.5px" }}>
          Runs in clank's own speech container, which only the gateway can reach. Works with internet off once downloaded.
        </p>
      </Show>
      <Show when={provider() === "external"}>
        <div class="field">
          <label>Base URL</label>
          <input value={baseURL()} placeholder="http://gpu-box:8000/v1" onInput={(e) => setBaseURL(e.currentTarget.value)} />
          <span class="hint">An OpenAI-compatible <span class="mono">/audio/transcriptions</span> endpoint, e.g. Whisper large-v3-turbo on a GPU machine.</span>
        </div>
        <div class="grid2">
          <div class="field"><label>Model</label><input value={model()} onInput={(e) => setModel(e.currentTarget.value)} /></div>
          <div class="field"><label>API key {s.hasKey ? "(saved)" : "(optional)"}</label><input type="password" autocomplete="off" value={key()} onInput={(e) => setKey(e.currentTarget.value)} /></div>
        </div>
      </Show>
      <Show when={provider() !== "off" && micBlocked()}>
        {(why) => <div class="notice" style={{ "margin-top": "8px" }}>{why()}</div>}
      </Show>
      <Show when={testing()}>{(t) => <div class="notice ok">{t()}</div>}</Show>
      <Show when={msg()}>{(m) => <div class={`notice ${m().ok ? "ok" : "err"}`}>{m().text}</div>}</Show>
      <div class="row" style={{ "justify-content": "flex-end" }}>
        <button class="btn" disabled={!saved() || Boolean(testing())} onClick={test} title={saved() ? "Record 3 seconds and transcribe" : provider() === "builtin" && missing() ? "Install local speech first" : "Save first"}>Test</button>
        <button class="btn primary" onClick={save}>Save</button>
      </div>
    </div>
  )
}

function TtsCard() {
  const s = app.settings()!.tts!
  const [provider, setProvider] = createSignal<Provider>(s.provider)
  const [voice, setVoice] = createSignal(s.voice)
  const [speed, setSpeed] = createSignal(s.speed)
  const [baseURL, setBaseURL] = createSignal(s.baseURL)
  const [model, setModel] = createSignal(s.model)
  const [externalVoice, setExternalVoice] = createSignal(s.externalVoice)
  const [key, setKey] = createSignal("")
  const [msg, setMsg] = createSignal<{ ok: boolean; text: string }>()
  const [playing, setPlaying] = createSignal(false)
  const ready = () => Boolean(speech()?.models.some((m) => m.kind === "tts" && m.state === "ready"))
  const [voices] = createResource(
    () => provider() === "builtin" && ready(),
    () => gateway.ttsVoices().catch(() => ({ default: "af_heart", voices: [] as { id: string; name: string }[] })),
  )
  async function save(quiet = false) {
    setMsg(undefined)
    try {
      app.setSettings(
        await gateway.saveTts({ provider: provider(), voice: voice(), speed: speed(), baseURL: baseURL(), model: model(), externalVoice: externalVoice(), ...(key() ? { apiKey: key() } : {}) }),
      )
      setKey("")
      if (!quiet) setMsg({ ok: true, text: provider() === "off" ? "Saved. Replies have no speaker icon." : provider() === "builtin" && missing() ? "Saved. The speaker icon appears once local speech is installed." : "Saved. Hover a reply and click the speaker to hear it." })
      return true
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) })
      return false
    }
  }
  async function test() {
    if (!(await save(true))) return
    setPlaying(true)
    try {
      const res = await fetch("/clank/api/tts", {
        method: "POST",
        headers: { "x-clank": "1", "content-type": "application/json" },
        body: JSON.stringify({ text: "Hi, I'm clank. This is how I sound when I read a reply." }),
      })
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `${res.status}`)
      const url = URL.createObjectURL(await res.blob())
      const a = new Audio(url)
      a.onended = () => (URL.revokeObjectURL(url), setPlaying(false))
      await a.play()
    } catch (e) {
      setPlaying(false)
      setMsg({ ok: false, text: errorText(e) })
    }
  }
  return (
    <div class="card">
      <b style={{ "font-size": "15px" }}>Text to speech</b>
      <p class="muted" style={{ "font-size": "13px", margin: "4px 0 0" }}>A speaker icon on each reply reads it aloud. Code blocks are skipped.</p>
      <ProviderPicker value={provider()} onChange={setProvider} builtin="Kokoro, on this server's CPU" />
      <Show when={provider() === "builtin"}>
        <ModelCard kind="tts" />
        <Show when={!missing()}>
          <div class="grid2">
            <div class="field">
              <label>Voice</label>
              <select value={voice()} disabled={!voices()?.voices.length} onChange={(e) => setVoice(e.currentTarget.value)}>
                <Show when={!voices()?.voices.length}><option value={voice()}>{voice()}</option></Show>
                <For each={voices()?.voices}>{(v) => <option value={v.id} selected={v.id === voice()}>{v.name}</option>}</For>
              </select>
            </div>
            <div class="field">
              <label>Speed {speed().toFixed(2)}×</label>
              <input type="range" min="0.8" max="1.4" step="0.05" value={speed()} onInput={(e) => setSpeed(Number(e.currentTarget.value))} />
            </div>
          </div>
        </Show>
      </Show>
      <Show when={provider() === "external"}>
        <div class="field">
          <label>Base URL</label>
          <input value={baseURL()} placeholder="http://gpu-box:8880/v1" onInput={(e) => setBaseURL(e.currentTarget.value)} />
          <span class="hint">An OpenAI-compatible <span class="mono">/audio/speech</span> endpoint (Kokoro-FastAPI, Chatterbox, OpenAI…). It replaces the built-in voice.</span>
        </div>
        <div class="grid2">
          <div class="field"><label>Model</label><input value={model()} onInput={(e) => setModel(e.currentTarget.value)} /></div>
          <div class="field"><label>Voice</label><input value={externalVoice()} onInput={(e) => setExternalVoice(e.currentTarget.value)} /></div>
          <div class="field"><label>API key {s.hasKey ? "(saved)" : "(optional)"}</label><input type="password" autocomplete="off" value={key()} onInput={(e) => setKey(e.currentTarget.value)} /></div>
          <div class="field">
            <label>Speed {speed().toFixed(2)}×</label>
            <input type="range" min="0.8" max="1.4" step="0.05" value={speed()} onInput={(e) => setSpeed(Number(e.currentTarget.value))} />
          </div>
        </div>
      </Show>
      <Show when={msg()}>{(m) => <div class={`notice ${m().ok ? "ok" : "err"}`}>{m().text}</div>}</Show>
      <div class="row" style={{ "justify-content": "flex-end" }}>
        <button class="btn" disabled={provider() === "off" || playing() || (provider() === "builtin" && (missing() || !ready()))} onClick={test}>{playing() ? "Playing…" : "Test"}</button>
        <button class="btn primary" onClick={() => save()}>Save</button>
      </div>
    </div>
  )
}

export function VoicePage() {
  void refreshSpeech()
  onCleanup(() => {
    if (polling) clearInterval(polling)
    polling = undefined
  })
  return (
    <>
      <h3>Voice</h3>
      <p class="lede">Talk to clank, and have it read replies aloud. Built-in models run on the machine that runs clank, in a container only the gateway can reach; nothing leaves the box.</p>
      <SttCard />
      <TtsCard />
    </>
  )
}
