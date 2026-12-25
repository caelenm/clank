// Writes third-party-licenses.txt beside the page: the licence of every package in the bundle.
import fs from "node:fs"
import path from "node:path"
import type { Plugin } from "vite"

const found = new Map<string, string>() // shared by the page's build and its workers'

function note(id: string) {
  const file = id.replace(/^\0/, "").split("?")[0]
  const at = file.replaceAll("\\", "/").lastIndexOf("/node_modules/")
  if (at < 0) return
  const name = /^(@[^/]+\/[^/]+|[^/]+)/.exec(file.replaceAll("\\", "/").slice(at + 14))![0]
  const dir = path.join(file.slice(0, at), "node_modules", name)
  if (found.has(name) || !fs.existsSync(path.join(dir, "package.json"))) return
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as { version: string; license?: string }
  const text = fs.readdirSync(dir).filter((f) => /^(licen[cs]e|notice|thirdpartynotice)/i.test(f)).sort()
  found.set(name, `${name} ${pkg.version} (${pkg.license ?? "see below"})\n\n${text.map((f) => fs.readFileSync(path.join(dir, f), "utf8").trim()).join("\n\n")}`)
}

export const licenses = (write = true): Plugin => ({
  name: "clank-licenses",
  generateBundle() {
    for (const id of this.getModuleIds()) note(id)
    if (write) this.emitFile({ type: "asset", fileName: "third-party-licenses.txt", source: [...found].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, t]) => t).join(`\n\n${"-".repeat(80)}\n\n`) + "\n" })
  },
})
