// Reads a reply aloud: one <audio> element for the whole app, one reply at a time. The text is cut
// into sentence-sized chunks; the first plays as soon as it's synthesized while the next ones are
// fetched. Audio is kept per message for the life of the tab, so a second listen is instant.
import { createSignal } from "solid-js"
import { speechChunks, speechText } from "./speech-text"

type State = { id: string; status: "loading" | "playing" } | undefined
const [state, setState] = createSignal<State>()
export const speaking = state

const cache = new Map<string, Promise<Blob>[]>()
let audio: HTMLAudioElement | undefined
let run = 0

async function synthesize(text: string): Promise<Blob> {
  const res = await fetch("/clank/api/tts", { method: "POST", headers: { "x-clank": "1", "content-type": "application/json" }, body: JSON.stringify({ text }) })
  if (!res.ok) {
    const json = await res.json().catch(() => ({}))
    throw new Error(json.error ?? `text-to-speech failed (${res.status})`)
  }
  return res.blob()
}

export function stopSpeaking() {
  run++
  audio?.pause()
  if (audio) audio.removeAttribute("src")
  setState(undefined)
  if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "none"
}

/** Starts reading `markdown` for message `id`, or stops if that message is already being read. */
export async function toggleSpeak(id: string, markdown: string, title: string, onError: (message: string) => void) {
  if (state()?.id === id) return stopSpeaking()
  stopSpeaking()
  const mine = ++run
  const chunks = speechChunks(speechText(markdown))
  if (!chunks.length) return
  // Fetch lazily, two ahead of what's playing; keep what was fetched.
  const parts = cache.get(id)?.length === chunks.length ? cache.get(id)! : new Array<Promise<Blob>>(chunks.length)
  cache.set(id, parts)
  const get = (i: number) => {
    if (!parts[i]) {
      parts[i] = synthesize(chunks[i])
      parts[i].catch(() => delete parts[i])
    }
    return parts[i]
  }
  audio ??= new Audio()
  setState({ id, status: "loading" })
  if ("mediaSession" in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({ title, artist: "clank" })
    navigator.mediaSession.setActionHandler("pause", stopSpeaking)
    navigator.mediaSession.setActionHandler("stop", stopSpeaking)
  }
  try {
    for (let i = 0; i < chunks.length; i++) {
      const blob = await get(i)
      if (i + 1 < chunks.length) void get(i + 1).catch(() => {})
      if (mine !== run) return
      const url = URL.createObjectURL(blob)
      audio.src = url
      setState({ id, status: "playing" })
      if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "playing"
      await audio.play()
      await new Promise<void>((resolve, reject) => {
        const done = () => (cleanup(), resolve())
        const fail = () => (cleanup(), reject(new Error("Playback failed")))
        const cleanup = () => {
          audio!.removeEventListener("ended", done)
          audio!.removeEventListener("pause", done)
          audio!.removeEventListener("error", fail)
          URL.revokeObjectURL(url)
        }
        audio!.addEventListener("ended", done)
        audio!.addEventListener("pause", done)
        audio!.addEventListener("error", fail)
      })
      if (mine !== run) return
      if (i + 1 < chunks.length) setState({ id, status: "loading" })
    }
    if (mine === run) stopSpeaking()
  } catch (e) {
    if (mine !== run) return
    stopSpeaking()
    onError(e instanceof Error ? e.message : String(e))
  }
}
