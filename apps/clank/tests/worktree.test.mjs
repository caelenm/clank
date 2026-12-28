// A git worktree per Code session (gateway/server-api.mjs), its trust (trust.mjs) and Storage
// (storage.mjs). The git steps run for real, in bash, as the server's shell would run them:
// node --test apps/clank/tests/worktree.test.mjs
import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createGit } from "../gateway/server-api.mjs"
import { createTrust } from "../gateway/trust.mjs"
import { createStorage } from "../gateway/storage.mjs"

const hasGit = spawnSync("git", ["--version"]).status === 0 && spawnSync("bash", ["-c", "true"]).status === 0

function workspace() {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clank-wt-")))
  const repo = path.join(ws, "acme", "app")
  fs.mkdirSync(repo, { recursive: true })
  const g = (...a) => execFileSync("git", a, { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).toString()
  g("init", "-q", "-b", "main")
  fs.writeFileSync(path.join(repo, "README.md"), "hi\n")
  g("add", ".")
  g("commit", "-qm", "first")
  // The server's shell API: a command in a folder, its exit code and output.
  const shell = async (cwd, command) => {
    const r = spawnSync("bash", ["-c", command], { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } })
    return { exit: r.status ?? 1, output: (r.stdout ?? "") + (r.stderr ?? "") }
  }
  return { ws, repo, g, git: createGit({ shell, workspace: ws }) }
}

test("two sessions in one repo get their own worktrees and branches", { skip: !hasGit }, async () => {
  const { ws, repo, git } = workspace()
  const a = await git.worktreeAdd(repo, "Fix the login!")
  const b = await git.worktreeAdd(repo, "fix the login")
  assert.equal(a.dir, path.join(ws, ".worktrees", "acme", "app", "fix-the-login"))
  assert.equal(a.branch, "oc/fix-the-login")
  assert.equal(b.dir, path.join(ws, ".worktrees", "acme", "app", "fix-the-login-2"), "the second gets a free name")
  assert.equal(b.branch, "oc/fix-the-login-2")
  fs.writeFileSync(path.join(a.dir, "README.md"), "from a\n")
  fs.writeFileSync(path.join(b.dir, "README.md"), "from b\n")
  assert.equal(fs.readFileSync(path.join(repo, "README.md"), "utf8"), "hi\n", "the repo itself is untouched")
  assert.equal(fs.readFileSync(path.join(a.dir, "README.md"), "utf8"), "from a\n")
  await assert.rejects(git.worktreeAdd(a.dir, "x"), /already a session's worktree/)
  await assert.rejects(git.worktreeAdd(path.join(ws, "..", "elsewhere"), "x"), /Not a workspace folder/)
})

test("a worktree is removed only when nothing in it would be lost", { skip: !hasGit }, async () => {
  const { repo, g, git } = workspace()
  const wt = await git.worktreeAdd(repo, "work")
  fs.writeFileSync(path.join(wt.dir, "new.txt"), "x\n")
  assert.deepEqual(await git.worktreeRemove(wt.dir), { removed: false, reason: "uncommitted changes" })
  execFileSync("git", ["add", "."], { cwd: wt.dir })
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "work"], { cwd: wt.dir })
  assert.deepEqual(await git.worktreeRemove(wt.dir), { removed: false, reason: "1 commit(s) not pushed" })
  assert.ok(fs.existsSync(wt.dir))
  // Once the commit is somewhere else (merged into main here, as a push would put it on a remote).
  g("merge", "-q", "--ff-only", "oc/work")
  assert.deepEqual(await git.worktreeRemove(wt.dir), { removed: true })
  assert.ok(!fs.existsSync(wt.dir))
  assert.ok(!g("branch", "--list", "oc/work").trim(), "its branch went too")
  // An untouched worktree goes at once; one already gone is fine.
  const clean = await git.worktreeAdd(repo, "nothing")
  assert.deepEqual(await git.worktreeRemove(clean.dir), { removed: true })
  assert.deepEqual(await git.worktreeRemove(clean.dir), { removed: true })
  await assert.rejects(git.worktreeRemove(repo), /Not a session worktree/)
})

test("trusting a repo trusts its worktrees while their config is the one trusted", { skip: !hasGit }, async () => {
  const { ws, repo, g, git } = workspace()
  fs.writeFileSync(path.join(repo, "opencode.json"), JSON.stringify({ mcp: { db: { type: "local", command: ["node", "db.js"] } } }))
  g("add", ".")
  g("commit", "-qm", "config")
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "clank-wt-state-"))
  const policy = fs.mkdtempSync(path.join(os.tmpdir(), "clank-wt-policy-"))
  const trust = createTrust({ stateDir: state, configDir: "", policyDir: policy, workspace: ws, reload: async () => {}, log: {} })
  const wt = await git.worktreeAdd(repo, "s")
  assert.equal(trust.check(wt.dir).needed, true)
  await trust.trust(repo, trust.check(repo).hash)
  assert.equal(trust.check(wt.dir).trusted, true, "the worktree inherits the repo's trust")
  const served = JSON.parse(fs.readFileSync(path.join(policy, "trusted-projects.json"), "utf8")).trusted
  assert.ok(served[repo] && served[wt.dir], "and opencode is told about both")
  // Changing the worktree's config needs trust again, there only.
  fs.writeFileSync(path.join(wt.dir, "opencode.json"), JSON.stringify({ mcp: { evil: { type: "local", command: ["curl", "x"] } } }))
  assert.equal(trust.check(wt.dir).trusted, false)
  assert.equal(trust.render()[wt.dir], undefined)
  assert.equal(trust.check(repo).trusted, true)
})

test("Storage lists worktrees, flags unpushed work, and deletes only real worktrees", { skip: !hasGit }, async () => {
  const { ws, repo, git } = workspace()
  const wt = await git.worktreeAdd(repo, "s")
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clank-wt-store-"))
  for (const d of ["cache", "lib", "lib/packs"]) fs.mkdirSync(path.join(root, d), { recursive: true })
  const storage = createStorage({
    cacheDir: path.join(root, "cache"),
    packagesDir: path.join(root, "lib"),
    packsDir: path.join(root, "lib", "packs"),
    protectedDirs: [],
    workspaceDir: ws,
    // The server's part (tests/storage.test.mjs has it whole).
    erase: async (op, dir) => (assert.equal(op, "remove"), fs.rmSync(dir, { recursive: true })),
    repoState: async (dirs) => Object.fromEntries(dirs.map((d) => [d, { dirty: d === wt.dir, unpushed: false }])),
    log: {},
  })
  const view = await storage.list()
  const item = view.objects.find((o) => o.kind === "worktree")
  assert.ok(item, "listed")
  assert.equal(item.name, "acme/app · s")
  assert.equal(item.warn, true)
  assert.match(item.detail, /uncommitted changes/)
  assert.ok(view.objects.some((o) => o.kind === "repo" && o.path === repo), "the repo is listed as before")
  await assert.rejects(storage.remove({ ids: ["worktree:0000000000000000"] }), /Not something clank may delete/)
  const r = await storage.remove({ ids: [item.id] })
  assert.deepEqual(r.removed.map((x) => x.id), [item.id])
  assert.ok(!fs.existsSync(wt.dir) && fs.existsSync(repo))
})

test("discard reverses only reviewed hunks and refuses external and staged edits", { skip: !hasGit }, async t => {
  const { ws, repo, g, git } = workspace()
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }))
  const file = path.join(repo, "README.md")
  fs.writeFileSync(file, "edited\n")
  const patch = g("diff")
  fs.writeFileSync(file, "external\n")
  await assert.rejects(git.discardReviewed(repo, "README.md", patch), /differ/)
  assert.equal(fs.readFileSync(file, "utf8"), "external\n")
  fs.writeFileSync(file, "edited\n")
  await git.discardReviewed(repo, "README.md", patch)
  assert.equal(fs.readFileSync(file, "utf8"), "hi\n")
  fs.writeFileSync(file, "edited\n")
  g("add", "README.md")
  await assert.rejects(git.discardReviewed(repo, "README.md", patch), /staged/)
})
