// Storage, from the gateway's side: what is on clank's disk and may be deleted - the tools'
// caches (in ~/.cache and the few tools that keep theirs in the home folder), the packages the
// agent installed into the package volume, the packs clank-pack installed, the speech models clank
// downloaded, and, when `workspaceDir` is given, the git repos cloned into the workspace, the Code
// sessions' worktrees and the files in its shared, uploads and chat-files folders.
//
// Never /config (settings, sessions, memories, credentials), the workspace itself or anything in
// it that isn't one of those objects, and no id, however crafted, names them: an id is
// `kind:name`, looked up in a fresh listing, and every path is checked against its kind's root and
// the protected folders before anything is deleted.
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { CLANK_FILES } from "./editor.mjs"
import { sq } from "./server-api.mjs"
import { UserError } from "./settings.mjs"

/** kind:name - a slash, a dot-dot or an absolute path is never part of one. */
const ID_RE = /^[a-z]+:[a-z0-9][a-z0-9._-]{0,63}$/

/** Folders that hold user data (or the image), whatever the caller passes as protectedDirs. */
const USER_DATA = ["/workspace", "/config", "/opt/clank", "/opt/speech", "/opt/mise", "/opt/rust"]

/** The home folder holds the cache clank manages, but never the folder itself. */
const HOME = "/home/oc"

const CACHES = {
  uv: "Downloads for uv: Python packages and Python builds",
  pip: "Downloads for pip",
  npm: "Downloads for npm",
  bun: "Downloads for bun",
  mise: "mise's download cache",
  conda: "Downloads for micromamba",
  Tectonic: "Fonts and TeX packages for PDF builds",
  "ms-playwright": "Browsers downloaded for the Playwright tool",
  opencode: "opencode's own cache",
  fontconfig: "Font cache",
}

/** Tools that keep their downloads in the home folder rather than in ~/.cache. */
const HOME_CACHES = {
  ".npm": "npm's download cache",
  ".m2": "Maven's downloaded artifacts",
  ".gradle": "Gradle's caches and wrapper downloads",
  ".yarn": "Yarn's download cache",
  ".pnpm-store": "pnpm's package store",
  ".bun": "bun's install cache",
  ".nuget": "NuGet packages",
  ".cargo": "Cargo's registry and git checkouts",
  ".rustup": "Rust toolchains rustup downloaded",
  ".deno": "Deno's module cache",
}

/** The workspace's file folders, emptied (not removed) when deleted. */
const FILE_FOLDERS = {
  shared: ["shared", "Shared files: what you and the agent put in Files"],
  uploads: [".chats/uploads", "Files attached to chats"],
  chatfiles: [".chats/files", "Files the agent wrote in chats"],
}

const repoId = (rel) => `repo:${crypto.createHash("sha256").update(rel).digest("hex").slice(0, 16)}`
const worktreeId = (rel) => `worktree:${crypto.createHash("sha256").update(rel).digest("hex").slice(0, 16)}`
/** Code sessions' worktrees: <workspace>/.worktrees/<repo's path>/<name> (server-api.mjs). */
const WORKTREES = ".worktrees"

const LIBRARIES = {
  python: "Python packages the agent installed (pip --user)",
  npm: "npm packages installed globally",
  bun: "bun packages installed globally",
  uv: "uv tools and the Python builds it manages",
  cargo: "Cargo's registry and installed crates",
  go: "Go modules and installed commands",
  mamba: "micromamba environments and its package cache",
  gradle: "Gradle's caches and downloads",
  mise: "mise toolchains, from .tool-versions",
}

const inside = (p, dir) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep)

const real = (p) => {
  try {
    return fs.realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}

/** Bytes under a path, summing files and never following a symlink. */
export function sizeOf(p) {
  let total = 0
  const stack = [p]
  while (stack.length) {
    const cur = stack.pop()
    let st
    try {
      st = fs.lstatSync(cur)
    } catch {
      continue
    }
    if (st.isSymbolicLink()) continue
    if (st.isDirectory()) {
      let names = []
      try {
        names = fs.readdirSync(cur)
      } catch {
        continue
      }
      for (const n of names) stack.push(path.join(cur, n))
      continue
    }
    total += st.size
  }
  return total
}

/**
 * Deletes in the workspace, in the server's container (clank-files), like every write there: the gateway mounts the
 * workspace read-only. A folder that is gone already is as good as deleted.
 */
export const createEraser = ({ shell, workspace }) => async (op, target) => {
  const arg = { dir: workspace, path: path.relative(real(workspace), target).split(path.sep).join("/") }
  // A big repo takes a while.
  const r = await shell(workspace, `${CLANK_FILES} ${op} ${sq(JSON.stringify(arg))}`, { wait: 600_000 })
  let out
  try {
    out = JSON.parse(r.output.trim().split("\n").at(-1))
  } catch {}
  if (!out?.ok && out?.code !== "gone") throw new UserError(out?.error ?? "The server's file tool didn't answer", 502)
}

const CLANK_STORE = "/usr/local/bin/clank-store"

/** What is on the volumes only the server has (server/clank-store.mjs): its list, and removing one thing of it. */
export function createStore({ shell, workspace }) {
  async function run(command) {
    const r = await shell(workspace, `${CLANK_STORE} ${command}`, { wait: 600_000 })
    let out
    try {
      out = JSON.parse(r.output.trim().split("\n").at(-1))
    } catch {}
    if (!out || out.error) throw new UserError(out?.error ?? "The server's storage tool didn't answer", 502)
    return out
  }
  return {
    // The agent's container answers: only kinds and names that could be real, and sizes that are numbers.
    list: async () =>
      ((await run("list")).objects ?? []).filter((o) => ["cache", "home", "library", "pack"].includes(o?.kind) && typeof o.name === "string" && /^[^/\\\0]{1,100}$/.test(o.name) && Number.isFinite(o.size) && o.size >= 0).slice(0, 2000),
    remove: (kind, name) => run(`remove ${sq(JSON.stringify({ kind, name }))}`),
  }
}

/**
 * @param cacheDir      where the tools keep their caches (XDG_CACHE_HOME), e.g. /home/oc/.cache
 * @param packagesDir   the package volume the agent installs into, e.g. /opt/packages
 * @param packsDir      clank-pack's packs, e.g. /opt/packages/packs
 * @param protectedDirs user data that must never be touched; added to the built-in list
 * @param models        () => [{ id, title, size, path }], the speech models that are downloaded
 * @param removePack    (id) => Promise, removes a pack the way clank-pack does (folder, shims, lock)
 * @param removeModel   (id) => Promise, removes a downloaded speech model
 * @param size          how to measure a folder, injectable for tests
 * @param workspaceDir  the workspace, e.g. /workspace: its git repos and file folders are listed too
 * @param homeDir       the agent's home folder, for the caches tools keep there (~/.npm, ~/.m2…)
 * @param store         { list, remove }: the caches, libraries and packs, when the gateway doesn't have their volumes
 * @param erase         async (op, path) => deletes in the workspace: "remove" a folder, or "empty" one that stays.
 *                      The gateway can only read the workspace, so this runs in the server (clank-files)
 * @param repoState     async (dirs) => { [dir]: { dirty, unpushed } }, from git in the server
 */
export function createStorage({
  cacheDir = "/home/oc/.cache",
  packagesDir = "/opt/packages",
  packsDir = path.join(packagesDir, "packs"),
  protectedDirs = [],
  models = () => [],
  removePack,
  removeModel,
  size = sizeOf,
  log = console,
  workspaceDir,
  homeDir,
  store,
  erase,
  repoState = async () => ({}),
} = {}) {
  const roots = { cache: real(cacheDir), library: real(packagesDir), pack: real(packsDir) }
  const never = [...new Set([...USER_DATA, ...protectedDirs].map(real))]
  const workspace = workspaceDir ? real(workspaceDir) : undefined
  const home = homeDir ? real(homeDir) : undefined
  // Folders inside the workspace that are never a repo object (chats live here).
  const notRepos = new Set([".chats", "shared", ".trash"])

  for (const [kind, root] of Object.entries(roots)) {
    const why =
      root === path.parse(root).root
        ? "it is the filesystem root"
        : inside(real(HOME), root)
          ? `it holds ${HOME}`
          : never.find((n) => inside(root, n) || inside(n, root))
    if (why) throw new Error(`Storage may not manage ${root} (${kind}): it holds user data (${why})`)
  }

  function readDir(dir) {
    try {
      return fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return []
    }
  }

  const outside = (p, root) => inside(p, root) && p !== root

  /** One object, or undefined when it is a link out of its folder or otherwise not clank's. */
  function entry(kind, name, full, detail) {
    const p = real(full)
    if (!outside(p, roots[kind])) return undefined
    return { id: `${kind}:${name}`, kind, name, detail, path: p, size: size(p) }
  }

  /** Git repos in the workspace: <name>/.git and <owner>/<name>/.git, as Settings lists them. */
  function repos() {
    if (!workspace) return []
    const found = []
    const isRepo = (dir) => {
      try {
        return fs.lstatSync(path.join(dir, ".git")).isDirectory() || fs.lstatSync(path.join(dir, ".git")).isFile()
      } catch {
        return false
      }
    }
    for (const d of readDir(workspace)) {
      if (!d.isDirectory() || d.isSymbolicLink() || notRepos.has(d.name) || d.name.startsWith(".")) continue
      const dir = path.join(workspace, d.name)
      if (isRepo(dir)) {
        found.push({ rel: d.name, dir })
        continue
      }
      for (const e of readDir(dir)) {
        if (!e.isDirectory() || e.isSymbolicLink() || e.name.startsWith(".")) continue
        const sub = path.join(dir, e.name)
        if (isRepo(sub)) found.push({ rel: `${d.name}/${e.name}`, dir: sub })
      }
    }
    return found
  }

  /** Each repo's session worktrees: a folder whose .git is a file (git's link back to the repo). */
  function worktrees() {
    if (!workspace) return []
    const found = []
    for (const r of repos()) {
      const dir = path.join(workspace, WORKTREES, r.rel)
      for (const e of readDir(dir)) {
        if (!e.isDirectory() || e.isSymbolicLink() || e.name.startsWith(".")) continue
        const wt = path.join(dir, e.name)
        try {
          if (fs.lstatSync(path.join(wt, ".git")).isFile()) found.push({ rel: `${r.rel}/${e.name}`, repo: r.rel, name: e.name, dir: wt })
        } catch {}
      }
    }
    return found
  }

  /** One thing on the server's volumes, in the same words as when the gateway measures itself; undefined for the rest. */
  function stored({ kind, name, size: bytes }) {
    const o = (id, shown, detail) => (ID_RE.test(id) ? { id, kind, name: shown, detail, size: bytes, stored: name } : undefined)
    if (kind === "cache") return o(`cache:${name}`, name, CACHES[name] ?? "A cache the agent's tools keep here")
    if (kind === "home") return Object.hasOwn(HOME_CACHES, name) ? o(`home:${name.slice(1)}`, `~/${name}`, HOME_CACHES[name]) : undefined
    if (kind === "library") return ["packs", "bin"].includes(name) ? undefined : o(`library:${name}`, name, LIBRARIES[name] ?? "Packages installed on the package volume")
    return o(`pack:${name}`, name, "Toolchain clank installed with clank-pack; install it again from Packs")
  }

  function objects(states = {}, kept = []) {
    const out = kept.map(stored).filter(Boolean)
    const add = (o) => o && out.push(o)
    for (const r of repos()) {
      const st = states[r.dir] ?? {}
      const flags = [st.dirty ? "uncommitted changes" : "", st.unpushed ? "commits not pushed" : ""].filter(Boolean)
      out.push({
        id: repoId(r.rel),
        kind: "repo",
        name: r.rel,
        detail: flags.length ? `Git repository, with ${flags.join(" and ")}: deleting loses them` : "Git repository: clone it again from Git",
        warn: flags.length > 0,
        path: r.dir,
        size: size(r.dir),
      })
    }
    for (const w of worktrees()) {
      const st = states[w.dir] ?? {}
      const flags = [st.dirty ? "uncommitted changes" : "", st.unpushed ? "commits not pushed" : ""].filter(Boolean)
      out.push({
        id: worktreeId(w.rel),
        kind: "worktree",
        name: `${w.repo} · ${w.name}`,
        detail: flags.length ? `A session's worktree, with ${flags.join(" and ")}: deleting loses them` : "A session's worktree: everything in it is committed and pushed",
        warn: flags.length > 0,
        path: w.dir,
        size: size(w.dir),
      })
    }
    if (workspace)
      for (const [name, [rel, detail]] of Object.entries(FILE_FOLDERS)) {
        const dir = path.join(workspace, rel)
        if (!readDir(dir).length) continue
        out.push({ id: `files:${name}`, kind: "files", name: rel, detail: `${detail}. The folder stays, emptied`, path: dir, size: size(dir) })
      }
    if (home && !store)
      for (const [name, detail] of Object.entries(HOME_CACHES)) {
        const p = path.join(home, name)
        let st
        try {
          st = fs.lstatSync(p)
        } catch {
          continue
        }
        if (st.isSymbolicLink() || !st.isDirectory()) continue
        out.push({ id: `home:${name.slice(1)}`, kind: "home", name: `~/${name}`, detail, path: p, size: size(p) })
      }
    if (!store) for (const d of readDir(roots.cache)) {
      if (d.isSymbolicLink()) continue
      add(entry("cache", d.name, path.join(roots.cache, d.name), CACHES[d.name] ?? "A cache the agent's tools keep here"))
    }
    if (!store) for (const d of readDir(roots.library)) {
      // packs and bin belong to clank-pack: its shims are not a library and packs list on their own.
      if (d.name === "packs" || d.name === "bin" || d.isSymbolicLink()) continue
      add(entry("library", d.name, path.join(roots.library, d.name), LIBRARIES[d.name] ?? "Packages installed on the package volume"))
    }
    if (!store) for (const d of readDir(roots.pack)) {
      if (d.isSymbolicLink() || !d.isDirectory()) continue
      add(entry("pack", d.name, path.join(roots.pack, d.name), "Toolchain clank installed with clank-pack; install it again from Packs"))
    }
    for (const m of models()) {
      if (!ID_RE.test(`model:${m.id}`)) continue
      out.push({ id: `model:${m.id}`, kind: "model", name: m.title ?? m.id, detail: "Speech model clank downloaded; download it again from Voice", path: m.path, size: m.size ?? size(m.path) })
    }
    return out.sort((a, b) => b.size - a.size || a.id.localeCompare(b.id))
  }

  /** Everything that makes removing one object safe. Throws before anything is deleted. */
  function check(o) {
    const bad = (why) => new UserError(`Not something clank may delete: ${o.id}${why ? ` (${why})` : ""}`)
    if (!ID_RE.test(o.id)) throw bad()
    // The server checks the folder itself; here it is only ever a name from its own list.
    if (o.stored !== undefined) {
      if (o.kind === "pack" && !removePack) throw bad("clank does not manage packs here")
      return
    }
    if (o.kind === "repo") {
      // One or two folders below the workspace, never the workspace, chats or anything outside.
      const p = real(o.path)
      const rel = workspace ? path.relative(workspace, p) : ""
      const parts = rel.split(path.sep)
      if (!workspace || !rel || rel.startsWith("..") || path.isAbsolute(rel) || parts.length > 2 || notRepos.has(parts[0]) || parts.some((x) => x.startsWith(".")))
        throw bad("not a repo in the workspace")
      if (!fs.existsSync(path.join(p, ".git"))) throw bad("not a git repo")
      for (const n of never) if (n !== workspace && (inside(p, n) || inside(n, p))) throw bad("that is user data")
      return
    }
    if (o.kind === "worktree") {
      // <workspace>/.worktrees/<one or two folders>/<name>, a worktree (its .git a file), nothing else.
      const p = real(o.path)
      const rel = workspace ? path.relative(path.join(workspace, WORKTREES), p) : ""
      const parts = rel.split(path.sep)
      if (!workspace || !rel || rel.startsWith("..") || path.isAbsolute(rel) || parts.length < 2 || parts.length > 3 || parts.some((x) => !x || x.startsWith(".")))
        throw bad("not a session worktree")
      let isLink = false
      try {
        isLink = fs.lstatSync(path.join(p, ".git")).isFile()
      } catch {}
      if (!isLink) throw bad("not a git worktree")
      return
    }
    if (o.kind === "files") {
      const allowed = workspace ? Object.values(FILE_FOLDERS).map(([rel]) => path.join(workspace, rel)) : []
      if (!allowed.includes(real(o.path))) throw bad()
      return
    }
    if (o.kind === "home") {
      const p = real(o.path)
      if (!home || path.dirname(p) !== home || !Object.hasOwn(HOME_CACHES, path.basename(p))) throw bad()
      return
    }
    if (o.kind === "model") {
      if (!removeModel) throw bad("clank does not manage speech models here")
      return
    }
    if (o.kind === "pack") {
      if (!removePack) throw bad("clank does not manage packs here")
      if (!outside(path.resolve(o.path), roots.pack)) throw bad()
      return
    }
    const root = roots[o.kind === "cache" ? "cache" : "library"]
    const p = real(o.path) // resolve again: a link swapped in since the listing is caught here
    if (!outside(p, root)) throw bad()
    for (const n of [...never, real(HOME)]) if (inside(p, n) || inside(n, p)) throw bad("that is user data")
  }

  /** Which repos have work that isn't pushed; nothing (no flags) when git can't be asked. */
  async function states() {
    const dirs = [...repos().map((r) => r.dir), ...worktrees().map((w) => w.dir)]
    if (!dirs.length) return {}
    try {
      return (await repoState(dirs)) ?? {}
    } catch (error) {
      log.warn?.(`storage: repo state: ${error.message}`)
      return {}
    }
  }

  /** Without it the rest is still worth showing: a server that is starting, or an older one. */
  const kept = async () => (store ? await store.list().catch((e) => (log.warn?.(`storage: ${e.message}`), [])) : [])

  async function view() {
    const found = objects(await states(), await kept())
    return { objects: found, total: found.reduce((t, o) => t + o.size, 0) }
  }

  async function remove({ ids = [], all = false } = {}) {
    const found = objects({}, await kept())
    if (!all) {
      const unknown = [...new Set(ids)].filter((id) => !found.some((o) => o.id === id))
      if (unknown.length) throw new UserError(`Not something clank may delete: ${unknown.join(", ")}`)
    }
    const wanted = (all ? found : found.filter((o) => ids.includes(o.id))).sort((a, b) => rank(a) - rank(b) || b.size - a.size)
    for (const o of wanted) check(o)

    const removed = []
    const queued = []
    const failed = []
    for (const o of wanted) {
      try {
        if (o.kind === "pack") {
          // clank-pack owns the folder, the shims and the lock, and runs it as a job.
          await removePack(o.id.slice("pack:".length))
          queued.push({ id: o.id, size: o.size })
        } else if (o.kind === "model") {
          await removeModel(o.id.slice("model:".length))
          removed.push({ id: o.id, size: o.size })
        } else if (o.stored !== undefined) {
          await store.remove(o.kind, o.stored)
          removed.push({ id: o.id, size: o.size })
        } else if (["files", "repo", "worktree"].includes(o.kind)) {
          if (!erase) throw new UserError("clank can't delete in the workspace here")
          // The file folders stay (the server and the Files page expect them); what is in them goes.
          await erase(o.kind === "files" ? "empty" : "remove", o.path)
          removed.push({ id: o.id, size: o.size })
        } else {
          fs.rmSync(o.path, { recursive: true, force: true })
          removed.push({ id: o.id, size: o.size })
        }
      } catch (error) {
        if (o.kind === "pack" || o.kind === "model") throw error
        failed.push({ id: o.id, error: error.message })
        log.warn?.(`storage: ${o.id}: ${error.message}`)
      }
    }
    return { ...(await view()), removed, queued, failed }
  }

  return { list: view, remove }
}

/** Packs and models go through their own machinery first, so a refusal leaves the rest alone; repos last. */
const rank = (o) => (o.kind === "pack" ? 0 : o.kind === "model" ? 1 : o.kind === "repo" ? 4 : o.kind === "worktree" ? 3 : 2)
