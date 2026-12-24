// Makes a web page self-contained: its scripts, modules, styles, images and fonts become part of
// the one file, so it looks the same where it is opened as where it was made. Used by share_file
// (server/clank-mcp.mjs), which may also fetch from the web through the egress proxy, and by the
// gateway when it shows a page from the workspace (files.mjs), which reads only files.
//
// Modules keep their identity: each becomes one entry of an import map, and imports name the entry,
// so two modules that share a third still share it.
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const MAX_BYTES = 25 * 1024 * 1024
const MAX_FILES = 200
const TYPES = {
  ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".avif": "image/avif", ".ico": "image/x-icon", ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf",
  ".otf": "font/otf", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".mp4": "video/mp4", ".webm": "video/webm",
}
const ATTRS = `(?:"[^"]*"|'[^']*'|[^'">])*`
const TAGS = new RegExp(`<!--[\\s\\S]*?-->|<(script|style)\\b(${ATTRS})>([\\s\\S]*?)<\\/\\1\\s*>|<(link|img|source|video|audio|image|input|track)\\b(${ATTRS})>`, "gi")
const IMPORT = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s*)(["'])([^"'\n]+)\2/g
const LOADED = /["'`]((?:\.{0,2}\/)?[\w@%./-]+\.(?:glb|gltf|bin|obj|fbx|hdr|json|csv|png|jpe?g|webp|svg|gif|mp3|wav|ogg|mp4|webm|wasm|ttf|woff2?))["'`]/g

const attr = (attrs, name) => {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(attrs)
  return m ? (m[1] ?? m[2] ?? m[3]).replace(/&amp;/g, "&").trim() : undefined
}
const setAttr = (attrs, name, value) => attrs.replace(new RegExp(`(^|\\s)${name}\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s"'>]+)`, "i"), (_, space) => `${space}${name}="${value}"`)
/** Without an attribute, whether it has a value or not. */
const dropAttr = (attrs, name) => attrs.replace(new RegExp(`\\s+${name}(?:\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s"'>]+))?(?=\\s|/|$)`, "i"), "")
/** A page's own reference, as opposed to one that needs nothing (data:, #anchor, mailto:). */
const loads = (ref) => Boolean(ref) && !/^(#|(data|blob|about|javascript|mailto|tel):)/i.test(ref)

/**
 * @param file        the page's absolute path; relative addresses are resolved against its folder
 * @param readLocal   (path) => Buffer | undefined
 * @param fetchRemote (url) => { body: Buffer, type? } | undefined; left out, nothing is fetched
 * @returns { html, missing }: `missing` is what the page asks for that couldn't be put in
 */
export async function bundleHtml(html, { file, readLocal, fetchRemote }) {
  const page = pathToFileURL(file)
  const missing = new Set()
  const cache = new Map() // href → { body, type } or undefined
  let total = 0
  let changed = false

  const nameOf = (href) => (href.startsWith("file:") ? path.relative(path.dirname(file), fileURLToPath(href)).replaceAll("\\", "/") : href)
  function resolve(ref, base) {
    try {
      // "/x" on a page opened from a folder means that folder: what a dev server or a build has at its root.
      if (base.startsWith("file:") && ref.startsWith("/") && !ref.startsWith("//")) return new URL(`.${ref}`, page).href
      return new URL(ref.startsWith("//") ? `https:${ref}` : ref, base).href
    } catch {
      return undefined
    }
  }
  async function load(href) {
    if (cache.has(href)) return cache.get(href)
    let got
    if (cache.size < MAX_FILES && total < MAX_BYTES) {
      try {
        if (href.startsWith("file:")) {
          const at = fileURLToPath(href.replace(/[?#].*$/, ""))
          const body = await readLocal(at)
          if (body) got = { body, type: TYPES[path.extname(at).toLowerCase()] ?? "application/octet-stream" }
        } else if (/^https?:/.test(href) && fetchRemote) {
          const r = await fetchRemote(href)
          if (r) got = { body: r.body, type: r.type?.split(";")[0].trim() || TYPES[path.extname(new URL(href).pathname).toLowerCase()] || "application/octet-stream" }
        }
      } catch {}
    }
    if (got && total + got.body.length > MAX_BYTES) got = undefined
    if (got) total += got.body.length
    else missing.add(nameOf(href))
    cache.set(href, got)
    return got
  }
  const data = (type, body) => `data:${type};base64,${Buffer.from(body).toString("base64")}`

  /** Files a script loads by name while it runs: they can't be put in, only pointed out. */
  async function noteLoaded(code, base) {
    if (!base.startsWith("file:")) return
    for (const m of code.matchAll(LOADED)) {
      const href = resolve(m[1], page.href)
      if (href && !cache.has(href) && (await readLocal(fileURLToPath(href)).catch(() => undefined))) missing.add(nameOf(href))
    }
  }

  async function replaceAsync(text, re, fn) {
    const parts = []
    let last = 0
    for (const m of text.matchAll(re)) {
      parts.push(text.slice(last, m.index), await fn(m))
      last = m.index + m[0].length
    }
    return parts.join("") + text.slice(last)
  }

  async function css(text, base, depth = 0) {
    const inlined = await replaceAsync(text, /@import\s+(?:url\(\s*)?(["']?)([^"')\s;]+)\1\s*\)?([^;]*);/gi, async (m) => {
      if (!loads(m[2]) || depth > 4) return m[0]
      const uri = await style(resolve(m[2], base), depth + 1)
      return uri ? `@import url("${uri}")${m[3]};` : m[0]
    })
    return replaceAsync(inlined, /url\(\s*(["']?)([^"')]+)\1\s*\)/gi, async (m) => {
      if (!loads(m[2])) return m[0]
      const uri = await asset(resolve(m[2], base))
      return uri ? `url("${uri}")` : m[0]
    })
  }
  async function style(href, depth = 0) {
    const got = href && (await load(href))
    return got && ((changed = true), data("text/css", await css(got.body.toString("utf8"), href, depth)))
  }
  async function asset(href) {
    const got = href && (await load(href))
    return got && ((changed = true), data(got.type, got.body))
  }

  // ---- modules
  const maps = { imports: {} }
  for (const m of html.matchAll(TAGS)) {
    if (m[1]?.toLowerCase() !== "script" || attr(m[2], "type")?.toLowerCase() !== "importmap") continue
    try {
      Object.assign(maps.imports, JSON.parse(m[3]).imports)
    } catch {}
  }
  const modules = new Map() // href → { name, code }
  function moduleHref(spec, base) {
    const mapped = Object.hasOwn(maps.imports, spec) ? maps.imports[spec] : undefined
    if (mapped) return loads(mapped) ? resolve(mapped, page.href) : undefined // in the page already
    const prefix = Object.keys(maps.imports).filter((k) => k.endsWith("/") && spec.startsWith(k)).sort((a, b) => b.length - a.length)[0]
    if (prefix) return resolve(maps.imports[prefix] + spec.slice(prefix.length), page.href)
    return /^(\.{0,2}\/|https?:)/.test(spec) ? resolve(spec, base) : undefined
  }
  async function imports(code, base) {
    return replaceAsync(code, IMPORT, async (m) => {
      const line = code.slice(code.lastIndexOf("\n", m.index) + 1, m.index)
      if (/^\s*(\*|\/\/|\/\*)/.test(line)) return m[0] // an example in a comment
      const href = moduleHref(m[3], base)
      const name = href && (await addModule(href))
      return name ? `${m[1]}${m[2]}${name}${m[2]}` : m[0]
    })
  }
  async function addModule(href) {
    if (modules.has(href)) return modules.get(href).name
    const got = await load(href)
    if (!got) return undefined
    const entry = { name: `clank-module-${modules.size}`, code: "" }
    modules.set(href, entry) // before its imports, which may come back to it
    const code = got.body.toString("utf8")
    entry.code = got.type === "application/json" ? `export default ${code}` : await imports(code, href)
    await noteLoaded(code, href)
    changed = true
    return entry.name
  }

  // ---- the page
  let out = await replaceAsync(html, TAGS, async (m) => {
    const raw = m[0]
    const tag = (m[1] ?? m[4])?.toLowerCase()
    if (!tag) return raw // a comment
    if (tag === "style") {
      const body = await css(m[3], page.href)
      return body === m[3] ? raw : `<style${m[2]}>${body}</style>`
    }
    if (tag === "script") {
      const type = attr(m[2], "type")?.toLowerCase()
      const src = attr(m[2], "src")
      if (type === "importmap") return raw // rewritten below, once every module is known
      if (type === "module") {
        if (!loads(src)) {
          await noteLoaded(m[3], page.href)
          const code = await imports(m[3], page.href)
          return code === m[3] ? raw : `<script${m[2]}>${code}</script>`
        }
        const name = await addModule(resolve(src, page.href))
        return name ? `<script type="module">import "${name}"</script>` : raw
      }
      if (src === undefined) return (await noteLoaded(m[3], page.href), raw)
      if (!loads(src)) return raw
      const href = resolve(src, page.href)
      const got = href && (await load(href))
      if (!got) return raw
      changed = true
      await noteLoaded(got.body.toString("utf8"), href)
      // By address and not inline, so defer and async keep their meaning.
      return `<script${dropAttr(dropAttr(setAttr(m[2], "src", data("text/javascript", got.body)), "integrity"), "crossorigin")}></script>`
    }
    let attrs = m[5]
    const rel = attr(attrs, "rel")?.toLowerCase() ?? ""
    if (tag === "link") {
      const href = attr(attrs, "href")
      if (/\b(preload|modulepreload|prefetch|preconnect|dns-prefetch)\b/.test(rel)) return ((changed = true), "") // only a head start on what is inside now
      if (!loads(href) || !/\b(stylesheet|icon)\b/.test(rel)) return raw
      const uri = rel.includes("stylesheet") ? await style(resolve(href, page.href)) : await asset(resolve(href, page.href))
      return uri ? `<link${dropAttr(dropAttr(setAttr(attrs, "href", uri), "integrity"), "crossorigin")}>` : raw
    }
    for (const name of ["src", "poster", ...(tag === "image" ? ["href", "xlink:href"] : [])]) {
      const ref = attr(attrs, name)
      const uri = loads(ref) && (await asset(resolve(ref, page.href)))
      if (uri) attrs = dropAttr(setAttr(attrs, name, uri), "crossorigin")
    }
    const set = attr(attrs, "srcset")
    if (set) {
      const each = await Promise.all(set.split(/,\s+/).map(async (c) => {
        const [ref, size = ""] = c.trim().split(/\s+/)
        const uri = loads(ref) ? await asset(resolve(ref, page.href)) : ref
        return `${uri || ref} ${size}`.trim()
      }))
      attrs = setAttr(attrs, "srcset", each.join(", "))
    }
    return attrs === m[5] ? raw : `<${m[4]}${attrs}>`
  })

  if (modules.size) {
    const map = `<script type="importmap">${JSON.stringify({ imports: { ...maps.imports, ...Object.fromEntries([...modules.values()].map((e) => [e.name, data("text/javascript", e.code)])) } })}</script>`
    // It has to come before the first module; the page's own map, if any, is part of it.
    out = out.replace(new RegExp(`<script\\b(?=${ATTRS}type\\s*=\\s*["']?importmap)${ATTRS}>[\\s\\S]*?<\\/script\\s*>`, "gi"), "")
    out = insertFirst(out, map)
  }
  return { html: changed ? out : html, missing: [...missing] }
}

/** Puts `text` before everything the page runs: after the doctype, so the page keeps its mode. */
export function insertFirst(html, text) {
  const at = /^(?:\s|<!--[\s\S]*?-->)*<!doctype[^>]*>/i.exec(html)?.[0].length ?? 0
  return html.slice(0, at) + text + html.slice(at)
}
