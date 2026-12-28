// Calls to the opencode server from the gateway, and git commands run inside the server's
// container through its shell API. Git therefore runs where the agent runs, through the egress
// proxy and the credential helper, never in the gateway.
import { createHash } from "node:crypto"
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
              // `upstream`: what opencode itself answered (404 for a chat that is gone).
              reject(Object.assign(new UserError(json?.message ?? `opencode ${method} ${pathname}: ${res.statusCode}`, 502), { upstream: res.statusCode }))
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

  /** Writes bytes to an absolute path in the server's container. */
  function upload(cwd, file, data) {
    const url = new URL("/api/experimental/fs/write", base) // POST
    for (const [k, v] of Object.entries({ ...location(cwd), path: file })) url.searchParams.set(k, v)
    return new Promise((resolve, reject) => {
      const req = http.request(url, { method: "POST", headers: { authorization: auth, "content-type": "application/octet-stream", "content-length": data.length }, timeout }, (res) => {
        res.resume()
        res.on("end", () => (res.statusCode < 400 ? resolve() : reject(new UserError(`opencode couldn't take the file: ${res.statusCode}`, 502))))
      })
      req.on("timeout", () => req.destroy(new Error("timed out")))
      req.on("error", (e) => reject(new UserError(`opencode server unreachable: ${e.message}`, 502)))
      req.end(data)
    })
  }

  return { request, shell, shellStream, upload, location }
}

// ---------------------------------------------------------------------------------------------
// git, all through `shell`

/** Session worktrees live under <workspace>/.worktrees (web/src/lib/format.ts has the same name). */
export const WORKTREES = ".worktrees"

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
    async discardReviewed(dir, file, patch) {
      if (typeof file !== "string" || !file || file.startsWith("/") || /[\x00-\x1f]/.test(file) ||
          file.split("/").some(p => ["", ".", "..", ".git"].includes(p))) throw new UserError("Invalid file")
      const start = typeof patch === "string" ? patch.search(/^@@ /m) : -1
      if (start < 0) throw new UserError("Only tracked text modifications can be discarded")
      const hunks = patch.slice(start).replace(/\n?$/, "\n")
      const digest = createHash("sha256").update(hunks).digest("hex")
      // Only reverse Git's own freshly generated patch. Never execute or apply client text.
      await run(dir, [
        "set -eo pipefail",
        "export GIT_LITERAL_PATHSPECS=1",
        "file=" + sq(file),
        'test -f "$file" && test ! -L "$file" || exit 1',
        'git diff --cached --quiet HEAD -- "$file" || { echo "File is staged. Review it manually."; exit 1; }',
        'tmp=$(mktemp)',
        "trap 'rm -f \"$tmp\"' EXIT",
        'git diff --no-ext-diff --no-textconv --no-color --no-renames -U3 -- "$file" >"$tmp"',
        'grep -q "^index .* 100[0-7]*$" "$tmp" || { echo "Expected a modified tracked file."; exit 1; }',
        'actual=$(sed -n "/^@@ /,\\$p" "$tmp" | sha256sum | cut -d" " -f1)',
        'test "$actual" = ' + digest + ' || { echo "Changes differ from the reviewed patch. Refresh and review."; exit 1; }',
        'git apply --reverse --check "$tmp"',
        'git apply --reverse "$tmp"',
      ].join("\n"))
    },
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
    /**
     * A Code session's own working copy: `git worktree add` at
     * <workspace>/.worktrees/<repo's path>/<name>, on a new branch oc/<name> from the repo's HEAD.
     * Two sessions in one repo then never edit the same files. `name` gets -2, -3… until both the
     * folder and the branch are free.
     */
    async worktreeAdd(dir, name) {
      const repo = checkDir(dir)
      if (repo.startsWith(`${workspace}/${WORKTREES}/`)) throw new UserError("That folder is already a session's worktree")
      const base = String(name ?? "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "session"
      const root = `${workspace}/${WORKTREES}/${repo.slice(workspace.length + 1)}`
      const r = await shell(
        repo,
        [
          "set -e",
          "git rev-parse --git-dir >/dev/null",
          // A repo with no commit yet has nothing to branch from.
          "git rev-parse --verify -q HEAD >/dev/null || { echo 'This repo has no commit yet, so there is nothing to start a worktree from.'; exit 4; }",
          `root=${sq(root)}; base=${sq(base)}; name=$base; i=2`,
          'while [ -e "$root/$name" ] || git show-ref --verify --quiet "refs/heads/oc/$name"; do name="$base-$i"; i=$((i+1)); done',
          'mkdir -p "$root"',
          'git worktree add -q -b "oc/$name" "$root/$name" HEAD 2>&1',
          'echo "CLANK-WORKTREE $root/$name oc/$name"',
        ].join("\n"),
      )
      const m = /CLANK-WORKTREE (\S+) (\S+)/.exec(r.output)
      if (r.exit !== 0 || !m) throw new UserError(r.output.replace(/CLANK-WORKTREE.*/, "").trim() || "git worktree add failed", 409)
      return { dir: m[1], branch: m[2], repo }
    },
    /**
     * Removes a session's worktree when nothing in it would be lost: no uncommitted change, and no
     * commit that isn't on a remote. Otherwise it stays, and the reason says why. Its branch goes
     * too when it holds nothing of its own.
     */
    async worktreeRemove(dir) {
      const wt = checkDir(dir)
      if (!wt.startsWith(`${workspace}/${WORKTREES}/`)) throw new UserError("Not a session worktree")
      const r = await shell(
        workspace,
        [
          `wt=${sq(wt)}`,
          '[ -d "$wt" ] || { echo "CLANK-GONE"; exit 0; }',
          'cd "$wt"',
          'if [ -n "$(git status --porcelain 2>/dev/null | head -1)" ]; then echo "CLANK-KEPT uncommitted changes"; exit 0; fi',
          'b=$(git symbolic-ref --short -q HEAD || true)',
          // Commits only this worktree's branch has: not on any remote branch, not on another local one.
          'others=$(git for-each-ref --format="%(refname)" refs/heads refs/remotes | grep -vx "refs/heads/$b" || true)',
          'n=$(git rev-list --count HEAD --not $others 2>/dev/null || echo 0)',
          'if [ "$n" != 0 ]; then echo "CLANK-KEPT $n commit(s) not pushed"; exit 0; fi',
          'main=$(git rev-parse --path-format=absolute --git-common-dir)',
          'cd "$main/.."',
          'git worktree remove "$wt" 2>&1',
          '[ -n "$b" ] && git branch -D "$b" >/dev/null 2>&1 || true',
          'echo CLANK-REMOVED',
        ].join("\n"),
      )
      if (/CLANK-REMOVED|CLANK-GONE/.test(r.output)) return { removed: true }
      const kept = /CLANK-KEPT (.*)/.exec(r.output)
      if (kept) return { removed: false, reason: kept[1].trim() }
      throw new UserError(r.output.trim() || "git worktree remove failed", 409)
    },
    /** Forgets worktrees whose folders are gone (deleted by hand, or by Storage). */
    async worktreePrune(dir) {
      return run(dir, "git worktree prune 2>&1")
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
