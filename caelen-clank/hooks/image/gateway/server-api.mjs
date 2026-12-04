// Calls to the opencode server from the gateway, and git commands run inside the server's
// container through its shell API. Git therefore runs where the agent runs, through the egress
// proxy and the credential helper, never in the gateway.
import http from "node:http"
import { UserError } from "./settings.mjs"

export function createServerApi({ serverUrl, password, timeout = 120_000 }) {
  const base = new URL(serverUrl)
  const auth = "Basic " + Buffer.from(`opencode:${password}`).toString("base64")

  function request(method, pathname, { query, body } = {}) {
    const url = new URL(pathname, base)
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v))
    const payload = body === undefined ? undefined : JSON.stringify(body)
    return new Promise((resolve, reject) => {
      const req = http.request(
        url,
        {
          method,
          headers: {
            authorization: auth,
            accept: "application/json",
            ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}),
          },
          timeout,
        },
        (res) => {
          let data = ""
          res.setEncoding("utf8")
          res.on("data", (c) => (data += c))
          res.on("end", () => {
            let json
            try {
              json = data ? JSON.parse(data) : undefined
            } catch {
              json = undefined
            }
            if (res.statusCode >= 400)
              reject(new UserError(json?.message ?? `opencode ${method} ${pathname}: ${res.statusCode}`, 502))
            else resolve(json)
          })
        },
      )
      req.on("timeout", () => req.destroy(new Error("timed out")))
      req.on("error", (e) => reject(new UserError(`opencode server unreachable: ${e.message}`, 502)))
      if (payload) req.write(payload)
      req.end()
    })
  }

  const location = (dir) => ({ "location[directory]": dir })

  /** Runs `command` with bash in `cwd` inside the server container; resolves {exit, output}. */
  async function shell(cwd, command, { wait = 600_000 } = {}) {
    const created = await request("POST", "/api/shell", { query: location(cwd), body: { command, cwd } })
    const id = created.data.id
    const deadline = Date.now() + wait
    let info = created.data
    while (info.status === "running") {
      if (Date.now() > deadline) throw new UserError(`timed out: ${command.split("\n")[0]}`, 504)
      await new Promise((r) => setTimeout(r, 150))
      info = (await request("GET", `/api/shell/${id}`, { query: location(cwd) })).data
    }
    let output = ""
    let cursor = 0
    for (;;) {
      const page = (await request("GET", `/api/shell/${id}/output`, { query: { ...location(cwd), cursor } })).data
      output += page.output
      if (page.cursor >= page.size || !page.output) break
      cursor = page.cursor
    }
    await request("DELETE", `/api/shell/${id}`, { query: location(cwd) }).catch(() => {})
    return { exit: info.exit ?? 0, output }
  }

  /**
   * Like `shell`, for long commands: hands each new piece of output to `onOutput` while it runs.
   * Resolves {exit, output}.
   */
  async function shellStream(cwd, command, { wait = 3_600_000, onOutput = () => {} } = {}) {
    const created = await request("POST", "/api/shell", { query: location(cwd), body: { command, cwd } })
    const id = created.data.id
    const deadline = Date.now() + wait
    let cursor = 0
    let output = ""
    const drain = async () => {
      for (;;) {
        const page = (await request("GET", `/api/shell/${id}/output`, { query: { ...location(cwd), cursor } })).data
        if (page.output) {
          output += page.output
          onOutput(page.output)
        }
        const stalled = !page.output || page.cursor === cursor
        if (typeof page.cursor === "number") cursor = page.cursor
        if (stalled || cursor >= page.size) break
      }
    }
    let info = created.data
    try {
      while (info.status === "running") {
        if (Date.now() > deadline) throw new UserError(`timed out: ${command.split("\n")[0]}`, 504)
        await new Promise((r) => setTimeout(r, 500))
        await drain()
        info = (await request("GET", `/api/shell/${id}`, { query: location(cwd) })).data
      }
      await drain()
    } finally {
      await request("DELETE", `/api/shell/${id}`, { query: location(cwd) }).catch(() => {})
    }
    return { exit: info.exit ?? 0, output }
  }

  return { request, shell, shellStream, location }
}

// ---------------------------------------------------------------------------------------------
// git, all through `shell`

export const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`

const BRANCH_RE = /^(?!.*\.\.)(?!.*@\{)(?!\/)(?!.*\/$)(?!.*\.lock$)[A-Za-z0-9._\/-]{1,200}$/
export const validBranch = (name) => typeof name === "string" && BRANCH_RE.test(name) && !name.startsWith("-")

export function createGit({ shell, workspace }) {
  function checkDir(dir) {
    if (typeof dir !== "string" || !dir.startsWith(workspace + "/") || dir.includes("/../") || dir.endsWith("/.."))
      throw new UserError("Not a workspace folder")
    return dir
  }

  async function run(dir, command) {
    const r = await shell(checkDir(dir), command)
    if (r.exit !== 0) throw new UserError(r.output.trim() || `git exited with ${r.exit}`, 409)
    return r.output
  }

  return {
    async branches(dir) {
      const sep = "\x1f"
      const out = await run(
        dir,
        [
          "set -e",
          "git symbolic-ref --short -q HEAD || git rev-parse --short HEAD 2>/dev/null || echo HEAD",
          "echo ---",
          `git for-each-ref --format='%(refname)${sep}%(upstream:short)${sep}%(upstream:track,nobracket)${sep}%(committerdate:unix)' refs/heads refs/remotes`,
          "echo ---",
          "git status --porcelain | head -200",
        ].join("\n"),
      )
      const [headPart, refsPart, statusPart] = out.split(/^---$/m)
      const current = headPart.trim()
      const local = []
      const remote = []
      for (const line of refsPart.trim().split("\n").filter(Boolean)) {
        const [ref, upstream, track, date] = line.split(sep)
        const ahead = Number(/ahead (\d+)/.exec(track)?.[1] ?? 0)
        const behind = Number(/behind (\d+)/.exec(track)?.[1] ?? 0)
        if (ref.startsWith("refs/heads/"))
          local.push({ name: ref.slice(11), upstream: upstream || undefined, ahead, behind, date: Number(date) })
        else if (ref.startsWith("refs/remotes/") && !ref.endsWith("/HEAD"))
          remote.push({ name: ref.slice(13), date: Number(date) })
      }
      const dirty = statusPart.trim().split("\n").filter(Boolean).length
      return { current, local, remote, dirty }
    },
    async checkout(dir, { branch, create, from, stash }) {
      if (!validBranch(branch)) throw new UserError("Not a valid branch name")
      if (from !== undefined && !validBranch(from)) throw new UserError("Not a valid start point")
      const steps = ["set -e"]
      if (stash) steps.push(`git stash push --include-untracked -m ${sq(`clank: before switching to ${branch}`)}`)
      if (create) steps.push(`git switch -c ${sq(branch)}${from ? " " + sq(from) : ""}`)
      else {
        // A remote branch ("origin/x") becomes a tracking local branch "x".
        const slash = branch.indexOf("/")
        const local = await shell(checkDir(dir), `git show-ref --verify --quiet refs/heads/${sq(branch)}`)
        if (local.exit !== 0 && slash > 0) {
          const remoteRef = await shell(checkDir(dir), `git show-ref --verify --quiet refs/remotes/${sq(branch)}`)
          if (remoteRef.exit === 0) steps.push(`git switch --track ${sq(branch)}`)
          else steps.push(`git switch ${sq(branch)}`)
        } else steps.push(`git switch ${sq(branch)}`)
      }
      return run(dir, steps.join("\n"))
    },
    async push(dir) {
      return run(dir, 'set -e\nb=$(git rev-parse --abbrev-ref HEAD)\ngit push -u origin "$b" 2>&1')
    },
    async fetch(dir) {
      return run(dir, "git fetch --prune 2>&1")
    },
    /** origin's URL and the checked-out branch (for the CI watcher). */
    async origin(dir) {
      const out = await run(dir, "set -e\ngit remote get-url origin\ngit rev-parse --abbrev-ref HEAD")
      const [url, branch] = out.trim().split("\n")
      if (!url || !branch || branch === "HEAD") throw new UserError("No branch checked out, or no origin remote")
      return { url: url.trim(), branch: branch.trim() }
    },
    async clone(url, target) {
      checkDir(target)
      const parent = target.slice(0, target.lastIndexOf("/"))
      const r = await shell(
        workspace,
        `set -e\nmkdir -p ${sq(parent)}\nif [ -e ${sq(target)} ]; then echo "already exists: ${target.replace(/[^\w./-]/g, "")}"; exit 3; fi\nGIT_TERMINAL_PROMPT=0 git clone ${sq(url)} ${sq(target)} 2>&1`,
      )
      if (r.exit !== 0) throw new UserError(r.output.trim() || "clone failed", 409)
      return r.output
    },
    async init(target) {
      checkDir(target)
      const r = await shell(workspace, `set -e\nif [ -e ${sq(target)} ]; then echo "already exists"; exit 3; fi\nmkdir -p ${sq(target)}\ngit -C ${sq(target)} init 2>&1`)
      if (r.exit !== 0) throw new UserError(r.output.trim() || "git init failed", 409)
      return r.output
    },
  }
}
