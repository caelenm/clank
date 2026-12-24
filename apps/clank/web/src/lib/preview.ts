// The Preview tab's plain parts: what a key press, a tap or a turn of the wheel becomes on its way
// to the sandbox's browser (gateway/browser.mjs checks and carries out each one).

export type PreviewAction =
  | { t: "mouse"; type: "down" | "up" | "move"; x: number; y: number; button?: string; buttons?: number; clicks?: number; mods?: number }
  | { t: "wheel"; x: number; y: number; dx: number; dy: number; mods?: number }
  | { t: "key"; type: "down" | "up"; key: string; code: string; keyCode: number; mods: number; text?: string }
  | { t: "text"; text: string }
  | { t: "goto"; url: string }
  | { t: "back" | "forward" | "copy" | "screenshot" }
  | { t: "reload"; hard?: boolean }
  | { t: "viewport"; width?: number; height?: number; dpr?: number; mobile?: boolean }
  | { t: "scheme"; value?: "light" | "dark" }
  | { t: "tab"; target: string }
  | { t: "dialog"; accept: boolean; text?: string }
  | { t: "pick"; index?: number }

type KeyLike = { key: string; code: string; keyCode: number; altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; getModifierState?: (k: string) => boolean }

/** DevTools' modifier bits. The page's browser runs on Linux, so a Mac's ⌘ is its Ctrl. */
export function modifiers(e: Omit<KeyLike, "key" | "code" | "keyCode">, mac = false) {
  // AltGr types a character (€, @) and shows up as Ctrl+Alt on Windows; the page should see neither.
  const altGr = e.getModifierState?.("AltGraph") ?? false
  const ctrl = (e.ctrlKey && !altGr) || (mac && e.metaKey)
  return (e.altKey && !altGr ? 1 : 0) | (ctrl ? 2 : 0) | (e.metaKey && !mac ? 4 : 0) | (e.shiftKey ? 8 : 0)
}

/** A key as an action, or undefined when it's left to this browser (paste, its own F-keys, a phone's keyboard). */
export function keyAction(type: "down" | "up", e: KeyLike, mac = false): PreviewAction | undefined {
  if (!e.key || ["Unidentified", "Process", "Dead"].includes(e.key) || e.keyCode === 229) return undefined
  if (/^F\d+$/.test(e.key)) return undefined
  const mods = modifiers(e, mac)
  const command = Boolean(mods & 6)
  // The paste event brings the text itself.
  if (command && e.key.toLowerCase() === "v") return undefined
  const option = mac && e.altKey && e.key.length === 1 // Option types characters on a Mac
  const text = type === "down" && !command ? (e.key === "Enter" ? "\r" : e.key.length === 1 ? e.key : undefined) : undefined
  return { t: "key", type, key: e.key, code: e.code, keyCode: e.keyCode, mods: option ? mods & ~1 : mods, ...(text ? { text } : {}) }
}

/** Where a pointer is on the page, from where it is on the picture of it. */
export function pagePoint(at: { clientX: number; clientY: number }, picture: { left: number; top: number; width: number; height: number }, page: { width: number; height: number }) {
  const on = (v: number, size: number, full: number) => (size ? Math.round(Math.min(1, Math.max(0, v / size)) * full * 10) / 10 : 0)
  return { x: on(at.clientX - picture.left, picture.width, page.width), y: on(at.clientY - picture.top, picture.height, page.height) }
}

/** Adds an action to those waiting to be sent. Moves and wheel turns pile up while one is on its way, so they merge. */
export function enqueue(queue: PreviewAction[], a: PreviewAction): PreviewAction[] {
  const last = queue.at(-1)
  if (a.t === "mouse" && a.type === "move" && last?.t === "mouse" && last.type === "move") return [...queue.slice(0, -1), a]
  if (a.t === "wheel" && last?.t === "wheel") return [...queue.slice(0, -1), { ...a, dx: last.dx + a.dx, dy: last.dy + a.dy }]
  return [...queue, a]
}

/** Whether a tab shows one of these servers (localhost and 127.0.0.1 are the same one). */
export function showsServer(url: string, ports: number[]) {
  try {
    const u = new URL(url)
    return ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname) && ports.includes(Number(u.port || 80))
  } catch {
    return false
  }
}
