// Files: what the agent shared with share_file (/workspace/shared), every file the agent created or
// changed (from opencode's per-step change records), and serving those files to the browser.
//
// Files come from the agent, so serving them is treated as untrusted content: HTML, SVG and text
// are served with a sandbox CSP (scripts can't run, and the page gets no access to clank's
// origin), and everything is nosniff.
//
// A web page is mostly its scripts, though, and without them it shows blank. So pages are looked at
// through `viewPage`: a small frame page of clank's own around the agent's, which then may run
// scripts, in an origin of its own (none of clank's cookies, storage or API) and with no network:
// it can't fetch or load anything, submit a form, or be sent to another address, because the frame
// page allows only clank's own addresses in it. What it needs is put in it first (htmlbundle.mjs).
import fs from "node:fs"
import path from "node:path"
import zlib from "node:zlib"
import { randomUUID } from "node:crypto"
import { bundleHtml, insertFirst } from "./htmlbundle.mjs"
import { UserError } from "./settings.mjs"

const NOISE = [
  /(^|\/)\.git\//,
  /(^|\/)node_modules\//,
  /(^|\/)__pycache__\//,
  /(^|\/)\.venv\//,
  /(^|\/)target\/(debug|release)\//,
  /(^|\/)\.clank\//,
  /(^|\/)\.chats\/uploads\//,
  /\.(aux|log|fls|fdb_latexmk|synctex\.gz|out|toc|bbl|bcf|blg|run\.xml|lof|lot|nav|snm|pyc|o|d)$/,
]

const MIME = {
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
}
const TEXT = /\.(txt|md|markdown|tex|bib|cls|sty|py|js|mjs|cjs|ts|tsx|jsx|go|rs|c|h|cc|cpp|hpp|java|kt|rb|php|sh|bash|zsh|toml|yaml|yml|ini|cfg|conf|xml|sql|css|scss|lua|r|jl|swift|dart|env|gitignore|dockerfile|makefile|log)$/i

export function kindOf(name) {
  const ext = path.extname(name).toLowerCase()
  const mime = MIME[ext] ?? (TEXT.test(name) || /^(Makefile|Dockerfile|README|LICENSE)$/i.test(path.basename(name)) ? "text/plain; charset=utf-8" : "application/octet-stream")
  const kind = mime.startsWith("image/")
    ? "image"
    : mime === "application/pdf"
      ? "pdf"
      : mime.startsWith("video/")
        ? "video"
        : mime.startsWith("audio/")
          ? "audio"
          : mime.startsWith("text/html")
            ? "html"
            : mime.startsWith("text/") || mime.startsWith("application/json")
              ? "text"
              : "binary"
  return { mime, kind }
}

/** Resolves `p` inside the workspace, following symlinks, or throws. */
export function resolveInside(workspace, p) {
  if (typeof p !== "string" || !p) throw new UserError("path is required")
  const root = fs.realpathSync(workspace)
  let real
  try {
    real = fs.realpathSync(path.isAbsolute(p) ? p : path.join(workspace, p))
  } catch {
    throw new UserError("No such file", 404)
  }
  if (real !== root && !real.startsWith(root + path.sep)) throw new UserError("Not in the workspace", 403)
  return real
}

function describe(workspace, abs, extra = {}) {
  let stat
  try {
    stat = fs.statSync(abs)
  } catch {
    return undefined
  }
  if (!stat.isFile()) return undefined
  const { mime, kind } = kindOf(abs)
  return { path: abs, name: path.basename(abs), folder: path.relative(workspace, path.dirname(abs)) || ".", size: stat.size, modified: stat.mtimeMs, mime, kind, ...extra }
}

/** Files shared with share_file, newest first. */
export function listShared(workspace) {
  const dir = path.join(workspace, "shared")
  const meta = new Map()
  try {
    for (const line of fs.readFileSync(path.join(dir, ".index.jsonl"), "utf8").split("\n")) {
      if (!line.trim()) continue
      try {
        const e = JSON.parse(line)
        meta.set(e.name, e)
      } catch {}
    }
  } catch {}
  let names = []
  try {
    names = fs.readdirSync(dir).filter((n) => !n.startsWith("."))
  } catch {}
  return names
    .map((name) => {
      const e = meta.get(name)
      return describe(workspace, path.join(dir, name), {
        title: e?.title,
        note: e?.note,
        source: e?.source,
        shared: e?.time,
      })
    })
    .filter(Boolean)
    .sort((a, b) => (b.shared ?? b.modified) - (a.shared ?? a.modified))
}

/** Files the agent created or changed, newest change first, from opencode's step records. */
export function createChangedFiles({ request, workspace }) {
  const cache = new Map() // sessionID -> { updated, files: Map(abs -> { time, sessionID }) }
  return async function listChanged(limit = 300) {
    const sessions = []
    let cursor
    for (let i = 0; i < 50; i++) {
      const page = await request("GET", "/api/session", { query: { limit: 200, cursor } })
      sessions.push(...page.data)
      cursor = page.cursor?.next
      if (!cursor || page.data.length < 200) break
    }
    const latest = new Map()
    for (const s of sessions) {
      let entry = cache.get(s.id)
      if (!entry || entry.updated !== s.time.updated) {
        const files = new Map()
        const dir = s.location?.directory
        let next
        for (let i = 0; dir && i < 100; i++) {
          const page = await request("GET", `/api/session/${s.id}/message`, { query: next ? { type: "assistant", limit: 200, cursor: next } : { type: "assistant", limit: 200, order: "asc" } })
          for (const m of page.data) {
            const time = m.time?.completed ?? m.time?.created
            const changed = [...(m.snapshot?.files ?? [])]
            for (const part of m.content ?? []) for (const f of part.state?.metadata?.files ?? []) if (f?.file) changed.push(f.file)
            for (const rel of changed) {
              const abs = path.resolve(dir, rel)
              if ((files.get(abs)?.time ?? 0) < time) files.set(abs, { time, sessionID: s.parentID ?? s.id })
            }
          }
          next = page.cursor?.next
          if (!next || page.data.length < 200) break
        }
        entry = { updated: s.time.updated, files }
        cache.set(s.id, entry)
      }
      for (const [abs, info] of entry.files) if ((latest.get(abs)?.time ?? 0) < info.time) latest.set(abs, info)
    }
    const shared = path.join(workspace, "shared") + path.sep
    return [...latest]
      .filter(([abs]) => abs.startsWith(workspace + path.sep) && !abs.startsWith(shared) && !NOISE.some((re) => re.test(abs)))
      .sort((a, b) => b[1].time - a[1].time)
      .map(([abs, info]) => describe(workspace, abs, { changed: info.time, sessionID: info.sessionID }))
      .filter(Boolean)
      .slice(0, limit)
  }
}

/** Sends one workspace file with safe headers. Supports a single byte range (PDF viewers, video). */
export function serveFile(req, res, workspace, url) {
  const abs = resolveInside(workspace, url.searchParams.get("path"))
  const stat = fs.statSync(abs)
  if (!stat.isFile()) throw new UserError("Not a file")
  const { mime, kind } = kindOf(abs)
  const download = url.searchParams.get("download") === "1"
  const inline = !download && kind !== "binary"
  const name = path.basename(abs)
  const headers = {
    "content-type": mime,
    "x-content-type-options": "nosniff",
    "cache-control": "no-cache",
    "accept-ranges": "bytes",
    "content-disposition": `${inline ? "inline" : "attachment"}; filename="${name.replace(/[^\x20-\x7e]|"/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`,
  }
  // Agent-made pages and SVGs must not run in clank's origin.
  if (kind === "html" || kind === "text" || mime === "image/svg+xml")
    headers["content-security-policy"] = "sandbox; default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; media-src data: blob:"
  let start = 0
  let end = stat.size - 1
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "")
  if (range && stat.size > 0) {
    start = range[1] ? Number(range[1]) : Math.max(0, stat.size - Number(range[2]))
    end = range[1] && range[2] ? Math.min(Number(range[2]), stat.size - 1) : stat.size - 1
    if (start > end || start >= stat.size) {
      res.writeHead(416, { "content-range": `bytes */${stat.size}` })
      return res.end()
    }
    res.writeHead(206, { ...headers, "content-range": `bytes ${start}-${end}/${stat.size}`, "content-length": end - start + 1 })
  } else res.writeHead(200, { ...headers, "content-length": stat.size })
  if (req.method === "HEAD" || stat.size === 0) return res.end()
  fs.createReadStream(abs, { start, end }).pipe(res)
}

const RUN_CSP =
  "sandbox allow-scripts allow-forms allow-modals allow-pointer-lock allow-downloads; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' data: blob:; " +
  "style-src 'unsafe-inline' data: blob:; img-src data: blob:; media-src data: blob:; font-src data: blob:; connect-src data: blob:; worker-src data: blob:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'"
const FRAME_CSP = "default-src 'none'; frame-src 'self'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'"
// An origin of its own has no storage, and merely asking for it throws, which stops most apps at
// their first line. These last as long as the page is open.
const STORAGE = `<script>(() => {
  const make = () => { const m = new Map(); const api = { getItem: (k) => m.has(String(k)) ? m.get(String(k)) : null, setItem: (k, v) => void m.set(String(k), String(v)), removeItem: (k) => void m.delete(String(k)), clear: () => m.clear(), key: (i) => [...m.keys()][i] ?? null }
    return new Proxy(api, { get: (t, k) => k === "length" ? m.size : k in t ? t[k] : m.get(k), set: (t, k, v) => (m.set(String(k), String(v)), true), has: (t, k) => k in t || m.has(k), deleteProperty: (t, k) => (m.delete(k), true), ownKeys: () => [...m.keys()], getOwnPropertyDescriptor: (t, k) => m.has(k) ? { value: m.get(k), enumerable: true, configurable: true, writable: true } : undefined }) }
  for (const name of ["localStorage", "sessionStorage"]) Object.defineProperty(window, name, { value: make(), configurable: true })
  let cookie = ""
  Object.defineProperty(document, "cookie", { get: () => cookie, set: (v) => { cookie = String(v).split(";")[0] }, configurable: true })
})()</script>`
const PAGE_MAX = 40 * 1024 * 1024
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c])

/** Shows agent-made web pages with their scripts running: see the top of this file. */
export function createPageViewer({ workspace, now = Date.now }) {
  // The page itself is served once, for the frame just made: opened on its own, outside the frame,
  // it could send itself (and what it holds) to any address.
  const pages = new Map()
  const headers = { "content-type": "text/html; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "no-store", "referrer-policy": "no-referrer" }

  async function view(req, res, url) {
    const abs = resolveInside(workspace, url.searchParams.get("path"))
    const stat = fs.statSync(abs)
    if (!stat.isFile() || kindOf(abs).kind !== "html") throw new UserError("Not a web page")
    if (stat.size > PAGE_MAX) throw new UserError("This page is too big to show here. Download it to open it.")
    const { html, missing } = await bundleHtml(fs.readFileSync(abs, "utf8"), {
      file: abs,
      readLocal: async (p) => {
        const real = resolveInside(workspace, p)
        const s = fs.statSync(real)
        return s.isFile() && s.size <= PAGE_MAX ? fs.readFileSync(real) : undefined
      },
    })
    for (const [id, p] of pages) if (p.until < now()) pages.delete(id)
    while (pages.size >= 20) pages.delete(pages.keys().next().value)
    const id = randomUUID()
    pages.set(id, { html: insertFirst(html, STORAGE), until: now() + 60_000 })
    const note = missing.length ? `<p>Not shown as it was made: this page asks for ${missing.slice(0, 5).map(esc).join(", ")}${missing.length > 5 ? ` and ${missing.length - 5} more` : ""}, which isn't part of the file.</p>` : ""
    res.writeHead(200, { ...headers, "content-security-policy": FRAME_CSP })
    res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(path.basename(abs))}</title>
<style>html,body{margin:0;height:100%}body{display:flex;flex-direction:column;background:#fff}iframe{flex:1;border:0;width:100%}p{margin:0;padding:8px 12px;font:13px system-ui,sans-serif;background:#3a2f17;color:#f2d48f;overflow-wrap:anywhere}</style>
${note}<iframe src="/clank/api/files/run?id=${id}" sandbox="allow-scripts allow-forms allow-modals allow-pointer-lock allow-downloads" allow="fullscreen" title="${esc(path.basename(abs))}"></iframe></html>`)
  }

  function run(req, res, url) {
    const id = url.searchParams.get("id") ?? ""
    const page = pages.get(id)
    pages.delete(id)
    if (!page || page.until < now()) throw new UserError("Open this page again from clank", 404)
    res.writeHead(200, { ...headers, "content-security-policy": RUN_CSP })
    res.end(page.html)
  }
  return { view, run }
}

export const ZIP_LIMITS = { files: 1000, bytes: 2 * 1024 ** 3 - 1, file: 1024 ** 3 }

/**
 * The files to put in a zip: each path checked like a single download, names relative to the
 * workspace (shared files by their own name), duplicates numbered. Throws before anything is sent.
 */
export function zipEntries(workspace, paths) {
  if (!Array.isArray(paths) || !paths.length) throw new UserError("Pick at least one file")
  if (paths.length > ZIP_LIMITS.files) throw new UserError(`At most ${ZIP_LIMITS.files} files in one zip`)
  const root = fs.realpathSync(workspace)
  const shared = path.join(root, "shared") + path.sep
  const used = new Set()
  let total = 0
  const entries = []
  for (const p of [...new Set(paths)]) {
    const abs = resolveInside(workspace, p)
    const stat = fs.statSync(abs)
    if (!stat.isFile()) throw new UserError(`${p} is not a file`)
    if (stat.size > ZIP_LIMITS.file) throw new UserError(`${path.basename(abs)} is larger than 1 GB; download it on its own`)
    total += stat.size
    if (total > ZIP_LIMITS.bytes) throw new UserError("Those files add up to more than 2 GB; download fewer at once")
    let name = abs.startsWith(shared) ? abs.slice(shared.length) : path.relative(root, abs)
    name = name.split(path.sep).join("/")
    const ext = path.extname(name)
    const stem = name.slice(0, name.length - ext.length)
    for (let i = 2; used.has(name); i++) name = `${stem}-${i}${ext}`
    used.add(name)
    entries.push({ abs, name, size: stat.size, mtime: stat.mtime })
  }
  return entries
}

function dosTime(d) {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2)
  const date = (Math.max(0, d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()
  return { time, date }
}

/** Streams a zip of `entries` (from zipEntries): deflated, or stored when that is no smaller. */
export async function writeZip(out, entries) {
  const write = (buf) => (out.write(buf) ? Promise.resolve() : new Promise((r) => out.once("drain", r)))
  const central = []
  let offset = 0
  for (const e of entries) {
    const data = await fs.promises.readFile(e.abs)
    const crc = zlib.crc32(data)
    const deflated = zlib.deflateRawSync(data, { level: 6 })
    const stored = deflated.length >= data.length
    const body = stored ? data : deflated
    const name = Buffer.from(e.name, "utf8")
    const { time, date } = dosTime(e.mtime)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6) // names are UTF-8
    local.writeUInt16LE(stored ? 0 : 8, 8)
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(date, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    await write(local)
    await write(name)
    await write(body)
    const c = Buffer.alloc(46)
    c.writeUInt32LE(0x02014b50, 0)
    c.writeUInt16LE(0x031e, 4) // made by: unix, 3.0
    c.writeUInt16LE(20, 6)
    c.writeUInt16LE(0x0800, 8)
    c.writeUInt16LE(stored ? 0 : 8, 10)
    c.writeUInt16LE(time, 12)
    c.writeUInt16LE(date, 14)
    c.writeUInt32LE(crc, 16)
    c.writeUInt32LE(body.length, 20)
    c.writeUInt32LE(data.length, 24)
    c.writeUInt16LE(name.length, 28)
    c.writeUInt32LE((0o100644 << 16) >>> 0, 38)
    c.writeUInt32LE(offset, 42)
    central.push(c, name)
    offset += local.length + name.length + body.length
  }
  const dir = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(dir.length, 12)
  end.writeUInt32LE(offset, 16)
  await write(dir)
  await write(end)
  await new Promise((r) => out.end(r))
}
