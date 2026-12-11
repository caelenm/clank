// Image generation for the /image command. The gateway calls the image endpoint itself: the agent
// never sees the endpoint, its key or the prompt, and no text model is asked anything, so an
// image costs nothing from a text subscription's allowance.
//
// The endpoint is OpenAI-style: POST {url} { model, prompt, n, size, response_format } answers
// { data: [{ b64_json } | { url }] } (OpenAI, NanoGPT, OpenRouter's images API, LocalAI, ...).
import fs from "node:fs"
import path from "node:path"
import { UserError, parseUrl } from "./settings.mjs"

export const IMAGE_LIMITS = { prompt: 4000, n: 4, bytes: 25 * 1024 * 1024 }
export const SIZES = ["256x256", "512x512", "1024x1024", "1024x1536", "1536x1024", "1792x1024", "1024x1792"]
// Where a session's images go: inside the Chats folder, so the files panel shows them too.
export const IMAGE_DIR = ".chats/files/generated"

/** The generations URL for what the user typed: a full .../images/generations URL, or a base URL. */
export function imageEndpointUrl(text) {
  const url = parseUrl(String(text ?? "").trim())
  if (!url) throw new UserError("Image endpoint must be an http(s) URL, e.g. https://nano-gpt.com/api/v1/images/generations")
  const clean = url.href.replace(/\/+$/, "")
  return /\/images\/generations$/.test(clean) ? clean : `${clean}/images/generations`
}

/** A /image command's text: "/image [--n 2] [--size 1024x1536] prompt". undefined if it is not one. */
export function parseImageCommand(text) {
  const m = /^\/image(?:\s+([\s\S]*))?$/.exec(String(text ?? "").trim())
  if (!m) return undefined
  let rest = (m[1] ?? "").trim()
  let n = 1
  let size
  for (;;) {
    const opt = /^--(n|size)[\s=]+(\S+)\s*/.exec(rest)
    if (!opt) break
    if (opt[1] === "n") n = Number(opt[2])
    else size = opt[2]
    rest = rest.slice(opt[0].length)
  }
  return { prompt: rest, n, size }
}

/** The request body; throws a UserError for a prompt, count or size out of range. */
export function imageRequest({ prompt, n = 1, size }, model) {
  const text = String(prompt ?? "").trim()
  if (!text) throw new UserError("Say what to draw: /image a lighthouse at dusk")
  if (text.length > IMAGE_LIMITS.prompt) throw new UserError(`An image prompt is at most ${IMAGE_LIMITS.prompt} characters`)
  const count = Number(n)
  if (!Number.isInteger(count) || count < 1 || count > IMAGE_LIMITS.n) throw new UserError(`--n is 1 to ${IMAGE_LIMITS.n}`)
  if (size !== undefined && !SIZES.includes(size)) throw new UserError(`--size is one of ${SIZES.join(", ")}`)
  if (!model) throw new UserError("Pick an image model first (Settings → Model endpoints → Image endpoint)")
  return { model, prompt: text, n: count, ...(size ? { size } : {}), response_format: "b64_json" }
}

const EXT = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" }
/** The image type from its first bytes (endpoints rarely say). */
export function sniff(buf) {
  if (buf[0] === 0x89 && buf[1] === 0x50) return "image/png"
  if (buf[0] === 0xff && buf[1] === 0xd8) return "image/jpeg"
  if (buf.subarray(0, 4).toString() === "RIFF" && buf.subarray(8, 12).toString() === "WEBP") return "image/webp"
  if (buf.subarray(0, 3).toString() === "GIF") return "image/gif"
  return undefined
}

/**
 * Asks the endpoint for images and returns their bytes. `fetchImpl` is fetch (tests pass a fake).
 * A `url` answer is fetched only over https, or http on the endpoint's own host.
 */
export async function generateImages({ url, key, request, fetchImpl = fetch, timeout = 180_000 }) {
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(timeout),
  }).catch((e) => {
    throw new UserError(`Could not reach the image endpoint: ${e.cause?.code ?? e.message}`, 502)
  })
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw new UserError(`Image endpoint: ${json?.error?.message ?? json?.error ?? json?.message ?? `answered ${res.status}`}`, 502)
  const items = Array.isArray(json?.data) ? json.data : []
  const host = new URL(url).host
  const out = []
  for (const item of items.slice(0, IMAGE_LIMITS.n)) {
    let buf
    if (typeof item?.b64_json === "string") buf = Buffer.from(item.b64_json.replace(/^data:[^,]*,/, ""), "base64")
    else if (typeof item?.url === "string" && item.url.startsWith("data:")) buf = Buffer.from(item.url.replace(/^data:[^,]*,/, ""), "base64")
    else if (typeof item?.url === "string") {
      const u = parseUrl(item.url)
      if (!u || (u.protocol !== "https:" && u.host !== host)) continue
      const r = await fetchImpl(u.href, { signal: AbortSignal.timeout(timeout) }).catch(() => undefined)
      if (!r?.ok) continue
      buf = Buffer.from(await r.arrayBuffer())
    }
    if (!buf || !buf.length || buf.length > IMAGE_LIMITS.bytes) continue
    const mime = sniff(buf)
    if (mime) out.push({ buf, mime })
  }
  if (!out.length) throw new UserError("The image endpoint sent back no image", 502)
  return out
}

const SESSION_RE = /^[A-Za-z0-9_-]{1,100}$/
const sessionDir = (workspace, sessionID) => {
  if (!SESSION_RE.test(String(sessionID ?? ""))) throw new UserError("Bad session id")
  return path.join(workspace, IMAGE_DIR, sessionID)
}

/** Saves images under the session's folder and records them in its index; returns the records. */
export function saveImages(workspace, sessionID, prompt, model, images, now = Date.now()) {
  const dir = sessionDir(workspace, sessionID)
  fs.mkdirSync(dir, { recursive: true })
  const slug = prompt.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "image"
  const records = images.map(({ buf, mime }, i) => {
    const name = `${now}-${slug}${images.length > 1 ? `-${i + 1}` : ""}.${EXT[mime]}`
    fs.writeFileSync(path.join(dir, name), buf)
    return { time: now, prompt, model, path: path.posix.join(IMAGE_DIR, sessionID, name) }
  })
  const list = listImages(workspace, sessionID)
  fs.writeFileSync(path.join(dir, "index.json"), JSON.stringify([...list, ...records], null, 1))
  return records
}

/** A session's generated images, oldest first; [] if it has none. Files deleted by hand drop out. */
export function listImages(workspace, sessionID) {
  const dir = sessionDir(workspace, sessionID)
  try {
    const list = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8"))
    return Array.isArray(list) ? list.filter((r) => r && typeof r.path === "string" && fs.existsSync(path.join(workspace, r.path))) : []
  } catch {
    return []
  }
}
