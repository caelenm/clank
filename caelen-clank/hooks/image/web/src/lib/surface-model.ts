// The model a new session starts on: Settings has a default for Code (also opencode's own model)
// and one for Chat ("" = the same as Code's). Nothing is remembered from one session to the next.

type Picks = { defaultModel?: string; chatModel?: string; providerID?: string; endpoints?: { providerID?: string }[] } | undefined

/** "<providerID>/<modelID>" a new session on this surface starts on, or "" for none. */
export function defaultRefFor(settings: Picks, surface: "chat" | "code"): string {
  if (surface === "chat" && settings?.chatModel) return settings.chatModel
  return settings?.defaultModel ?? ""
}

/** A ref split at a provider clank knows (model ids may contain "/"); a bare id is the first endpoint's. */
export function splitRef(ref: string, settings: Picks): { providerID: string; id: string } | undefined {
  if (!ref) return undefined
  for (const e of settings?.endpoints ?? []) {
    if (e.providerID && ref.startsWith(`${e.providerID}/`)) return { providerID: e.providerID, id: ref.slice(e.providerID.length + 1) }
  }
  return { providerID: settings?.providerID ?? "", id: ref }
}
