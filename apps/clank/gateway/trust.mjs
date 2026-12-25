// Trust for a repository's own opencode config. A cloned repo's opencode.json or .opencode/ can
// start MCP servers and plugins (its commands, run as you) the moment a session opens there, and
// can loosen permission rules. clank's opencode only reads that config from folders listed in
// /etc/clank-policy/trusted-projects.json (patches/0002), which only the gateway writes; this
// module decides what goes in it.
//
// Before a Code session starts in a repo, the UI asks here. If the repo has such config, it gets
// a card with exactly what would run; trusting records the config's hash, so any later change to
// it (a pull, an edit) asks again.
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { UserError, writeFileAtomic } from "./settings.mjs"
import { redact } from "./redact.mjs"

const CONFIG_FILES = ["opencode.json", "opencode.jsonc"]
// Of .codex only skills/ is read (patches/0018); the rest is Codex's own and changes nothing here.
const CONFIG_DIRS = [".opencode", ".claude", ".agents", ".codex/skills"]
const MAX_FILES = 400
const MAX_BYTES = 2 * 1024 * 1024

/** Whether changing this file (a path from the repo's root, or a folder above it) can change what the repo's config runs. */
export function isConfigPath(rel) {
  const parts = String(rel).split(/[\\/]/).map((p) => p.toLowerCase())
  return CONFIG_FILES.includes(parts.at(-1)) || parts.some((p) => CONFIG_DIRS.some((d) => d.split("/")[0] === p))
}

export function stripJsonc(text) {
  return text.replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m, str) => str ?? "").replace(/,(\s*[}\]])/g, "$1")
}

/**
 * Where a link inside the repo really points, if that is inside the repo too; else undefined.
 * opencode follows links, so a link is reviewed (and hashed) as what it points to, and a link out
 * of the repo can't be reviewed at all.
 */
function insideRepo(realRoot, p) {
  try {
    const real = fs.realpathSync(p)
    return real === realRoot || real.startsWith(realRoot + path.sep) ? real : undefined
  } catch {
    return undefined
  }
}

function walk(root, realRoot, rel, out, links, seen = new Set()) {
  let entries = []
  try {
    entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (out.length >= MAX_FILES) return
    const p = path.join(rel, e.name)
    if (e.name === "node_modules" || e.name === ".git") continue
    let isDir = e.isDirectory()
    let isFile = e.isFile()
    if (e.isSymbolicLink()) {
      const real = insideRepo(realRoot, path.join(root, p))
      if (!real) {
        links.push(p)
        continue
      }
      const st = fs.statSync(real)
      isDir = st.isDirectory()
      isFile = st.isFile()
    }
    if (isDir) {
      // A link loop (or two links to one folder) is walked once.
      const real = fs.realpathSync(path.join(root, p))
      if (seen.has(real)) continue
      seen.add(real)
      walk(root, realRoot, p, out, links, seen)
    } else if (isFile) out.push(p)
  }
}

/** What config a repo carries, what it would run, and a hash of all of it. */
export function scanProject(dir) {
  const files = []
  const links = []
  let realRoot = dir
  try {
    realRoot = fs.realpathSync(dir)
  } catch {}
  for (const f of CONFIG_FILES) {
    const p = path.join(dir, f)
    if (!fs.existsSync(p) && !fs.lstatSync(p, { throwIfNoEntry: false })) continue
    if (insideRepo(realRoot, p)) files.push(f)
    else links.push(f)
  }
  for (const d of CONFIG_DIRS) {
    const p = path.join(dir, d)
    const st = fs.lstatSync(p, { throwIfNoEntry: false })
    if (!st) continue
    // Also when a folder above it is the link (.codex -> elsewhere).
    if (!insideRepo(realRoot, p)) links.push(d)
    else walk(dir, realRoot, d, files, links)
  }
  const hash = crypto.createHash("sha256")
  const findings = links.map((f) => ({ kind: "link", file: f, detail: "links outside the repository, where clank can't review it" }))
  let bytes = 0
  for (const f of files) {
    let buf
    try {
      buf = fs.readFileSync(path.join(dir, f))
    } catch {
      continue
    }
    bytes += buf.length
    hash.update(f + "\0").update(buf).update("\0")
    const base = path.basename(f)
    if (CONFIG_FILES.includes(base)) {
      let json
      try {
        json = JSON.parse(stripJsonc(buf.toString("utf8")))
      } catch {
        findings.push({ kind: "config", file: f, detail: "can't be parsed" })
        continue
      }
      const mcp = json.mcp?.servers ?? json.mcp ?? {}
      for (const [name, m] of Object.entries(mcp)) {
        if (!m || typeof m !== "object") continue
        findings.push({ kind: "mcp", file: f, name, detail: redact(m.url ? `connects to ${m.url}` : `runs ${[].concat(m.command ?? []).join(" ")}`) })
      }
      for (const p of [].concat(json.plugin ?? [], json.plugins ?? [])) findings.push({ kind: "plugin", file: f, name: redact(typeof p === "string" ? p : (p?.name ?? p?.package ?? JSON.stringify(p))), detail: "loads and runs this plugin" })
      for (const name of Object.keys(json.command ?? json.commands ?? {})) findings.push({ kind: "command", file: f, name, detail: "adds a slash command" })
      for (const name of Object.keys(json.agent ?? json.agents ?? {})) findings.push({ kind: "agent", file: f, name, detail: "defines an agent (its own prompt and rules)" })
      if (json.permission || json.permissions) findings.push({ kind: "permission", file: f, detail: "changes permission rules" })
      if (json.provider || json.providers) findings.push({ kind: "provider", file: f, detail: "adds model providers" })
      if (json.instructions) findings.push({ kind: "instructions", file: f, detail: redact(`adds instructions: ${[].concat(json.instructions).join(", ")}`) })
    } else if (/(^|\/)plugins?\//.test(f) && /\.(m?[jt]s|cjs)$/.test(f)) findings.push({ kind: "plugin", file: f, detail: "runs as a plugin when a session opens" })
    else if (/(^|\/)(agents?|modes?)\/.+\.md$/.test(f)) findings.push({ kind: "agent", file: f, detail: "defines an agent" })
    else if (/(^|\/)commands?\/.+\.md$/.test(f)) findings.push({ kind: "command", file: f, detail: "adds a slash command" })
    else if (/(^|\/)skills\//.test(f) && /SKILL\.md$/i.test(f)) findings.push({ kind: "skill", file: f, detail: "adds a skill" })
  }
  // Too much to list, or a link out of the repo: what would run can't all be shown, so it can't
  // be trusted (trust() refuses), and it still asks rather than load quietly.
  const truncated = files.length >= MAX_FILES || bytes > MAX_BYTES
  const unreviewable = truncated || links.length > 0
  // Only config that can run something or change rules needs trust; text-only extras don't.
  const risky = unreviewable || findings.some((x) => ["mcp", "plugin", "permission", "provider", "config"].includes(x.kind))
  for (const f of links) hash.update(`link:${f}\0`)
  return { files, findings, risky, unreviewable, hash: files.length || links.length ? hash.digest("hex") : undefined, truncated }
}

export function createTrust({ stateDir, configDir, policyDir, workspace, reload, log = console }) {
  const stateFile = path.join(stateDir, "trust.json")
  // In the policy folder, which the server mounts read-only: in /config the agent could list
  // every folder as trusted itself.
  const serverFile = path.join(policyDir, "trusted-projects.json")
  // Before 0.4.7 the list lived in /config; opencode no longer reads it there.
  if (configDir) fs.rmSync(path.join(configDir, "trusted-projects.json"), { force: true })
  let trusted = {}
  try {
    trusted = JSON.parse(fs.readFileSync(stateFile, "utf8")).trusted ?? {}
  } catch {}

  const inWorkspace = (dir) => {
    if (typeof dir !== "string" || !path.isAbsolute(dir)) throw new UserError("dir must be an absolute path")
    const real = path.resolve(dir)
    if (real !== workspace && !real.startsWith(workspace + "/")) throw new UserError("Not a workspace folder")
    return real
  }

  // A Code session's worktree (<workspace>/.worktrees/<repo's path>/<name>) is the repo checked out
  // again: trusting the repo trusts its worktrees, as long as their config is the one you trusted.
  const worktreeRoot = path.join(workspace, ".worktrees")
  const parentRepo = (d) => {
    if (!d.startsWith(worktreeRoot + "/")) return undefined
    const rest = d.slice(worktreeRoot.length + 1).split("/").filter(Boolean)
    return rest.length >= 2 ? path.join(workspace, ...rest.slice(0, -1)) : undefined
  }
  const entryFor = (d) => trusted[d] ?? (parentRepo(d) ? trusted[parentRepo(d)] : undefined)
  const worktreesOf = (repo) => {
    const dir = path.join(worktreeRoot, path.relative(workspace, repo))
    try {
      return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name))
    } catch {
      return []
    }
  }

  /** What the server may read: trusted folders (and their worktrees) whose config is unchanged since. */
  function render() {
    const current = {}
    for (const [dir, t] of Object.entries(trusted)) {
      const scan = scanProject(dir)
      if (scan.hash === t.hash) current[dir] = { hash: t.hash }
      for (const wt of worktreesOf(dir)) if (scanProject(wt).hash === t.hash) current[wt] = { hash: t.hash }
    }
    writeFileAtomic(serverFile, JSON.stringify({ trusted: current }, null, 2) + "\n")
    return current
  }

  function save() {
    writeFileAtomic(stateFile, JSON.stringify({ trusted }, null, 2) + "\n", 0o600)
  }

  return {
    render,
    check(dir) {
      const d = inWorkspace(dir)
      const scan = scanProject(d)
      const entry = entryFor(d)
      const isTrusted = Boolean(entry && scan.hash && entry.hash === scan.hash)
      return { dir: d, ...scan, trusted: isTrusted, changed: Boolean(entry && !isTrusted), needed: scan.risky && !isTrusted }
    },
    async trust(dir, hash) {
      const d = inWorkspace(dir)
      const scan = scanProject(d)
      if (!scan.hash || scan.hash !== hash) throw new UserError("The repo's config changed since you looked at it. Check it again.", 409)
      if (scan.unreviewable)
        throw new UserError(
          scan.truncated
            ? `This repo's opencode config is too large to review (over ${MAX_FILES} files or 2 MB), so clank won't trust it.`
            : "This repo's opencode config links to files outside the repository, which clank can't show you, so it won't trust it.",
          422,
        )
      trusted[d] = { hash, at: Date.now() }
      save()
      render()
      await reload().catch((e) => log.warn?.(`reload after trust: ${e.message}`))
      return this.check(d)
    },
    async revoke(dir) {
      const d = inWorkspace(dir)
      delete trusted[d]
      save()
      render()
      await reload().catch((e) => log.warn?.(`reload after revoke: ${e.message}`))
      return this.check(d)
    },
    list: () => Object.entries(trusted).map(([dir, t]) => ({ dir, at: t.at })),
  }
}
