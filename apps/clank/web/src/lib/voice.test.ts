import { expect, test } from "bun:test"
import { onDockerHost, voiceOn } from "./voice"

const settings = (provider: "off" | "builtin" | "external", speechInstalled?: boolean) =>
  ({ stt: { provider }, tts: { provider }, speechInstalled }) as Parameters<typeof voiceOn>[0]

test("voice buttons wait for the speech container", () => {
  for (const kind of ["stt", "tts"] as const) {
    expect(voiceOn(settings("builtin", false), kind)).toBe(false)
    expect(voiceOn(settings("builtin", true), kind)).toBe(true)
    expect(voiceOn(settings("builtin"), kind)).toBe(true)
    // An endpoint of your own doesn't need it
    expect(voiceOn(settings("external", false), kind)).toBe(true)
    expect(voiceOn(settings("off", true), kind)).toBe(false)
    expect(voiceOn(undefined, kind)).toBe(false)
  }
})

test("a Docker host is a local install without the app's host helper", () => {
  expect(onDockerHost({ desktop: true, folders: false })).toBe(true)
  expect(onDockerHost({ desktop: true, folders: true })).toBe(false)
  expect(onDockerHost({ desktop: false, folders: false })).toBe(false)
})
