// Unit tests for Settings → Internet & sandbox → Storage.
//
// The promise under test: the Storage section only ever lists and deletes caches and the
// downloads clank made itself (packs, libraries the agent installed, speech models). The user's
// data - repos and shared files in the workspace, settings, sessions, memories, credentials in
// config - is never an object, and no id, however crafted, can reach it.
//   node --test apps/clank/tests/storage.test.mjs
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createEraser, createStorage, createStore, sizeOf } from "../gateway/storage.mjs"
import * as clankStore from "../server/clank-store.mjs"
import { run } from "../server/clank-files.mjs"

const MB = 1024 * 1024

/** Writes a tree of files. Sparse ones (fs.truncate) keep the test quick at any size. */
function makeTree(base, files) {
  for (const [rel, bytes] of Object.entries(files)) {
    const p = path.join(base, rel)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, "")
    fs.truncateSync(p, bytes)
  }
}

/** A fake clank container: its cache, its package volume, its packs - and the user's data. */
function fakeContainer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-storage-"))
  const cacheDir = path.join(dir, "home", ".cache")
  const packagesDir = path.join(dir, "opt", "packages")
  const packsDir = path.join(packagesDir, "packs")
  const workspace = path.join(dir, "workspace")
  const config = path.join(dir, "config")
  makeTree(cacheDir, { "uv/objects/a": 300 * MB, "uv/objects/b": 200 * MB, "pip/http/x": 50 * MB })
  makeTree(packagesDir, {
    "python/lib/python3/site-packages/big.h5": 400 * MB,
    "bin/pip": 2048, // clank-pack's shims: not a library, and not storage
    "packs/android/36.1.0-1/cmdline-tools.zip": 900 * MB,
    "packs/chromium/153/chrome": 100 * MB,
  })
  makeTree(workspace, { "repo/.git/objects/pack/big.pack": 700 * MB, "repo/src/main.rs": 4096, ".chats/files/report.pdf": 2 * MB })
  makeTree(config, { "state/sessions.json": 30 * MB, "secrets/git-credentials": 1024, "state/memory/memories.md": 2048 })
  const calls = { packs: [], models: [] }
  const storage = createStorage({
    cacheDir,
    packagesDir,
    packsDir,
    protectedDirs: [workspace, config],
    models: () => [],
    // clank-pack uninstall removes the pack's folder, its shims and its lock entry.
    removePack: async (id) => {
      calls.packs.push(id)
      fs.rmSync(path.join(packsDir, id), { recursive: true, force: true })
    },
    removeModel: async (id) => void calls.models.push(id),
  })
  return { dir, cacheDir, packagesDir, packsDir, workspace, config, storage, calls }
}

const idsOf = (list) => list.objects.map((o) => o.id).sort()
const byId = (list) => Object.fromEntries(list.objects.map((o) => [o.id, o]))

test("lists caches, libraries and packs with their real sizes, biggest first", async () => {
  const c = fakeContainer()
  const list = (await c.storage.list())
  const by = byId(list)

  assert.equal(by["cache:uv"].size, 500 * MB, "nested files are summed")
  assert.equal(by["cache:pip"].size, 50 * MB)
  assert.equal(by["library:python"].size, 400 * MB)
  assert.equal(by["pack:android"].size, 900 * MB)
  assert.equal(by["pack:chromium"].size, 100 * MB)
  assert.ok(!by["library:bin"], "clank-pack's shims are not a library")

  assert.deepEqual(
    list.objects.map((o) => o.size),
    [...list.objects.map((o) => o.size)].sort((a, b) => b - a),
    "sorted by size, so the UI can show the top few",
  )
  assert.equal(list.total, 1950 * MB)
  assert.deepEqual(
    list.objects.map((o) => o.kind).sort(),
    ["cache", "cache", "library", "pack", "pack"],
  )
  for (const o of list.objects) {
    assert.match(o.id, /^[a-z]+:[a-z0-9][a-z0-9._-]*$/i)
    assert.ok(o.name && o.detail, "every object says what it is")
  }
})

test("the user's data is never listed", async () => {
  const c = fakeContainer()
  const list = (await c.storage.list())
  for (const o of list.objects) {
    assert.ok(o.path.startsWith(c.cacheDir) || o.path.startsWith(c.packagesDir), `${o.id} sits outside clank's own folders`)
    assert.ok(!o.path.includes(c.workspace), `${o.id} points into the workspace`)
    assert.ok(!o.path.includes(c.config), `${o.id} points into config`)
  }
  const names = list.objects.map((o) => o.name.toLowerCase()).join(" ")
  assert.ok(!/workspace|repo|session|credential|memor|report/.test(names), `nothing user-owned appears: ${names}`)
})

test("a crafted id deletes nothing", async () => {
  const c = fakeContainer()
  const crafted = [
    "../../workspace/repo", // traversal through the cache
    "cache:../workspace/repo",
    "cache:../../config",
    "pack:../config",
    "/workspace/repo", // an absolute path is not an id
    "workspace:repo", // a kind storage does not have
    "library:..",
    "cache:",
    "pack:",
    "cache:uv/../../../config", // a slash is never part of a name
  ]
  for (const id of crafted) {
    await assert.rejects(() => c.storage.remove({ ids: [id] }), /not something clank may delete|unknown/i, id)
  }
  assert.ok(fs.existsSync(path.join(c.workspace, "repo/src/main.rs")), "the repo is untouched")
  assert.ok(fs.existsSync(path.join(c.config, "secrets/git-credentials")), "the credentials are untouched")
  assert.ok(fs.existsSync(path.join(c.cacheDir, "uv")), "and nothing was deleted along the way")
})

test("deletes only what was selected", async () => {
  const c = fakeContainer()
  const res = await c.storage.remove({ ids: ["cache:pip", "cache:uv"] })
  assert.deepEqual(res.removed.map((o) => o.id).sort(), ["cache:pip", "cache:uv"])
  assert.equal(res.removed.reduce((t, o) => t + o.size, 0), 550 * MB)
  assert.ok(!fs.existsSync(path.join(c.cacheDir, "uv")))
  assert.ok(!fs.existsSync(path.join(c.cacheDir, "pip")))
  assert.ok(fs.existsSync(path.join(c.packagesDir, "python")), "the rest is still there")
  assert.deepEqual(idsOf((await c.storage.list())), ["library:python", "pack:android", "pack:chromium"])
  assert.ok(fs.existsSync(path.join(c.workspace, "repo/src/main.rs")))
})

test("delete all empties clank's own folders and leaves user data alone", async () => {
  const c = fakeContainer()
  const before = (await c.storage.list()).total
  const res = await c.storage.remove({ all: true })
  assert.equal(res.removed.length + res.queued.length, 5)
  assert.equal(res.removed.reduce((t, o) => t + o.size, 0) + res.queued.reduce((t, o) => t + o.size, 0), before)
  assert.deepEqual((await c.storage.list()).objects, [])
  for (const p of [path.join(c.workspace, "repo/src/main.rs"), path.join(c.workspace, ".chats/files/report.pdf"), path.join(c.config, "state/sessions.json"), path.join(c.config, "secrets/git-credentials")]) {
    assert.ok(fs.existsSync(p), `${p} survived`)
  }
  assert.ok(fs.existsSync(path.join(c.workspace, "repo/.git/objects/pack/big.pack")))
})

test("a symlink out of the cache is neither listed nor followed", async () => {
  const c = fakeContainer()
  fs.symlinkSync(c.workspace, path.join(c.cacheDir, "sneaky"))
  fs.symlinkSync(path.join(c.workspace, "repo/.git"), path.join(c.packagesDir, "python", "link"))
  const list = (await c.storage.list())
  assert.ok(!idsOf(list).includes("cache:sneaky"))
  const py = byId(list)["library:python"]
  assert.equal(py.size, 400 * MB, "the walk does not follow the link into the workspace")
  const res = await c.storage.remove({ all: true })
  assert.ok(!res.removed.some((o) => o.id === "cache:sneaky"))
  assert.ok(fs.existsSync(path.join(c.cacheDir, "sneaky")), "the link itself stays; it is not clank's to delete")
  assert.ok(fs.existsSync(path.join(c.workspace, "repo/.git/objects/pack/big.pack")), "its target is untouched")
})

test("packs are removed through clank-pack, so the shims and the lock go too", async () => {
  const c = fakeContainer()
  const res = await c.storage.remove({ ids: ["pack:android"] })
  assert.deepEqual(c.calls.packs, ["android"], "one uninstall call, by pack id")
  assert.deepEqual(res.queued.map((o) => o.id), ["pack:android"], "reported as running, not as freed bytes yet")
  assert.deepEqual(res.removed, [])
})

test("a pack uninstall that fails stops before deleting anything else", async () => {
  const c = fakeContainer()
  const failing = createStorage({
    cacheDir: c.cacheDir,
    packagesDir: c.packagesDir,
    packsDir: c.packsDir,
    protectedDirs: [c.workspace, c.config],
    removePack: async () => {
      throw new Error("Busy: install android-emulator is still running")
    },
  })
  await assert.rejects(() => failing.remove({ all: true }), /Busy/)
  assert.ok(fs.existsSync(path.join(c.cacheDir, "uv")), "nothing was deleted after the failure")
  assert.ok(fs.existsSync(path.join(c.packagesDir, "python")))
})

test("speech models are listed once downloaded, and removed by their own path", async () => {
  const c = fakeContainer()
  const modelDir = path.join(c.dir, "speech")
  makeTree(modelDir, { "kokoro-82m/model.onnx": 300 * MB, "partial.partial/x": 10 * MB })
  const storage = createStorage({
    cacheDir: c.cacheDir,
    packagesDir: c.packagesDir,
    packsDir: c.packsDir,
    protectedDirs: [c.workspace, c.config],
    models: () => [
      { id: "kokoro-82m", title: "Kokoro 82M", size: 300 * MB, path: path.join(modelDir, "kokoro-82m") },
      { id: "whisper-base", title: "Whisper base", size: 150 * MB, path: path.join(modelDir, "whisper-base") },
    ],
    removeModel: async (id) => fs.rmSync(path.join(modelDir, id), { recursive: true, force: true }),
  })
  const list = (await storage.list())
  const model = byId(list)["model:kokoro-82m"]
  assert.equal(model.size, 300 * MB)
  assert.equal(model.kind, "model")
  const res = await storage.remove({ ids: ["model:kokoro-82m"] })
  assert.deepEqual(res.removed.map((o) => o.id), ["model:kokoro-82m"])
  assert.ok(!fs.existsSync(path.join(modelDir, "kokoro-82m")))
  assert.ok(fs.existsSync(path.join(c.cacheDir, "uv")), "other kinds are untouched")
})

test("the constructor refuses a root that overlaps user data", async () => {
  const c = fakeContainer()
  const opts = { cacheDir: c.cacheDir, packagesDir: c.packagesDir, packsDir: c.packsDir, protectedDirs: [c.workspace, c.config], removePack: async () => {} }
  assert.throws(() => createStorage({ ...opts, cacheDir: "/" }), /user data/i)
  assert.throws(() => createStorage({ ...opts, cacheDir: c.workspace }), /user data/i)
  assert.throws(() => createStorage({ ...opts, packagesDir: path.join(c.config, "data") }), /user data/i)
  assert.throws(() => createStorage({ ...opts, packsDir: c.workspace }), /user data/i)
  // The folders that hold user data are always protected, whatever the caller passes.
  assert.throws(() => createStorage({ ...opts, protectedDirs: [], cacheDir: "/workspace/.cache" }), /user data/i)
  assert.throws(() => createStorage({ ...opts, protectedDirs: [], packagesDir: "/config/packages" }), /user data/i)
  // The home folder keeps the cache clank manages, but never becomes a root itself.
  assert.throws(() => createStorage({ ...opts, cacheDir: "/home/oc" }), /user data/i)
  assert.throws(() => createStorage({ ...opts, cacheDir: "/home" }), /user data/i)
  assert.doesNotThrow(() => createStorage({ ...opts, cacheDir: "/home/oc/.cache" }), "the cache inside the home folder is the point")
})

test("deleting one object never removes the folder it lives in", async () => {
  const c = fakeContainer()
  // Every object is a direct child; the roots must survive their last child going away.
  await c.storage.remove({ all: true })
  assert.ok(fs.existsSync(c.cacheDir), "the cache folder itself stays")
  assert.ok(fs.existsSync(c.packagesDir), "the package volume itself stays")
})

test("sizeOf counts nested files and skips symlinks", async () => {
  const c = fakeContainer()
  assert.equal(sizeOf(path.join(c.cacheDir, "uv")), 500 * MB)
  fs.symlinkSync(path.join(c.workspace), path.join(c.cacheDir, "uv", "link"))
  assert.equal(sizeOf(path.join(c.cacheDir, "uv")), 500 * MB, "no double counting through links")
  assert.equal(sizeOf(path.join(c.cacheDir, "missing")), 0)
})

/** The server's shell, for the one command deleting uses: the real clank-files, on this workspace. */
const serverShell = (workspace, asked = []) => async (cwd, command) => {
  const [, op, json] = /^\/usr\/local\/bin\/clank-files (\w+) '([^]*)'$/.exec(command)
  asked.push([op, JSON.parse(json).path])
  return { exit: 0, output: `${JSON.stringify(run(op, JSON.parse(json), workspace))}\n` }
}

/** The same container, with the workspace and home folder listed too (Settings → Storage since 0.4.21). */
function fullContainer() {
  const c = fakeContainer()
  const home = path.dirname(c.cacheDir)
  makeTree(c.workspace, {
    "owner/tool/.git/HEAD": 100,
    "owner/tool/index.js": 3 * MB,
    "shared/notes.txt": 1 * MB,
    ".chats/uploads/photo.jpg": 4 * MB,
    "notarepo/readme.md": 10,
  })
  makeTree(home, { ".npm/_cacache/x": 20 * MB, ".m2/repository/y.jar": 5 * MB, ".ssh/id_ed25519": 400, ".bashrc": 100 })
  const asked = []
  const erased = []
  const storage = createStorage({
    erase: createEraser({ shell: serverShell(c.workspace, erased), workspace: c.workspace }),
    cacheDir: c.cacheDir,
    packagesDir: c.packagesDir,
    packsDir: c.packsDir,
    protectedDirs: [c.workspace, c.config],
    workspaceDir: c.workspace,
    homeDir: home,
    repoState: async (dirs) => {
      asked.push(...dirs)
      return { [path.join(c.workspace, "repo")]: { dirty: true, unpushed: false } }
    },
    removePack: async () => {},
    removeModel: async () => {},
  })
  return { ...c, home, storage, asked, erased }
}

test("repos, file folders and home caches are listed, each with what deleting it means", async () => {
  const c = fullContainer()
  const list = await c.storage.list()
  const names = Object.fromEntries(list.objects.map((o) => [o.name, o]))
  assert.equal(names.repo.kind, "repo")
  assert.equal(names["owner/tool"].kind, "repo")
  assert.ok(names.repo.warn && /uncommitted/.test(names.repo.detail), "a repo with unsaved work says so")
  assert.ok(!names["owner/tool"].warn)
  assert.deepEqual(c.asked.sort(), [path.join(c.workspace, "owner/tool"), path.join(c.workspace, "repo")])
  assert.equal(names.shared.kind, "files")
  assert.equal(names[".chats/uploads"].kind, "files")
  assert.equal(names[".chats/files"].kind, "files")
  assert.equal(names["~/.npm"].kind, "home")
  assert.equal(names["~/.m2"].kind, "home")
  assert.ok(!names.notarepo, "a folder without .git is not a repo")
  const all = list.objects.map((o) => o.path).join("\n")
  assert.ok(!all.includes(".ssh") && !all.includes(".bashrc"), "only known caches in the home folder")
  assert.ok(!all.includes(c.config), "config is never listed")
  for (const o of list.objects) assert.match(o.id, /^[a-z]+:[a-z0-9][a-z0-9._-]*$/)
})

test("delete all takes repos and files too, keeps the file folders, never config or the home folder", async () => {
  const c = fullContainer()
  const res = await c.storage.remove({ all: true })
  assert.deepEqual(res.failed, [])
  assert.ok(!fs.existsSync(path.join(c.workspace, "repo")))
  assert.ok(!fs.existsSync(path.join(c.workspace, "owner/tool")))
  assert.ok(fs.existsSync(path.join(c.workspace, "shared")) && !fs.readdirSync(path.join(c.workspace, "shared")).length, "shared is emptied, not removed")
  assert.ok(fs.existsSync(path.join(c.workspace, ".chats/uploads")))
  assert.ok(fs.existsSync(path.join(c.workspace, "notarepo/readme.md")), "what isn't an object stays")
  assert.ok(fs.existsSync(path.join(c.home, ".ssh/id_ed25519")) && fs.existsSync(path.join(c.home, ".bashrc")))
  assert.ok(fs.existsSync(path.join(c.config, "secrets/git-credentials")))
  assert.ok(!fs.existsSync(path.join(c.home, ".npm")))
})

test("crafted repo, files and home ids delete nothing", async () => {
  const c = fullContainer()
  for (const id of ["repo:../config", "repo:notarepo", "files:../../config", "files:secrets", "home:ssh", "home:..", "home:bashrc"])
    await assert.rejects(() => c.storage.remove({ ids: [id] }), /not something clank may delete/i, id)
  assert.ok(fs.existsSync(path.join(c.home, ".ssh/id_ed25519")))
  assert.ok(fs.existsSync(path.join(c.workspace, "repo/src/main.rs")))
})

test("the workspace is only deleted in by the server: the gateway's is read-only", async () => {
  const c = fullContainer()
  const list = (await c.storage.list()).objects
  const id = (name) => list.find((o) => o.name === name).id
  await c.storage.remove({ ids: [id("shared"), id("owner/tool")] })
  assert.deepEqual(c.erased.sort(), [["empty", "shared"], ["remove", "owner/tool"]])
  assert.deepEqual(fs.readdirSync(path.join(c.workspace, "shared")), [])
  assert.ok(!fs.existsSync(path.join(c.workspace, "owner/tool")))
})

test("what the server can't delete is said, and what is gone already counts as deleted", async () => {
  const c = fullContainer()
  const answer = (output) => createEraser({ shell: async () => ({ exit: 0, output }), workspace: c.workspace })("empty", path.join(c.workspace, "shared"))
  await assert.rejects(answer('{"error":"The disk is full","code":"ENOSPC"}\n'), /disk is full/)
  await assert.rejects(answer("bash: fork: retry: Resource temporarily unavailable\n"), /didn't answer/)
  await answer('{"error":"This folder was already deleted","code":"gone"}\n')
})

test("emptying a folder keeps it, and what a link in it leads to", () => {
  const { workspace } = fakeContainer()
  fs.mkdirSync(path.join(workspace, "shared/sub"), { recursive: true })
  fs.writeFileSync(path.join(workspace, "shared/sub/x"), "x")
  fs.symlinkSync(path.join(workspace, "repo"), path.join(workspace, "shared/link"))
  assert.equal(run("empty", { dir: workspace, path: "shared" }, workspace).ok, true)
  assert.deepEqual(fs.readdirSync(path.join(workspace, "shared")), [])
  assert.ok(fs.existsSync(path.join(workspace, "repo/src/main.rs")))
  for (const p of ["../config", "/etc", "", ".", "repo/.git"]) assert.ok(run("empty", { dir: workspace, path: p }, workspace).error, p)
  assert.equal(run("empty", { dir: workspace, path: "nothing" }, workspace).code, "gone")
  assert.match(run("empty", { dir: workspace, path: "repo/src/main.rs" }, workspace).error, /Not a folder/)
})

/** As on Linux, Windows and Mac: the gateway has the workspace only, and the server the home and package volumes. */
function splitContainer() {
  const c = fullContainer()
  const roots = { cache: c.cacheDir, home: c.home, library: c.packagesDir, pack: c.packsDir }
  const packs = []
  const shell = async (cwd, command) => {
    const [, op, json] = /^\/usr\/local\/bin\/clank-store (\w+)(?: '([^]*)')?$/.exec(command)
    let out
    try {
      out = op === "list" ? clankStore.list(roots) : clankStore.remove(JSON.parse(json), roots)
    } catch (e) {
      out = { error: e.message }
    }
    return { exit: 0, output: `${JSON.stringify(out)}\n` }
  }
  const none = path.join(c.dir, "not-mounted")
  const storage = createStorage({
    cacheDir: path.join(none, "cache"),
    packagesDir: path.join(none, "packages"),
    packsDir: path.join(none, "packages", "packs"),
    protectedDirs: [c.workspace, c.config],
    workspaceDir: c.workspace,
    homeDir: path.join(none, "home"),
    store: createStore({ shell, workspace: c.workspace }),
    erase: createEraser({ shell: serverShell(c.workspace), workspace: c.workspace }),
    repoState: async () => ({ [path.join(c.workspace, "repo")]: { dirty: true, unpushed: false } }),
    removePack: async (id) => void packs.push(id),
    log: {},
  })
  return { ...c, storage, packs, roots, shell }
}

test("without the volumes, the server's list gives the same objects as measuring them here", async () => {
  const c = splitContainer()
  const here = fullContainer()
  const brief = (l) => l.objects.map((o) => [o.id, o.name, o.detail, o.size]).sort()
  assert.deepEqual(brief(await c.storage.list()), brief(await here.storage.list()))
})

test("and deletes through it: caches and libraries there, packs with clank-pack, nothing else", async () => {
  const c = splitContainer()
  const r = await c.storage.remove({ ids: ["cache:uv", "library:python", "home:npm", "pack:chromium"] })
  assert.deepEqual([r.removed.map((o) => o.id).sort(), r.queued.map((o) => o.id), r.failed], [["cache:uv", "home:npm", "library:python"], ["pack:chromium"], []])
  assert.deepEqual([fs.existsSync(path.join(c.cacheDir, "uv")), fs.existsSync(path.join(c.cacheDir, "pip")), fs.existsSync(path.join(c.home, ".npm")), fs.existsSync(path.join(c.packsDir, "chromium"))], [false, true, false, true])
  assert.deepEqual(c.packs, ["chromium"])
  await assert.rejects(c.storage.remove({ ids: ["home:ssh"] }), /Not something clank may delete/)
  for (const bad of [{ kind: "home", name: ".ssh" }, { kind: "home", name: ".cache" }, { kind: "cache", name: ".." }, { kind: "cache", name: "a/b" }, { kind: "library", name: "bin" }, { kind: "pack", name: "chromium" }, { kind: "etc", name: "x" }, {}])
    assert.throws(() => clankStore.remove(bad, c.roots), undefined, JSON.stringify(bad))
  assert.ok(fs.existsSync(path.join(c.home, ".ssh/id_ed25519")))
})

test("the server's list is cleaned, and without an answer the rest still shows", async () => {
  const answer = (output) => createStore({ shell: async () => ({ exit: 0, output }), workspace: "/workspace" })
  assert.deepEqual(await answer(JSON.stringify({ objects: [{ kind: "cache", name: "uv", size: 1 }, { kind: "etc", name: "x", size: 1 }, { kind: "cache", name: "../x", size: 1 }, { kind: "cache", name: "y", size: "2" }, null] })).list(), [{ kind: "cache", name: "uv", size: 1 }])
  await assert.rejects(answer("bash: clank-store: command not found\n").list(), /didn't answer/)
})
