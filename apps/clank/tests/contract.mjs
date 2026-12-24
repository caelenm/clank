#!/usr/bin/env node
// Contract test: every opencode endpoint clank calls must exist, with that method, in the server's
// own OpenAPI document. Run it after moving to a new upstream release, so a rebase that breaks the
// UI or the gateway fails here instead of in the browser.
//
//   node apps/clank/tests/contract.mjs <opencode checkout> <openapi.json path or URL>
//
// What "clank calls" means:
//   - opencode.<group>.<method>(...) in the web UI
//   - api().<group>.<method>(...) in upstream's Solid data layer, which the UI runs
//   - "/api/..." paths the gateway requests directly
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const [upstream, spec] = process.argv.slice(2)
if (!upstream || !spec) {
  console.error("usage: contract.mjs <opencode checkout> <openapi.json path or URL>")
  process.exit(2)
}
const openapi = spec.startsWith("http") ? await (await fetch(spec)).json() : JSON.parse(fs.readFileSync(spec, "utf8"))

// "/api/session/{sessionID}/message" -> "/api/session/{}/message", so names don't matter.
const shape = (p) => p.replace(/\{[^}]+\}/g, "{}").replace(/\/\*$/, "/{}")
const available = new Set(
  Object.entries(openapi.paths).flatMap(([p, ops]) => Object.keys(ops).map((m) => `${m.toUpperCase()} ${shape(p)}`)),
)

// ---- the generated client: method chain -> HTTP method and path
const clientSource = fs.readFileSync(path.join(upstream, "packages/client/src/promise/generated/client.ts"), "utf8").split("\n")
const chains = new Map()
const stack = []
let inClient = false
for (let i = 0; i < clientSource.length; i++) {
  const line = clientSource[i]
  if (/^ {2}const client = \{$/.test(line)) {
    inClient = true
    continue
  }
  if (!inClient) continue
  if (/^ {2}\}/.test(line)) break
  const m = /^( +)(\w+): (\{|\()/.exec(line)
  if (!m) continue
  const level = (m[1].length - 4) / 2
  stack.length = level
  stack[level] = m[2]
  if (m[3] === "{") continue
  const window = clientSource.slice(i, i + 12).join("\n")
  const method = /method: "(\w+)"/.exec(window)?.[1]
  const p = /path: `([^`]+)`/.exec(window)?.[1]
  if (method && p) chains.set(stack.join("."), `${method} ${shape(p.replace(/\$\{[^}]+\}/g, "{x}"))}`)
}
if (chains.size < 50) {
  console.error(`could only read ${chains.size} client methods; did the generated client's layout change?`)
  process.exit(2)
}

// ---- what clank calls
const calls = new Map() // "METHOD /path" -> Set(where)
const add = (endpoint, where) => calls.set(endpoint, (calls.get(endpoint) ?? new Set()).add(where))
const walk = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.name === "node_modules" || e.name === "dist" ? [] : e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)],
  )
const unknown = []
const fromChains = (file, re) => {
  const text = fs.readFileSync(file, "utf8")
  for (const m of text.matchAll(re)) {
    const chain = m[1].replace(/\s+/g, "").replace(/^\./, "")
    const endpoint = chains.get(chain)
    if (endpoint) add(endpoint, `${path.relative(path.join(here, ".."), file)}: ${chain}`)
    else unknown.push(`${path.basename(file)}: ${chain}`)
  }
}
for (const file of walk(path.join(here, "../web/src")).filter((f) => /\.tsx?$/.test(f) && !f.endsWith(".test.ts")))
  fromChains(file, /\bopencode\s*((?:\.\s*\w+)+)\s*\(/g)
fromChains(path.join(upstream, "packages/client/src/solid/data.ts"), /\bapi\(\)\s*((?:\.\s*\w+)+)\s*\(/g)

for (const file of walk(path.join(here, "../gateway")).filter((f) => f.endsWith(".mjs"))) {
  const text = fs.readFileSync(file, "utf8")
  for (const m of text.matchAll(/(?:json|request)\(\s*"(GET|POST|PUT|PATCH|DELETE)",\s*[`"](\/api\/[^`"]*)[`"]/g))
    add(`${m[1]} ${shape(m[2].replace(/\$\{[^}]+\}/g, "{x}").split("?")[0])}`, `gateway/${path.basename(file)}`)
  // A request made by hand: a GET, or what the comment at the end of its line says.
  for (const m of text.matchAll(/new URL\("(\/api\/[^"?]+)[^\n]*?(?:\/\/ (POST|PUT|PATCH|DELETE))?$/gm)) add(`${m[2] ?? "GET"} ${m[1]}`, `gateway/${path.basename(file)}`)
}

// ---- compare
const missing = [...calls].filter(([endpoint]) => !available.has(endpoint))
console.log(`${calls.size} endpoints used by clank, ${available.size} offered by the server`)
for (const [endpoint, where] of missing) console.log(`  MISSING  ${endpoint}  (${[...where].slice(0, 3).join("; ")})`)
// A chain the client doesn't know is a rename upstream (or a typo here).
const unknownHere = unknown.filter((u) => !u.startsWith("data.ts"))
for (const u of unknownHere) console.log(`  UNKNOWN  ${u}`)
if (missing.length || unknownHere.length) process.exit(1)
console.log("All endpoints clank uses exist in the server's OpenAPI document.")
