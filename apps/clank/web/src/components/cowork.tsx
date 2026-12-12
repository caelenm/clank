import { pollVisible } from "../lib/poll"
// Cowork: make real documents, decks and spreadsheets in open formats (.odt, .odp, .ods). A card
// puts its skill (/document, /slides, /sheet) into the composer; the skill has the model build the
// file, render it with clank_render_preview, look at the pages, fix them, then share_file it.
import { createEffect, createResource, For, onCleanup, onMount, Show } from "solid-js"
import { app, errorText } from "../lib/state"
import { gateway, type FileEntry } from "../lib/api"
import { insertIntoComposer } from "../lib/skills"
import { defaultRefFor } from "../lib/surface-model"
import { relativeTime } from "../lib/format"
import { Icon } from "./icons"
import { Composer } from "./composer"
import { SharedFileCard } from "./files"

const KINDS = [
  { skill: "document", title: "Document", sub: "Report, letter, handout · .odt + PDF", icon: "file", example: "a one-page project update for my team about " },
  { skill: "slides", title: "Presentation", sub: "Slide deck · .odp + PDF", icon: "monitor", example: "a 6-slide deck explaining " },
  { skill: "sheet", title: "Spreadsheet", sub: "Budget, tracker, table · .ods with formulas", icon: "box", example: "a monthly budget with categories for " },
] as const

const OPEN_FORMATS = /\.(odt|odp|ods|odg|pdf|csv|typ|md|svg)$/i

export function CoworkView() {
  const [files, { refetch }] = createResource(() => gateway.files("shared"))
  const timer = pollVisible(() => void refetch(), 10_000)
  onCleanup(() => timer())
  const recent = () => (files() ?? []).filter((f: FileEntry) => OPEN_FORMATS.test(f.name)).slice(0, 8)
  // Can the model for a new session see images? From the endpoint's metadata (never a model call,
  // so it costs nothing); when nothing is known yet, ask the gateway to read it once.
  const facts = () => {
    const m = app.selectedModel()
    const fallback = defaultRefFor(app.settings(), "code")
    const providerID = m?.providerID ?? fallback.split("/")[0]
    const id = m?.id ?? fallback.slice(providerID.length + 1)
    const e = app.settings()?.endpoints?.find((x) => x.providerID === providerID)
    return e?.models.find((x) => x.id === id)
  }
  let asked = false
  createEffect(() => {
    const f = facts()
    if (!f || f.vision !== undefined || asked) return
    asked = true
    void gateway.refreshModelInfo().then((s) => app.setSettings(s), () => {})
  })
  // Cowork runs as a Code session in the Container: building a file means running pandoc,
  // soffice and Python, and Chat has no shell. The Container (not a repo) keeps the work in
  // /workspace/cowork, out of the user's repositories.
  const toCode = () => {
    if (app.prefs.surface !== "code" || app.prefs.dir) app.setPrefs({ surface: "code", dir: undefined })
  }
  onMount(toCode)
  const start = (k: (typeof KINDS)[number]) => {
    toCode()
    insertIntoComposer(`/${k.skill} Make ${k.example}`)
  }
  return (
    <>
      <div class="topbar">
        <Show when={app.prefs.collapsed}>
          <button class="icon-btn" title="Open sidebar" onClick={() => app.setPrefs({ collapsed: false })}>
            <Icon name="sidebar" />
          </button>
        </Show>
        <span class="title">Cowork</span>
        <span class="spacer" />
        <button class="icon-btn" title="Refresh" onClick={() => void refetch()}>
          <Icon name="refresh" />
        </button>
      </div>
      <div class="empty chat" style={{ "justify-content": "flex-start", "padding-top": "36px" }}>
        <div class="muted" style={{ "max-width": "620px", "text-align": "center", "font-size": "14px" }}>
          clank writes real files in open formats, renders every page to an image, looks at it and fixes what's off before handing it over.
          Needs the <b>Office</b> pack and, for the looking part, a vision-capable model. Runs as a Code session in the Container, so it can run the tools itself.
        </div>
        <div class="row" style={{ gap: "12px", "margin-top": "22px", "flex-wrap": "wrap", "justify-content": "center" }}>
          <For each={KINDS}>
            {(k) => (
              <button class="env-card" style={{ width: "200px", padding: "16px", "text-align": "left", cursor: "pointer" }} onClick={() => start(k)}>
                <Icon name={k.icon} size={22} />
                <div style={{ "font-weight": 600, "margin-top": "8px" }}>{k.title}</div>
                <div class="muted" style={{ "font-size": "12.5px" }}>{k.sub}</div>
              </button>
            )}
          </For>
        </div>
        <div class="chat-start" style={{ "margin-top": "22px" }}>
          <Composer />
        </div>
        <Show when={facts()?.vision === false}>
          <div
            class="muted"
            style={{ "font-size": "12.5px", "margin-top": "8px", display: "flex", gap: "6px", "align-items": "center" }}
            title={facts()?.visionSource === "learned" ? "The endpoint refused an image for this model" : facts()?.visionSource === "guess" ? "The endpoint doesn't say, so this is a guess from the model's name" : "From the endpoint's model metadata"}
          >
            <Icon name="eye-off" size={13} /> This model can't read images: Cowork checks each page from its text instead, so layout problems may slip through
          </div>
        </Show>
        <Show when={files.error}>
          <div class="notice err">{errorText(files.error)}</div>
        </Show>
        <Show when={recent().length}>
          <div style={{ width: "100%", "max-width": "720px", "margin-top": "28px" }}>
            <div class="sb-section"><span>Recent work</span></div>
            <For each={recent()}>
              {(f) => (
                <div style={{ "margin-top": "8px" }}>
                  <SharedFileCard path={f.path} name={f.name} size={f.size} title={f.title} note={f.note ?? relativeTime(when(f))} kind={f.kind} />
                </div>
              )}
            </For>
          </div>
        </Show>
      </div>
    </>
  )
}

const when = (f: FileEntry) => (f.shared ?? f.changed ?? f.modified) as number
