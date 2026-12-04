// The network kill switch for the gateway's own calls. With it on, the gateway reaches only
// clank's own containers (the opencode server, speech, the agent's browser) and self-hosted model
// endpoints: no git hosts, CI, plugin or speech-model downloads, SearXNG, Kiwix or external speech.
// The agent's traffic is handled by the egress rules (settings.mjs egressRules).

import { UserError } from "./settings.mjs"

export class KillSwitchError extends UserError {
  constructor(host) {
    super(`The network kill switch is on: ${host} can't be reached. Turn it off in Settings → Internet & sandbox.`, 503)
  }
}

/** Whether `url` may be fetched now. `internal` are clank's own hosts; `selfHosted()` the endpoints'. */
export function fetchAllowed(url, { offline, internal = [], selfHosted = [] }) {
  if (!offline) return true
  let host
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "")
  } catch {
    return false
  }
  return internal.includes(host) || selfHosted.includes(host)
}

/** Wraps globalThis.fetch so every outbound call the gateway makes honours the kill switch. */
export function installKillSwitch({ isOffline, internal, selfHosted }) {
  const real = globalThis.fetch
  globalThis.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url
    if (!fetchAllowed(url, { offline: isOffline(), internal: internal(), selfHosted: selfHosted() })) {
      let host = String(url)
      try {
        host = new URL(url).host
      } catch {}
      return Promise.reject(new KillSwitchError(host))
    }
    return real(input, init)
  }
  return () => {
    globalThis.fetch = real
  }
}
