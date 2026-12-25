// "virtual:ts-libs": TypeScript's own type files (what a browser and today's JavaScript have), for
// suggestions in the editor. They come out of the installed package at build time, so nothing is
// fetched from anywhere when you use it. Comments go: they are more than half of it.
import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import type { Plugin } from "vite"

const ROOTS = ["lib.es2025.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts", "lib.dom.asynciterable.d.ts"]

function libFolder() {
  // The workspace's `typescript` is a thin package around the real one.
  let at = createRequire(import.meta.url).resolve("typescript")
  if (!fs.existsSync(path.join(path.dirname(at), ROOTS[0]))) at = createRequire(fs.realpathSync(at)).resolve("@typescript/old")
  return path.dirname(fs.realpathSync(at))
}

export function readLibs(dir = libFolder()) {
  const libs: Record<string, string> = {}
  const queue = [...ROOTS]
  while (queue.length) {
    const name = queue.pop()!
    if (libs[name] !== undefined) continue
    const file = path.join(dir, name)
    // Some were folded into others over the years, and stay named.
    const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : ""
    libs[name] = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\n\s*\n+/g, "\n")
    for (const [, ref] of text.matchAll(/<reference lib="([^"]+)"/g)) queue.push(`lib.${ref}.d.ts`)
  }
  return libs
}

export function tsLibs(): Plugin {
  const id = "virtual:ts-libs"
  return {
    name: "clank-ts-libs",
    resolveId: (source) => (source === id ? `\0${id}` : undefined),
    load: (source) => (source === `\0${id}` ? `export default JSON.parse(${JSON.stringify(JSON.stringify(readLibs()))})` : undefined),
  }
}
