#!/usr/bin/env node
// clank-store: what the tools keep on the home and package volumes, for Settings → Storage. Only the
// agent's container has those volumes (but on Umbrel, where the gateway has them too and measures itself).
//
//   clank-store list                                     { objects: [{ kind, name, size }] }
//   clank-store remove '{"kind":"cache","name":"uv"}'
//
// It says what is there and how big; which of it is offered, and in what words, is the gateway's
// (gateway/storage.mjs). A name is one folder below its kind's own, never a path or a link.
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const HOME = process.env.HOME ?? "/home/oc"
const PACKAGES = process.env.CLANK_PACKAGES ?? "/opt/packages"
export const ROOTS = { cache: process.env.XDG_CACHE_HOME ?? path.join(HOME, ".cache"), home: HOME, library: PACKAGES, pack: path.join(PACKAGES, "packs") }

const lstat = (p) => fs.lstatSync(p, { throwIfNoEntry: false })

/** Bytes under a path. Links aren't followed, and what can't be read counts as nothing. */
export function sizeOf(p) {
  let total = 0
  const stack = [p]
  while (stack.length) {
    const cur = stack.pop()
    const st = lstat(cur)
    if (!st || st.isSymbolicLink()) continue
    if (!st.isDirectory()) {
      total += st.size
      continue
    }
    try {
      for (const name of fs.readdirSync(cur)) stack.push(path.join(cur, name))
    } catch {}
  }
  return total
}

export function list(roots = ROOTS) {
  const objects = []
  for (const [kind, root] of Object.entries(roots)) {
    let entries = []
    try {
      entries = fs.readdirSync(root, { withFileTypes: true })
    } catch {}
    for (const e of entries) {
      // In the home folder only the hidden folders tools keep their downloads in; the gateway picks the ones it knows.
      if (e.isSymbolicLink() || (kind !== "cache" && !e.isDirectory()) || (kind === "home" && (!e.name.startsWith(".") || e.name === ".cache" || e.name === ".ssh"))) continue
      objects.push({ kind, name: e.name, size: sizeOf(path.join(root, e.name)) })
    }
  }
  return { objects }
}

export function remove({ kind, name } = {}, roots = ROOTS) {
  if (!Object.hasOwn(roots, kind) || typeof name !== "string" || !name || name === "." || name === ".." || /[/\\\0]/.test(name)) throw new Error("Not something clank keeps")
  // Packs go through clank-pack, which owns their commands and the lock; so does the folder those are in.
  if (kind === "pack" || (kind === "library" && ["packs", "bin"].includes(name))) throw new Error("Packs are removed in Settings → Packs")
  if (kind === "home" && (!name.startsWith(".") || [".cache", ".ssh"].includes(name))) throw new Error("Not something clank keeps")
  const target = path.join(roots[kind], name)
  const st = lstat(target)
  if (!st) return { ok: true }
  if (st.isSymbolicLink()) throw new Error("That is a link")
  fs.rmSync(target, { recursive: true, force: true })
  return { ok: true }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(process.argv[2] === "remove" ? remove(JSON.parse(process.argv[3] ?? "{}")) : list()))
  } catch (e) {
    console.log(JSON.stringify({ error: e.message }))
    process.exitCode = 1
  }
}
