#!/usr/bin/env node
// clank-files: saves, creates, renames and deletes files for the side panel's editor. It runs in the
// agent's container, like git does (gateway/editor.mjs calls it): the gateway only ever reads the
// workspace, and what you save can't land outside the sandbox, whatever links the agent makes.
//
//   clank-files save   '{"dir":"/workspace/owner/repo","path":"src/a.ts","version":"<sha256>","staged":"/tmp/…"}'
//   clank-files create '{"dir":"…","path":"src/new.ts","staged":"/tmp/…"}'
//   clank-files mkdir  '{"dir":"…","path":"src/new"}'
//   clank-files move   '{"dir":"…","from":"src/a.ts","to":"src/b.ts"}'
//   clank-files remove '{"dir":"…","path":"src/a.ts"}'
//   clank-files empty  '{"dir":"…","path":"src"}'            what is in it, not the folder
//
// Each prints one line of JSON last. `version` is the hash of the file as it was opened: if it is
// another one by now, nothing is written.
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { fileURLToPath } from "node:url"

export class Refused extends Error {
  constructor(message, code) {
    super(message)
    this.code = code
  }
}

const inside = (root, p) => p === root || p.startsWith(root + path.sep)
const versionOf = (buf) => crypto.createHash("sha256").update(buf).digest("hex")
const lstat = (p) => fs.lstatSync(p, { throwIfNoEntry: false })

/** The session's folder and a path in it, or a refusal. Links are followed; what they lead to must be in the folder too. */
export function locate(dir, rel, workspace = "/workspace") {
  if (typeof dir !== "string" || !path.isAbsolute(dir)) throw new Refused("dir must be an absolute path")
  if (typeof rel !== "string" || !rel || rel.includes("\0") || path.isAbsolute(rel)) throw new Refused("Pick a file in this folder")
  const parts = rel.split(/[\\/]/)
  if (parts.some((p) => !p || p === "." || p === "..")) throw new Refused("Pick a file in this folder")
  let root
  try {
    root = fs.realpathSync(dir)
  } catch {
    throw new Refused("This folder isn't there any more", "gone")
  }
  if (!inside(fs.realpathSync(workspace), root)) throw new Refused("Not a workspace folder")
  // The nearest folder that exists, followed to where it really is.
  let parent = path.join(root, ...parts.slice(0, -1))
  const missing = []
  while (!lstat(parent)) {
    missing.unshift(path.basename(parent))
    parent = path.dirname(parent)
  }
  let real
  try {
    real = fs.realpathSync(parent)
  } catch {
    throw new Refused("That folder is a link to nowhere")
  }
  const target = path.join(real, ...missing, parts.at(-1))
  if (!inside(root, real)) throw new Refused("That leads out of this folder")
  if (path.relative(root, target).split(path.sep).some((p) => p.toLowerCase() === ".git")) throw new Refused("Git's own files can't be changed here")
  return { root, target, exists: Boolean(lstat(target)) }
}

function followed({ root, target }) {
  const real = fs.realpathSync(target)
  if (!inside(root, real)) throw new Refused("That links to a file outside this folder")
  if (path.relative(root, real).split(path.sep).some((p) => p.toLowerCase() === ".git")) throw new Refused("Git's own files can't be changed here")
  return real
}

const OPS = {
  save({ dir, path: rel, version, staged }, workspace) {
    const at = locate(dir, rel, workspace)
    if (!at.exists) throw new Refused("This file was deleted or moved since you opened it", "gone")
    const file = followed(at)
    const stat = fs.statSync(file)
    if (!stat.isFile()) throw new Refused("Not a file")
    if (typeof version !== "string" || versionOf(fs.readFileSync(file)) !== version) throw new Refused("This file changed since you opened it", "changed")
    const data = fs.readFileSync(staged)
    // Written beside it and moved over it, so a reader (a dev server, the agent) never sees half a file.
    const tmp = path.join(path.dirname(file), `.${path.basename(file).slice(0, 100)}.${crypto.randomBytes(4).toString("hex")}.clank-tmp`)
    try {
      fs.writeFileSync(tmp, data, { flag: "wx", mode: stat.mode & 0o777 })
      fs.chmodSync(tmp, stat.mode & 0o777)
      fs.renameSync(tmp, file)
    } catch (e) {
      fs.rmSync(tmp, { force: true })
      throw e
    }
    return { version: versionOf(data) }
  },
  create({ dir, path: rel, staged }, workspace) {
    const at = locate(dir, rel, workspace)
    if (at.exists) throw new Refused("There is already a file with that name", "exists")
    fs.mkdirSync(path.dirname(at.target), { recursive: true })
    const data = staged ? fs.readFileSync(staged) : Buffer.alloc(0)
    fs.writeFileSync(at.target, data, { flag: "wx" })
    return { version: versionOf(data) }
  },
  mkdir({ dir, path: rel }, workspace) {
    const at = locate(dir, rel, workspace)
    if (at.exists) throw new Refused("There is already something with that name", "exists")
    fs.mkdirSync(at.target, { recursive: true })
    return {}
  },
  move({ dir, from, to }, workspace) {
    const a = locate(dir, from, workspace)
    if (!a.exists) throw new Refused("This file was deleted or moved", "gone")
    const b = locate(dir, to, workspace)
    // On a disk that ignores case, "a.ts" to "A.ts" finds itself there.
    const same = b.exists && a.target.toLowerCase() === b.target.toLowerCase() && fs.realpathSync(a.target) === fs.realpathSync(b.target)
    if (b.exists && !same) throw new Refused("There is already something with that name", "exists")
    if (inside(a.target, b.target) && !same) throw new Refused("A folder can't be moved into itself")
    fs.mkdirSync(path.dirname(b.target), { recursive: true })
    fs.renameSync(a.target, b.target)
    return {}
  },
  /** What is in a folder; the folder itself stays. */
  empty({ dir, path: rel }, workspace) {
    const at = locate(dir, rel, workspace)
    if (!at.exists) throw new Refused("This folder was already deleted", "gone")
    if (!lstat(at.target).isDirectory()) throw new Refused("Not a folder")
    for (const name of fs.readdirSync(at.target)) fs.rmSync(path.join(at.target, name), { recursive: true, force: true })
    return {}
  },
  remove({ dir, path: rel }, workspace) {
    const at = locate(dir, rel, workspace)
    if (!at.exists) throw new Refused("This file was already deleted", "gone")
    // A link goes, not what it leads to; the same for links in a folder.
    fs.rmSync(at.target, { recursive: true })
    return {}
  },
}

const WHY = {
  EROFS: "This folder is shared with clank read-only, so nothing in it can be changed. You can allow writing in Settings → Folders.",
  EACCES: "clank isn't allowed to change this file",
  EPERM: "clank isn't allowed to change this file",
  ENOSPC: "The disk is full",
  EEXIST: "There is already something with that name",
}

/** Runs one operation; what went wrong comes back as { error, code }. */
export function run(op, arg, workspace) {
  try {
    if (!Object.hasOwn(OPS, op)) throw new Refused(`usage: clank-files ${Object.keys(OPS).join("|")} <json>`)
    return { ok: true, ...OPS[op](arg, workspace) }
  } catch (e) {
    return { error: e instanceof Refused ? e.message : (WHY[e.code] ?? e.message), code: e.code === "EEXIST" ? "exists" : e.code }
  } finally {
    if (arg?.staged) fs.rmSync(arg.staged, { force: true })
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let arg
  try {
    arg = JSON.parse(process.argv[3] ?? "")
  } catch {}
  console.log(JSON.stringify(arg && typeof arg === "object" ? run(process.argv[2], arg, process.env.CLANK_WORKSPACE) : { error: "The argument must be JSON" }))
}
