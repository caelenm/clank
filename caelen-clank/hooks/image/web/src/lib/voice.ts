// Whether the voice buttons can work, and how this install gets its speech container.
import type { Settings } from "./api"

type VoiceSettings = Pick<Settings, "stt" | "tts" | "speechInstalled">

/** Turned on, and able to run: built-in voice needs the speech container (an optional part). */
export function voiceOn(settings: VoiceSettings | undefined, kind: "stt" | "tts"): boolean {
  const provider = settings?.[kind]?.provider ?? "off"
  return provider === "external" || (provider === "builtin" && settings!.speechInstalled !== false)
}

/** A Docker host has no app to reopen: a script or the owner's own compose setup starts clank. */
export const onDockerHost = (settings: Pick<Settings, "desktop" | "folders"> | undefined) => Boolean(settings?.desktop && !settings.folders)
