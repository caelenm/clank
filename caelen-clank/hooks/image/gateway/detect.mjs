// Project detection: what a repo seems to need that isn't installed (packs whose `detect` globs
// match), which language versions it pins (for mise), and how to fetch its dependencies ahead of
// time ("Prepare for offline"). The gateway reads the repo through its read-only /workspace mount.
import fs from "node:fs"
import path from "node:path"

const SKIP = new Set([".git", "node_modules", "target", "build", "dist", ".venv", "venv", "__pycache__", ".gradle", ".next", "vendor"])

/** Relative file paths, breadth-first, at most `limit` of them and `depth` folders down. */
export function listFiles(root, { depth = 4, limit = 5000 } = {}) {
  const out = []
  let level = [""]
  for (let d = 0; d <= depth && level.length && out.length < limit; d++) {
    const next = []
    for (const rel of level) {
      let entries = []
      try {
        entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true })
      } catch {
        continue
      }
      for (const e of entries) {
        const p = rel ? `${rel}/${e.name}` : e.name
        if (e.isDirectory()) {
          if (!SKIP.has(e.name)) next.push(p)
        } else if (e.isFile()) out.push(p)
        if (out.length >= limit) break
      }
    }
    level = next
  }
  return out
}

/** "build.gradle*" matches at the repo root; "**\/AndroidManifest.xml" at any depth. */
export function globToRegExp(glob) {
  const any = glob.startsWith("**/")
  const body = (any ? glob.slice(3) : glob)
    .split("")
    .map((c) => (c === "*" ? "[^/]*" : c === "?" ? "[^/]" : /[.+^${}()|[\]\\]/.test(c) ? `\\${c}` : c))
    .join("")
  return new RegExp(`^${any ? "(?:.*/)?" : ""}${body}$`)
}

function read(root, rel) {
  try {
    return fs.readFileSync(path.join(root, rel), "utf8").slice(0, 64 * 1024)
  } catch {
    return undefined
  }
}

/** Language versions the repo pins, from the files mise reads. */
export function pinnedVersions(root, files) {
  const out = []
  const has = new Set(files)
  const tv = has.has(".tool-versions") && read(root, ".tool-versions")
  if (tv)
    for (const line of tv.split("\n")) {
      const [tool, version] = line.replace(/#.*/, "").trim().split(/\s+/)
      if (tool && version) out.push({ tool, version, file: ".tool-versions" })
    }
  const simple = { ".nvmrc": "node", ".node-version": "node", ".python-version": "python", ".ruby-version": "ruby", ".java-version": "java" }
  for (const [file, tool] of Object.entries(simple)) {
    const v = has.has(file) && read(root, file)?.trim().split("\n")[0]
    if (v) out.push({ tool, version: v, file })
  }
  const rt = (has.has("rust-toolchain.toml") && read(root, "rust-toolchain.toml")) || (has.has("rust-toolchain") && read(root, "rust-toolchain"))
  if (rt) {
    const v = /channel\s*=\s*"([^"]+)"/.exec(rt)?.[1] ?? rt.trim().split("\n")[0]
    if (v) out.push({ tool: "rust", version: v, file: has.has("rust-toolchain.toml") ? "rust-toolchain.toml" : "rust-toolchain" })
  }
  const gomod = has.has("go.mod") && read(root, "go.mod")
  if (gomod) {
    const v = /^toolchain\s+go(\S+)/m.exec(gomod)?.[1] ?? /^go\s+(\d+\.\d+(?:\.\d+)?)/m.exec(gomod)?.[1]
    if (v) out.push({ tool: "go", version: v, file: "go.mod" })
  }
  for (const file of ["mise.toml", ".mise.toml"]) if (has.has(file)) out.push({ tool: "mise", version: "", file })
  return out
}

/** Commands that fetch a repo's dependencies, so later builds work with internet off. */
export function prepareCommands(files) {
  const has = new Set(files)
  const cmds = []
  if (has.has("uv.lock")) cmds.push("uv sync --frozen")
  else if (has.has("pyproject.toml") || has.has("requirements.txt")) cmds.push(has.has("requirements.txt") ? "uv venv -q --allow-existing && uv pip install -r requirements.txt" : "uv sync")
  if (has.has("package-lock.json")) cmds.push("npm ci --no-audit --no-fund")
  else if (has.has("pnpm-lock.yaml")) cmds.push("corepack pnpm install --frozen-lockfile")
  else if (has.has("yarn.lock")) cmds.push("corepack yarn install --immutable")
  else if (has.has("bun.lock") || has.has("bun.lockb")) cmds.push("bun install --frozen-lockfile")
  else if (has.has("package.json")) cmds.push("npm install --no-audit --no-fund")
  if (has.has("Cargo.toml")) cmds.push("cargo fetch")
  if (has.has("go.mod")) cmds.push("go mod download")
  if (has.has("gradlew")) cmds.push("./gradlew --no-daemon dependencies -q")
  else if (has.has("pom.xml")) cmds.push("mvn -q dependency:go-offline")
  return cmds
}

export function detectProject(root, catalog, installed) {
  const files = listFiles(root)
  const packs = []
  for (const m of catalog.values()) {
    const globs = m.detect ?? []
    const hit = globs.find((g) => {
      const re = globToRegExp(g)
      return files.some((f) => re.test(f))
    })
    if (hit) packs.push({ id: m.id, title: m.title ?? m.id, because: hit, installed: Boolean(installed[m.id]) })
  }
  return { packs, versions: pinnedVersions(root, files), prepare: prepareCommands(files) }
}
