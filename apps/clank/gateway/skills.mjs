// Plugins: Claude Code plugins from public GitHub repos (gateway/skills-catalog.json, made by
// dev/pin-skills.py), each pinned at a commit with every file's size and sha256. Adding one
// downloads it from raw.githubusercontent.com at that commit through the gateway's own network,
// checks every file, and only then puts it in place, translated for opencode:
//
//   /config/plugins/<id>/...                    the plugin: skills/, agents/, commands/, scripts/
//                                               (opencode finds the skills: `skills` in
//                                               /etc/opencode/opencode.json)
//   /config/opencode/agents/<name>:<agent>.md   its agents, as opencode subagents with the ids the
//                                               skills ask for (e.g. claude-security:attack-surface-stage)
//   /config/opencode/commands/<name>:<cmd>.md   its commands
//   /config/plugins/<id>/.complete              { revision, written: [...] } for removal
//
// ${CLAUDE_PLUGIN_ROOT} and ${CLAUDE_SKILL_DIR} in the plugin's text files become the real paths.
//
// One plugin is built in: Compact, Large files, Kiwix and Wiki (server/etc-opencode/skills/, in the server
// image). It can't be removed, and it is listed first, as "Built-in · on".
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { UserError } from "./settings.mjs"

export const SKILLS_CATALOG = JSON.parse(fs.readFileSync(new URL("./skills-catalog.json", import.meta.url), "utf8"))

// Kept in step with the SKILL.md frontmatter in server/etc-opencode/skills/ (tests check it).
export const BUILTIN_PLUGIN = {
  id: "builtin",
  title: "Built-in skills",
  description: "Built in: the Compact guide for long conversations, Large files for building files bigger than the model's context, offline Wikipedia (Kiwix) behind /kiwix and /wiki, and the Cowork skills /document, /slides and /sheet (open formats), /frontend-design for distinctive UI work, and /diagram-design for diagrams (Cathryn Lavery's diagram-design: HTML and SVG, PNG with rsvg-convert).",
  skills: [
    {
      name: "compact",
      description: "When to suggest /compact, and how to write a summary that the next model turn can carry on from.",
    },
    {
      name: "large-files",
      description: "How to build or change a file bigger than your context (a long single-file app, a big module, a long document) and how to keep long builds on track when older steps get trimmed.",
    },
    {
      name: "kiwix",
      description: "Look up facts in the offline English Wikipedia on this Umbrel (Kiwix) with clank_kiwix_search; it reads the best article, or the top 3 when the first match is weak.",
    },
    {
      name: "wiki",
      description: "The same offline Wikipedia lookup as the kiwix skill, under the shorter /wiki name: clank_kiwix_search in the English Wikipedia book on this Umbrel.",
    },
    {
      name: "document",
      description: "Write a real document (report, letter, essay, handout) as an open-format .odt or PDF, render it, look at it, fix it, then share it. Use for any document deliverable.",
    },
    {
      name: "slides",
      description: "Build a presentation as an open-format .odp (plus PDF), render every slide to an image, look at it and fix layout before sharing. Use for any deck or slides request.",
    },
    {
      name: "sheet",
      description: "Build or edit a spreadsheet as an open-format .ods with real formulas, recalculate it, render it to check, then share. Use for any spreadsheet, budget, table or tracker.",
    },
    {
      name: "frontend-design",
      description: "Guidance for distinctive, intentional visual design when building new UI or reshaping an existing one. Helps with aesthetic direction, typography, and making choices that don't read as templated defaults.",
    },
    {
      name: "diagram-design",
      description: "Create branded architecture, architecture delta, IT current-state, flowchart, sequence, state machine, ER/data model, steps, timeline, git graph, swimlane, quadrant, radar/spider, polar chart (polar/radial lollipop), loop/flywheel, nested, tree, org chart, layer stack, exploded axonometric, axonometric plan, Venn, pyramid/funnel, treemap and marimekko, unit grid, heatmap, bar and dumbbell, waterfall, line (slopegraph, ridgeline, streamgraph, bump), Gantt and scatter charts (bubble, beeswarm, box plot), high-level, process, medallion, data flow, DP integration, DP security matrix, Sankey, fishbone, Wardley map, kanban, user journey, service blueprint, deployment, dependency graph (arc diagram), UML class, story map, database schema, SBGN, requirement traceability, event modeling, schedule network, packet structure, or procedure chart diagrams as HTML/SVG/PNG, with .drawio, Mermaid, .excalidraw, and PlantUML import, plus lifecycle phase maps, block decomposition trees, and onboarding guidance.",
    },
  ],
}

const safeRel = (rel) => typeof rel === "string" && rel.length > 0 && !path.isAbsolute(rel) && !rel.split("/").some((p) => p === ".." || p === "" || p === ".")
const TEXT = /\.(md|txt|sh|py|js|cjs|mjs|ts|json|ya?ml|toml)$/i
const EXEC = (rel) => rel.startsWith("scripts/") || /\/scripts\//.test(rel) || /\.(sh|py)$/.test(rel)

/** YAML front matter and body of a markdown file (simple key: value lines only). */
export function splitFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text)
  if (!m) return { data: {}, body: text }
  const data = {}
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([\w-]+):\s*(.*)$/.exec(line)
    if (kv) data[kv[1]] = kv[2].trim().replace(/^(["'])(.*)\1$/, "$2")
  }
  return { data, body: m[2] }
}

/**
 * What a read-only plugin's agents may do: read and search the code, load skills, look things up on
 * the web, keep a task list and ask you. No edits, no writes, no shell, no subagents of their own.
 * Enforced by opencode's permissions (last matching rule wins), not by the prompt.
 */
export const READ_ONLY_PERMISSIONS = [
  { action: "*", resource: "*", effect: "deny" },
  { action: "read", resource: "*", effect: "allow" },
  { action: "read", resource: "*.env", effect: "deny" },
  { action: "read", resource: "*.env.*", effect: "deny" },
  { action: "grep", resource: "*", effect: "allow" },
  { action: "glob", resource: "*", effect: "allow" },
  { action: "skill", resource: "*", effect: "allow" },
  { action: "webfetch", resource: "*", effect: "allow" },
  { action: "websearch", resource: "*", effect: "allow" },
  { action: "question", resource: "*", effect: "allow" },
  { action: "todowrite", resource: "*", effect: "allow" },
]

/** Said to every agent of a read-only plugin, ahead of its own prompt. */
const READ_ONLY_NOTE =
  "You are auditing read-only. You can read and search files, load skills and look things up; you cannot edit or write files, run commands or start other agents, and must not ask to. Where your instructions say to write a report or notes to a file, run a workflow, or dispatch an agent you don't have, do that work yourself and put the result in your reply instead. Every finding cites file:line and the evidence for it."

/** A Claude Code agent file as an opencode subagent: description and prompt; no Claude model or tool list. */
export function toOpencodeAgent(text, { readOnly = false } = {}) {
  const { data, body } = splitFrontmatter(text)
  const perms = readOnly ? `permissions: ${JSON.stringify(READ_ONLY_PERMISSIONS)}\n` : ""
  const prompt = readOnly ? `${READ_ONLY_NOTE}\n\n${body.trim()}` : body.trim()
  return `---\ndescription: ${JSON.stringify(data.description || data.name || "A plugin agent")}\nmode: subagent\n${perms}---\n${prompt}\n`
}

/** A Claude Code command file as an opencode command ($ARGUMENTS works in both). */
export function toOpencodeCommand(text, { agent } = {}) {
  const { data, body } = splitFrontmatter(text)
  // A read-only plugin's commands run as its auditor, in a subagent session of their own.
  const runAs = agent ? `agent: ${JSON.stringify(agent)}\nsubagent: true\n` : ""
  return `---\ndescription: ${JSON.stringify(data.description || "A plugin command")}\n${runAs}---\n${body.trim()}\n`
}

/** The auditor clank adds to a read-only plugin: its skills, its agents' know-how, never a change. */
export function auditorAgent(p) {
  const skills = p.skills.map((s) => `- ${s.name}: ${s.description}`).join("\n")
  return toOpencodeAgent(
    `---\ndescription: ${JSON.stringify(`Read-only code auditor (${p.title}). Reads and searches the repo and reports findings with evidence; never changes anything.`)}\n---\n` +
      `You are a software security auditor. Work through the code the user points you at (the whole repo when they don't) and report what you find.\n\n` +
      `Load the skill that fits before you start, with the skill tool:\n${skills}\n\n` +
      `Start by building context (audit-context-building) on unfamiliar code, then hunt (sharp-edges, differential-review for a change), and check every suspected bug with fp-check before you report it. ` +
      `Report each finding with its severity, file:line, what an attacker or a caller can do, the evidence, and a suggested fix in words (you can't apply it). Say plainly what you didn't cover.`,
    { readOnly: true },
  )
}

/** `/audit`: runs the auditor on a path (or the repo) in a subagent session. */
export function auditCommand(p) {
  return toOpencodeCommand(
    `---\ndescription: ${JSON.stringify(`Read-only security audit of a path or the whole repo (${p.title})`)}\n---\nAudit $ARGUMENTS (the whole repository when that is empty) for security problems. Build context first, then hunt, then verify each finding before you report it.`,
    { agent: `${p.pluginName}:auditor` },
  )
}

/** Fills in the plugin's paths, as Claude Code would at run time. */
export function fillPaths(text, rel, root) {
  const skill = /^skills\/([^/]+)\//.exec(rel)
  const skillDir = skill ? `${root}/skills/${skill[1]}` : root
  return text.replace(/\$\{CLAUDE_PLUGIN_ROOT\}|\$CLAUDE_PLUGIN_ROOT\b/g, root).replace(/\$\{CLAUDE_SKILL_DIR\}|\$CLAUDE_SKILL_DIR\b/g, skillDir)
}

/**
 * `connector(id)`: a Tools (MCP) entry a skill requires (its `requires`, from dev/pin-skills.py): its
 * title and whether it's set up (added, on, and signed in if it signs in). Skills list what's missing.
 */
export function createSkills({ dir, opencodeDir, legacyDir, catalog = SKILLS_CATALOG, baseUrl = "https://raw.githubusercontent.com", fetchImpl = fetch, reload = async () => {}, connector = () => undefined, log = console }) {
  const jobs = new Map()
  const final = (id) => path.join(dir, id)
  const partial = (id) => path.join(dir, `.${id}.partial`)

  function installed(id) {
    try {
      return JSON.parse(fs.readFileSync(path.join(final(id), ".complete"), "utf8"))
    } catch {
      return undefined
    }
  }

  function list() {
    const builtin = {
      id: BUILTIN_PLUGIN.id,
      title: BUILTIN_PLUGIN.title,
      description: BUILTIN_PLUGIN.description,
      repo: "",
      license: "Built-in",
      size: 0,
      skills: BUILTIN_PLUGIN.skills.map((s) => ({ name: s.name, description: s.description })),
      agents: [],
      commands: [],
      leftOut: [],
      state: "builtin",
    }
    const plugins = catalog.map((p) => {
      const job = jobs.get(p.id)
      const done = installed(p.id)
      return {
        id: p.id,
        title: p.title,
        description: p.description,
        repo: p.repo,
        license: p.license,
        size: p.size,
        pluginName: p.pluginName,
        readOnly: p.readOnly === true,
        skills: p.skills.map((s) => (s.requires?.length ? { ...s, needs: s.requires.map((id) => connector(id) ?? { id, title: id, ready: false }).filter((c) => !c.ready).map((c) => ({ id: c.id ?? "", title: c.title })) } : s)),
        agents: p.agents ?? [],
        commands: p.commands ?? [],
        leftOut: p.leftOut ?? [],
        state: job && !job.finished ? "downloading" : done ? (done.revision === p.revision ? "installed" : "outdated") : "absent",
        progress: job && !job.finished ? { done: job.done, total: job.total } : undefined,
        error: job?.error,
      }
    })
    return [builtin, ...plugins]
  }

  /**
   * Removes the agent and command files a plugin wrote. `.complete` sits in /config, which the
   * agent can write, so its list is untrusted: only a plain file name directly in
   * <opencodeDir>/agents or <opencodeDir>/commands is ever deleted (no "..", no other folder).
   */
  function unwrite(done) {
    for (const f of Array.isArray(done?.written) ? done.written : []) {
      if (typeof f !== "string") continue
      const rel = path.relative(opencodeDir, path.resolve(f))
      if (!/^(agents|commands)\/[\w.-]+:[\w.-]+\.md$/.test(rel.split(path.sep).join("/"))) continue
      fs.rmSync(path.join(opencodeDir, rel), { force: true })
    }
  }

  async function run(p, job) {
    const written = []
    try {
      if (!/^[\w.-]+$/.test(p.pluginName ?? "")) throw new Error("bad plugin name")
      fs.rmSync(partial(p.id), { recursive: true, force: true })
      const root = final(p.id)
      const prefix = p.root ? p.root.split("/") : []
      const agents = new Map()
      const commands = new Map()
      for (const [rel, size, sha256, src] of p.files) {
        if (!safeRel(rel)) throw new Error(`bad path in catalog: ${rel}`)
        // A plugin made of several folders names each file's place in the repo (dev/pin-skills.py MULTI).
        if (src !== undefined && !safeRel(src)) throw new Error(`bad source path in catalog: ${src}`)
        const from = src !== undefined ? src.split("/") : [...prefix, ...rel.split("/")]
        const url = `${baseUrl}/${p.repo}/${p.revision}/${from.map(encodeURIComponent).join("/")}`
        const res = await fetchImpl(url, { signal: job.controller.signal })
        if (!res.ok) throw new Error(`${rel}: download failed (${res.status})`)
        let data = Buffer.from(await res.arrayBuffer())
        const digest = crypto.createHash("sha256").update(data).digest("hex")
        if (data.length !== size || digest !== sha256) throw new Error(`${rel}: checksum mismatch; nothing was installed`)
        job.done += size
        if (TEXT.test(rel)) data = Buffer.from(fillPaths(data.toString("utf8"), rel, root))
        const m = /^(agents|commands)\/([\w.-]+)\.md$/.exec(rel)
        if (m && (m[1] === "agents" ? p.agents : p.commands)?.some((x) => x.name === m[2])) (m[1] === "agents" ? agents : commands).set(m[2], data.toString("utf8"))
        const target = path.join(partial(p.id), rel)
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.writeFileSync(target, data, { mode: EXEC(rel) ? 0o755 : 0o644 })
      }
      // In place: the plugin, then its agents and commands where opencode looks for them.
      unwrite(installed(p.id))
      const readOnly = p.readOnly === true
      const convertAgent = (text) => toOpencodeAgent(text, { readOnly })
      const convertCommand = (text) => toOpencodeCommand(text, readOnly ? { agent: `${p.pluginName}:auditor` } : {})
      for (const [kind, map, convert] of [["agents", agents, convertAgent], ["commands", commands, convertCommand]]) {
        if (!map.size) continue
        fs.mkdirSync(path.join(opencodeDir, kind), { recursive: true })
        for (const [name, text] of map) {
          const file = path.join(opencodeDir, kind, `${p.pluginName}:${name}.md`)
          fs.writeFileSync(file, convert(text), { mode: 0o644 })
          written.push(file)
        }
      }
      // A read-only plugin gets clank's auditor and `/<plugin>:audit`, both read-only.
      if (readOnly) {
        for (const [kind, name, text] of [["agents", "auditor", auditorAgent(p)], ["commands", "audit", auditCommand(p)]]) {
          fs.mkdirSync(path.join(opencodeDir, kind), { recursive: true })
          const file = path.join(opencodeDir, kind, `${p.pluginName}:${name}.md`)
          fs.writeFileSync(file, text, { mode: 0o644 })
          written.push(file)
        }
      }
      fs.writeFileSync(path.join(partial(p.id), ".complete"), JSON.stringify({ revision: p.revision, written, at: Date.now() }) + "\n")
      fs.rmSync(root, { recursive: true, force: true })
      fs.renameSync(partial(p.id), root)
      log.info?.(`plugin ${p.id} installed (${p.skills.length} skills, ${agents.size} agents, ${commands.size} commands)`)
      await reload().catch(() => {})
    } catch (e) {
      for (const f of written) fs.rmSync(f, { force: true })
      job.error = job.controller.signal.aborted ? "Cancelled" : e.message
      fs.rmSync(partial(p.id), { recursive: true, force: true })
      log.warn?.(`plugin ${p.id}: ${job.error}`)
    } finally {
      job.finished = true
    }
  }

  function install(id) {
    const p = catalog.find((x) => x.id === id)
    if (!p) throw new UserError("No such plugin", 404)
    const current = jobs.get(id)
    if (current && !current.finished) return list()
    fs.mkdirSync(dir, { recursive: true })
    const job = { done: 0, total: p.size, controller: new AbortController(), finished: false }
    jobs.set(id, job)
    job.promise = run(p, job)
    return list()
  }

  // 0.4.0 put skills alone in /config/skills: install those plugins again, whole.
  if (legacyDir && fs.existsSync(legacyDir)) {
    for (const id of fs.readdirSync(legacyDir)) {
      const was = fs.existsSync(path.join(legacyDir, id, ".complete"))
      fs.rmSync(path.join(legacyDir, id), { recursive: true, force: true })
      if (was && catalog.some((p) => p.id === id) && !installed(id)) install(id)
    }
  }

  return {
    list,
    install,
    /** Installed skills, for the sidebar and the composer: [{ plugin, name, description }]. */
    skills() {
      const builtin = BUILTIN_PLUGIN.skills.map((s) => ({ plugin: BUILTIN_PLUGIN.id, pluginTitle: BUILTIN_PLUGIN.title, name: s.name, description: s.description }))
      return [
        ...builtin,
        ...catalog.filter((p) => installed(p.id)).flatMap((p) => p.skills.map((s) => ({ plugin: p.id, pluginTitle: p.title, name: s.name, description: s.description }))),
      ]
    },
    wait: (id) => jobs.get(id)?.promise,
    async remove(id) {
      if (!catalog.some((x) => x.id === id)) throw new UserError("No such plugin", 404)
      jobs.get(id)?.controller.abort()
      await jobs.get(id)?.promise
      jobs.delete(id)
      unwrite(installed(id))
      fs.rmSync(final(id), { recursive: true, force: true })
      fs.rmSync(partial(id), { recursive: true, force: true })
      await reload().catch(() => {})
      return list()
    },
  }
}
