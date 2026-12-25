// The side panel's editor (Files → All files): the folder tree, opening a file, and handing changes
// to clank-files in the server's container (server/clank-files.mjs). The gateway only reads here.
//
// - Everything stays in the session's folder, links followed, and .git is left out.
// - A file that seems to hold secrets comes masked and without its version, so it can't be saved
//   until it was asked for again as it is ("Show and edit").
// - A save names the version it was made from. If the file is another one by now, it is refused.
import fs from "node:fs"
import path from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { kindOf } from "./files.mjs"
import { MASK, redact } from "./redact.mjs"
import { sq } from "./server-api.mjs"
import { UserError } from "./settings.mjs"
import { isConfigPath, stripJsonc } from "./trust.mjs"

export const CLANK_FILES = "/usr/local/bin/clank-files"
export const EDIT_MAX = 2 * 1024 * 1024
export const READ_MAX = 5 * 1024 * 1024
const TREE_MAX = 3000
const STAGING = "/tmp/clank-edit"
const RELATED = { files: 200, bytes: 4 * 1024 * 1024, file: 512 * 1024, config: 32 * 1024 }

const inside = (root, p) => p === root || p.startsWith(root + path.sep)
const isGit = (rel) => rel.split(path.sep).some((p) => p.toLowerCase() === ".git")
const versionOf = (buf) => createHash("sha256").update(buf).digest("hex")

/** What a file shows until you ask for the rest: known secret shapes, and every value in a .env file. */
export function maskFile(name, text) {
  const base = path.basename(name)
  const env = /^\.env(\.|$)/i.test(base) && !/\.(example|sample|template|dist)$/i.test(base)
  const shown = env ? text.replace(/^([ \t]*(?:export[ \t]+)?[\w.-]+[ \t]*=[ \t]*)(\S.*)$/gm, `$1${MASK}`) : text
  return redact(shown)
}

/** Text as it is on disk, or undefined for anything that isn't UTF-8 text. */
function textOf(buf) {
  if (buf.includes(0)) return undefined
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf)
  } catch {
    return undefined
  }
}

// The agent wrote these files: no pattern here may take longer than the file is long.
const IMPORTS = /\b(?:from|import|require)\s{0,20}(?:\(\s{0,20})?["']([^"'\n]{1,300})["']/g
const EXTS = [".ts", ".tsx", ".d.ts", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs", ".json"]

export function createEditor({ workspace, shell, upload, trust }) {
  function rootOf(dir) {
    if (typeof dir !== "string" || !path.isAbsolute(dir)) throw new UserError("dir must be an absolute path")
    let root
    try {
      root = fs.realpathSync(dir)
    } catch {
      throw new UserError(dir.startsWith("/tmp/") ? "An incognito session's files stay in memory, so they can't be opened here" : "This folder isn't there any more", 404)
    }
    if (!inside(fs.realpathSync(workspace), root)) throw new UserError("Not a workspace folder", 403)
    return root
  }

  /** A path in the folder, followed to where it really is. */
  function resolve(root, rel) {
    if (typeof rel !== "string" || rel.includes("\0") || path.isAbsolute(rel)) throw new UserError("Pick a file in this folder")
    let real
    try {
      real = fs.realpathSync(path.join(root, rel))
    } catch {
      throw new UserError("No such file", 404)
    }
    if (!inside(root, real)) throw new UserError("That leads out of this folder", 403)
    if (isGit(path.relative(root, real)) || isGit(path.normalize(rel))) throw new UserError("Git's own files aren't shown here", 403)
    return real
  }

  /** Reads a regular file, up to `max` bytes. The agent can swap it for a pipe or a link at any time. */
  function read(root, rel, max) {
    const real = resolve(root, rel)
    let fd
    try {
      fd = fs.openSync(real, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0))
    } catch (e) {
      throw new UserError(e.code === "ENOENT" ? "No such file" : "clank can't read this file", e.code === "ENOENT" ? 404 : 403)
    }
    try {
      // What was opened, not what the path said a moment ago: a folder on the way may be a link by now.
      if (process.platform === "linux" && !inside(root, fs.readlinkSync(`/proc/self/fd/${fd}`))) throw new UserError("That leads out of this folder", 403)
      const stat = fs.fstatSync(fd)
      if (!stat.isFile()) throw new UserError("Not a file")
      return { size: stat.size, data: stat.size <= max ? fs.readFileSync(fd) : undefined }
    } finally {
      fs.closeSync(fd)
    }
  }

  /** One folder's entries, folders first. */
  function tree(dir, rel = "") {
    const root = rootOf(dir)
    const at = resolve(root, rel)
    let names
    try {
      names = fs.readdirSync(at, { withFileTypes: true })
    } catch {
      throw new UserError("Not a folder")
    }
    const entries = []
    for (const e of names) {
      if (e.name.toLowerCase() === ".git" || e.name.endsWith(".clank-tmp")) continue
      let type = e.isDirectory() ? "directory" : e.isFile() ? "file" : undefined
      if (e.isSymbolicLink()) {
        try {
          const real = fs.realpathSync(path.join(at, e.name))
          const stat = inside(root, real) && !isGit(path.relative(root, real)) ? fs.statSync(real) : undefined
          type = stat?.isDirectory() ? "directory" : stat?.isFile() ? "file" : undefined
        } catch {}
      }
      if (type) entries.push({ name: e.name, type, ...(e.isSymbolicLink() ? { link: true } : {}) })
    }
    entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, "en", { numeric: true, sensitivity: "base" }) : a.type === "directory" ? -1 : 1))
    return { entries: entries.slice(0, TREE_MAX), more: Math.max(0, entries.length - TREE_MAX) }
  }

  /** A file to look at or edit. Without `version` in the answer it can't be saved. */
  function open(dir, rel, { show = false, known } = {}) {
    const root = rootOf(dir)
    const { kind } = kindOf(rel)
    const { size, data } = read(root, rel, READ_MAX)
    if (["image", "pdf", "video", "audio"].includes(kind) && !/\.svg$/i.test(rel)) return { kind, size }
    if (!data) return { kind: "large", size }
    const version = versionOf(data)
    const mark = createHash("sha256").update(`mark:${version}`).digest("hex")
    if (known && (known === version || known === mark)) return { kind: "text", same: true }
    const text = textOf(data)
    if (text === undefined) return { kind: "binary", size }
    const masked = maskFile(rel, text)
    if (!show && masked !== text) return { kind: "text", size, text: masked, secret: true, mark }
    return { kind: "text", size, text, ...(size > EDIT_MAX ? { readonly: true, mark } : { version }), ...(masked !== text ? { secret: true } : {}) }
  }

  /** tsconfig's import shortcuts ("@/*"), as paths from the folder's root. */
  function aliases(root, rel) {
    for (let at = path.dirname(rel); ; at = path.dirname(at)) {
      for (const name of ["tsconfig.json", "jsconfig.json"]) {
        try {
          const o = JSON.parse(stripJsonc(read(root, path.join(at, name), RELATED.config).data.toString("utf8"))).compilerOptions ?? {}
          const base = path.join(at, typeof o.baseUrl === "string" ? o.baseUrl : ".")
          const out = {}
          for (const [k, v] of Object.entries(o.paths ?? {}).slice(0, 50))
            if (Array.isArray(v)) out[k] = v.filter((p) => typeof p === "string").map((p) => path.join(base, p)).filter((p) => !p.startsWith("..") && !path.isAbsolute(p))
          return out
        } catch {}
      }
      if (at === "." || at === path.dirname(at)) return {}
    }
  }

  /** The project's own files that this one imports, and theirs: what suggestions in TypeScript need. */
  function related(dir, rel, text) {
    const root = rootOf(dir)
    resolve(root, path.dirname(rel))
    const paths = aliases(root, rel)
    const candidates = (from, spec) => {
      if (/^\.\.?(\/|$)/.test(spec)) return [path.join(path.dirname(from), spec)]
      return Object.entries(paths).flatMap(([k, to]) => {
        const [head, tail] = k.split("*")
        if (tail === undefined) return spec === k ? to : []
        return spec.startsWith(head) && spec.endsWith(tail) ? to.map((p) => p.replace("*", spec.slice(head.length, spec.length - tail.length))) : []
      })
    }
    const seen = new Set([path.normalize(rel)])
    const files = []
    let bytes = 0
    const queue = [{ path: rel, text: text ?? read(root, rel, EDIT_MAX).data?.toString("utf8") ?? "" }]
    while (queue.length && files.length < RELATED.files && bytes < RELATED.bytes) {
      const file = queue.shift()
      for (const [, spec] of file.text.matchAll(IMPORTS)) {
        for (const base of candidates(file.path, spec)) {
          if (base.startsWith("..")) continue
          const bare = base.replace(/\.[mc]?jsx?$/, "")
          const found = [base, ...EXTS.map((e) => bare + e), ...EXTS.map((e) => path.join(base, `index${e}`))].find((p) => seen.has(p) || (EXTS.some((e) => p.endsWith(e)) && fs.statSync(path.join(root, p), { throwIfNoEntry: false })?.isFile()))
          if (!found || seen.has(found) || files.length >= RELATED.files) continue
          seen.add(found)
          try {
            const { data } = read(root, found, RELATED.file)
            if (!data) continue
            bytes += data.length
            const next = { path: found, text: redact(data.toString("utf8")) }
            files.push(next)
            queue.push(next)
          } catch {}
        }
      }
    }
    return { files, paths }
  }

  async function change(op, arg, text) {
    rootOf(arg.dir)
    let staged
    if (text !== undefined) {
      if (typeof text !== "string") throw new UserError("text is required")
      const data = Buffer.from(text, "utf8")
      if (data.length > EDIT_MAX) throw new UserError("Files over 2 MB can't be saved here", 413)
      staged = `${STAGING}/${randomUUID()}`
      await upload(workspace, staged, data)
    }
    const r = await shell(workspace, `${CLANK_FILES} ${op} ${sq(JSON.stringify({ ...arg, staged }))}`, { wait: 60_000 })
    let out
    try {
      out = JSON.parse(r.output.trim().split("\n").at(-1))
    } catch {
      throw new UserError(r.output.trim().slice(-500) || "The server's file tool didn't answer. Is clank's server up to date?", 502)
    }
    if (out.error) throw Object.assign(new UserError(String(out.error).slice(0, 500), out.code === "gone" ? 410 : ["changed", "exists"].includes(out.code) ? 409 : 400), { code: out.code })
    // A repo you trusted, whose opencode settings are others now: its new ones wait for your OK again.
    const touched = [arg.path, arg.from, arg.to].filter(Boolean).some((p) => isConfigPath(path.join(arg.dir, p)))
    if (touched) trust.render()
    return { version: out.version, trust: touched ? trust.check(arg.dir).needed : false }
  }

  const str = (v) => (typeof v === "string" ? v : "")
  return {
    tree,
    open,
    related,
    save: ({ dir, path: rel, version, text }) => change("save", { dir, path: str(rel), version: str(version) }, text ?? null),
    create: ({ dir, path: rel, text }) => change("create", { dir, path: str(rel) }, text ?? ""),
    mkdir: ({ dir, path: rel }) => change("mkdir", { dir, path: str(rel) }),
    move: ({ dir, from, to }) => change("move", { dir, from: str(from), to: str(to) }),
    remove: ({ dir, path: rel }) => change("remove", { dir, path: str(rel) }),
  }
}
