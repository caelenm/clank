// Memories: short, durable facts about the user that every new session starts with.
//
//   /state/memories.json      the store (gateway-only volume): id, text, source, repo?, sessionID?
//   /memory/memories.md       what the model sees: rendered here, mounted read-only in the server
//                             at /etc/clank-memory and listed in opencode's `instructions`
//   /config/state/memory/     where clank's MCP `remember` tool drops a request file (the agent's
//                             container can't reach the gateway); the answer goes back beside it
//
// The agent can read memories but never edit or delete them: deleting is the user's action.
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { UserError, writeFileAtomic } from "./settings.mjs"

export const LIMITS = { text: 200, count: 200, injected: 4096 }

// A memory is read by the model verbatim, so a secret in one cannot be masked: it is refused.
// The shapes come from redact.mjs, the same ones the transcript is scrubbed with.
import { looksSecret } from "./redact.mjs"

/** A long run of mixed characters with high entropy: probably a key or a token. */
function looksRandom(word) {
  if (word.length < 24 || !/[0-9]/.test(word) || !/[a-zA-Z]/.test(word)) return false
  const counts = {}
  for (const c of word) counts[c] = (counts[c] ?? 0) + 1
  const entropy = -Object.values(counts).reduce((h, n) => h + (n / word.length) * Math.log2(n / word.length), 0)
  return entropy > 4
}

export const normalize = (text) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()

/** Returns the cleaned text, or throws a UserError saying why it can't be a memory. */
export function validateMemory(text) {
  if (typeof text !== "string") throw new UserError("text is required")
  const t = text.replace(/\s+/g, " ").trim()
  if (!t) throw new UserError("A memory can't be empty")
  if (/[\r\n]/.test(text.trim())) throw new UserError("A memory is one line")
  if (t.length > LIMITS.text) throw new UserError(`A memory is at most ${LIMITS.text} characters`)
  if (looksSecret(t) || t.split(/[\s"'`=:,]+/).some(looksRandom))
    throw new UserError("That looks like a secret (a token or key). Memories never hold secrets.")
  return t
}

const REPO_RE = /^(?!.*\.\.)[A-Za-z0-9][\w.-]{0,99}\/[A-Za-z0-9][\w.-]{0,99}$/

/** The text the model sees: newest user memories first, agent memories after, under a size cap. */
export function renderMemories(memories, { name } = {}) {
  const head = ["# What you know about the user", "", "Facts the user (or you, earlier) saved in clank. Use them when they help; don't recite them.", ""]
  if (name) head.push(`- The user's name is ${name}.`)
  const order = [...memories].sort((a, b) => (a.source === b.source ? b.updated - a.updated : a.source === "you" ? -1 : 1))
  const general = order.filter((m) => !m.repo)
  const byRepo = new Map()
  for (const m of order.filter((m) => m.repo)) byRepo.set(m.repo, [...(byRepo.get(m.repo) ?? []), m])
  const lines = [...head]
  const left = []
  let size = lines.join("\n").length
  const add = (line, m) => {
    if (size + line.length + 1 > LIMITS.injected) return left.push(m.id), false
    lines.push(line)
    size += line.length + 1
    return true
  }
  for (const m of general) add(`- ${m.text}`, m)
  for (const [repo, list] of byRepo) {
    const heading = `\n## Only when working in ${repo}`
    if (size + heading.length > LIMITS.injected) {
      left.push(...list.map((m) => m.id))
      continue
    }
    lines.push(heading)
    size += heading.length + 1
    for (const m of list) add(`- ${m.text}`, m)
  }
  return { text: lines.join("\n") + "\n", left }
}

export function createMemories({ stateDir, memoryDir, requestsDir, settings, log = console, poll = 1000, refuse = () => false }) {
  const file = path.join(stateDir, "memories.json")
  const out = path.join(memoryDir, "memories.md")
  let memories = []
  try {
    memories = JSON.parse(fs.readFileSync(file, "utf8")).memories ?? []
  } catch {}
  let left = []

  const prefs = () => settings.get().personalization
  function save() {
    writeFileAtomic(file, JSON.stringify({ memories }, null, 2) + "\n", 0o600)
    render()
  }
  function render() {
    const p = prefs()
    const r = p.useMemories ? renderMemories(memories, { name: p.name }) : { text: p.name ? `# About the user\n\n- The user's name is ${p.name}.\n` : "", left: [] }
    left = r.left
    try {
      writeFileAtomic(out, r.text, 0o644)
    } catch (e) {
      log.warn?.(`memories: can't write ${out}: ${e.message}${e.code === "EACCES" ? " (the folder belongs to root; restart clank or chown it to 1000)" : ""}`)
    }
  }

  function add({ text, source = "you", repo, sessionID }) {
    const t = validateMemory(text)
    if (repo !== undefined && repo !== null && repo !== "" && !REPO_RE.test(repo)) throw new UserError("repo must look like owner/name")
    const now = Date.now()
    const same = memories.find((m) => normalize(m.text) === normalize(t))
    if (same) {
      same.text = t
      same.updated = now
      if (repo) same.repo = repo
      save()
      return { memory: same, duplicate: true }
    }
    if (memories.length >= LIMITS.count) throw new UserError(`There are already ${LIMITS.count} memories. Delete some under Settings → Personalization.`)
    const memory = { id: `mem_${crypto.randomBytes(6).toString("hex")}`, text: t, source, ...(repo ? { repo } : {}), ...(sessionID ? { sessionID } : {}), created: now, updated: now }
    memories.push(memory)
    save()
    return { memory, duplicate: false }
  }

  // The agent's `remember` requests.
  fs.mkdirSync(requestsDir, { recursive: true })
  function answer(id, result) {
    if (!/^[a-z0-9-]{8,64}$/.test(id)) return
    writeFileAtomic(path.join(requestsDir, `${id}.answer.json`), JSON.stringify(result) + "\n", 0o644)
  }
  function scan() {
    let names = []
    try {
      names = fs.readdirSync(requestsDir)
    } catch {
      return
    }
    for (const name of names) {
      const f = path.join(requestsDir, name)
      if (name.endsWith(".answer.json")) {
        try {
          if (Date.now() - fs.statSync(f).mtimeMs > 60_000) fs.rmSync(f, { force: true })
        } catch {}
        continue
      }
      if (!name.endsWith(".json")) continue
      let req
      try {
        const st = fs.lstatSync(f)
        if (st.isFile() && st.size < 4096) req = JSON.parse(fs.readFileSync(f, "utf8"))
      } catch {}
      fs.rmSync(f, { force: true })
      if (!req || typeof req.id !== "string") continue
      const p = prefs()
      if (!p.useMemories || !p.agentMemories) {
        answer(req.id, { saved: false, reason: "The user has turned off memories the agent saves (Settings → Personalization)." })
        continue
      }
      const sessionID = typeof req.sessionID === "string" && /^ses_\w{6,60}$/.test(req.sessionID) ? req.sessionID : undefined
      if (sessionID && refuse(sessionID)) {
        answer(req.id, { saved: false, reason: "This is an incognito session: nothing from it is remembered." })
        continue
      }
      try {
        const r = add({ text: req.text, source: "clank", repo: req.repo || undefined, sessionID })
        answer(req.id, { saved: true, id: r.memory.id, text: r.memory.text, duplicate: r.duplicate })
        log.info?.(`memory saved by the agent: ${r.memory.id}`)
      } catch (e) {
        answer(req.id, { saved: false, reason: e.message })
      }
    }
  }
  const timer = setInterval(scan, poll)
  timer.unref?.()
  render()

  return {
    scan,
    stop: () => clearInterval(timer),
    render,
    list: () => ({ memories: [...memories].sort((a, b) => b.updated - a.updated), left, limits: LIMITS, personalization: prefs() }),
    add: (input) => add({ text: input.text, source: "you", repo: input.repo }).memory,
    update(id, input) {
      const m = memories.find((x) => x.id === id)
      if (!m) throw new UserError("No such memory", 404)
      if (input.text !== undefined) m.text = validateMemory(input.text)
      if (input.repo !== undefined) {
        if (input.repo && !REPO_RE.test(input.repo)) throw new UserError("repo must look like owner/name")
        if (input.repo) m.repo = input.repo
        else delete m.repo
      }
      m.updated = Date.now()
      save()
      return m
    },
    remove(id) {
      const before = memories.length
      memories = memories.filter((m) => m.id !== id)
      if (memories.length === before) throw new UserError("No such memory", 404)
      save()
    },
    clear() {
      memories = []
      save()
    },
    markdown() {
      const lines = ["# clank memories", ""]
      for (const m of [...memories].sort((a, b) => a.created - b.created))
        lines.push(`- ${m.text}${m.repo ? ` _(only in ${m.repo})_` : ""} — ${m.source === "you" ? "you" : "clank"}, ${new Date(m.created).toISOString().slice(0, 10)}`)
      return lines.join("\n") + "\n"
    },
  }
}
