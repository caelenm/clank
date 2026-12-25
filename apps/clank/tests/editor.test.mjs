// The side panel's editor: what the gateway reads (gateway/editor.mjs), and what clank-files, in the
// server's container, writes (server/clank-files.mjs).
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { CLANK_FILES, createEditor, EDIT_MAX, maskFile } from "../gateway/editor.mjs"
import { isConfigPath } from "../gateway/trust.mjs"
import { run } from "../server/clank-files.mjs"

const SCRIPT = fileURLToPath(new URL("../server/clank-files.mjs", import.meta.url))

/** A workspace with a repo in it, and the editor on it, its writes going through the real script. */
function setup(files = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clank-edit-")))
  const ws = path.join(base, "ws")
  const dir = path.join(ws, "me", "app")
  for (const [name, body] of Object.entries({ "src/a.ts": "export const a = 1\n", ".git/config": "[core]\n", ...files })) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    fs.writeFileSync(path.join(dir, name), body)
  }
  const trust = { renders: 0, render: () => trust.renders++, check: () => ({ needed: true }) }
  const staged = []
  const editor = createEditor({
    workspace: ws,
    trust,
    upload: async (cwd, file, data) => {
      const at = path.join(base, path.basename(file))
      fs.writeFileSync(at, data)
      staged.push([file, at])
    },
    shell: async (cwd, command) => {
      assert.ok(command.startsWith(`${CLANK_FILES} `))
      for (const [from, to] of staged) command = command.replace(from, to)
      const r = spawnSync("sh", ["-c", command.replace(CLANK_FILES, `'${process.execPath}' '${SCRIPT}'`)], { encoding: "utf8", env: { ...process.env, CLANK_WORKSPACE: ws } })
      return { exit: r.status, output: r.stdout + r.stderr }
    },
  })
  return { base, ws, dir, editor, trust, staged, at: (p) => path.join(dir, p), text: (p) => fs.readFileSync(path.join(dir, p), "utf8") }
}
const status = (n) => (e) => e.status === n

test("the tree: one folder at a time, folders first, without .git", () => {
  const { editor, dir } = setup({ "b.txt": "", "a10.txt": "", "a9.txt": "", ".env": "A=1" })
  assert.deepEqual(editor.tree(dir).entries.map((e) => e.name), ["src", ".env", "a9.txt", "a10.txt", "b.txt"])
  assert.deepEqual(editor.tree(dir, "src").entries, [{ name: "a.ts", type: "file" }])
  assert.throws(() => editor.tree(dir, ".git"), status(403))
  assert.throws(() => editor.tree(dir, "b.txt"), /Not a folder/)
})

test("saving: what was opened is replaced, with its mode, and nothing is left behind", async () => {
  const { editor, dir, at, text, staged } = setup({ "run.sh": "#!/bin/sh\r\necho hi\r\n" })
  fs.chmodSync(at("run.sh"), 0o755)
  const opened = editor.open(dir, "run.sh")
  const saved = await editor.save({ dir, path: "run.sh", version: opened.version, text: "\ufeff#!/bin/sh\r\necho 'it''s' $HOME `id` é\r\n" })
  assert.equal(text("run.sh"), "\ufeff#!/bin/sh\r\necho 'it''s' $HOME `id` é\r\n")
  assert.equal(fs.statSync(at("run.sh")).mode & 0o777, 0o755)
  assert.equal(editor.open(dir, "run.sh").version, saved.version)
  assert.deepEqual(fs.readdirSync(dir).sort(), [".git", "run.sh", "src"])
  assert.ok(staged.length && staged.every(([, p]) => !fs.existsSync(p)))
  assert.deepEqual(editor.open(dir, "run.sh", { known: saved.version }), { kind: "text", same: true })
})

test("saving: a file that changed, went away or already exists is never overwritten", async () => {
  const { editor, dir, at, text } = setup()
  const { version } = editor.open(dir, "src/a.ts")
  fs.writeFileSync(at("src/a.ts"), "the agent's\n")
  await assert.rejects(editor.save({ dir, path: "src/a.ts", version, text: "mine" }), (e) => e.status === 409 && e.code === "changed")
  await assert.rejects(editor.save({ dir, path: "src/a.ts", text: "mine" }), status(409))
  await assert.rejects(editor.create({ dir, path: "src/a.ts", text: "mine" }), (e) => e.status === 409 && e.code === "exists")
  assert.equal(text("src/a.ts"), "the agent's\n")
  fs.rmSync(at("src/a.ts"))
  await assert.rejects(editor.save({ dir, path: "src/a.ts", version, text: "mine" }), (e) => e.status === 410 && e.code === "gone")
  assert.ok(!fs.existsSync(at("src/a.ts")))
})

test("new files and folders, renames and deletes", async () => {
  const { editor, dir, at, text } = setup({ "lib/x.ts": "x" })
  await editor.create({ dir, path: "new/deep/b.ts" })
  assert.equal(text("new/deep/b.ts"), "")
  await editor.mkdir({ dir, path: "empty" })
  await editor.move({ dir, from: "src/a.ts", to: "moved/a b's.ts" })
  assert.equal(text("moved/a b's.ts"), "export const a = 1\n")
  await assert.rejects(editor.move({ dir, from: "lib/x.ts", to: "new/deep/b.ts" }), status(409))
  await assert.rejects(editor.move({ dir, from: "lib", to: "lib/in" }), /into itself/)
  await editor.remove({ dir, path: "new" })
  assert.deepEqual([fs.existsSync(at("new")), fs.existsSync(at("lib/x.ts")), fs.existsSync(at("empty"))], [false, true, true])
})

test("security: nothing outside the folder, and nothing of Git's, is read or written", async () => {
  const { editor, dir, base, ws, at } = setup()
  fs.writeFileSync(path.join(base, "secret"), "outside")
  fs.mkdirSync(path.join(ws, "other"))
  fs.writeFileSync(path.join(ws, "other", "f"), "another repo")
  fs.symlinkSync(path.join(base, "secret"), at("link"))
  fs.symlinkSync(base, at("up"))
  fs.symlinkSync(path.join(ws, "other"), at("other"))
  fs.symlinkSync(at(".git"), at("g"))
  fs.symlinkSync("nowhere", at("dangling"))
  assert.deepEqual(editor.tree(dir).entries.map((e) => e.name), ["src"])
  const opened = editor.open(dir, "src/a.ts")
  for (const p of ["link", "up/secret", "other/f", "../../other/f", "g/config", ".git/config", ".GIT/config", "src/../.git/config", path.join(base, "secret"), "a\0b", "", "dangling/x"]) {
    assert.throws(() => editor.open(dir, p), (e) => [400, 403, 404].includes(e.status), `open ${p}`)
    await assert.rejects(editor.save({ dir, path: p, version: opened.version, text: "x" }), undefined, `save ${p}`)
    await assert.rejects(editor.move({ dir, from: p, to: "stolen" }).then(() => editor.open(dir, "stolen")), undefined, `move ${p}`)
    fs.rmSync(at("stolen"), { force: true })
  }
  for (const p of ["up/new", "other/new", "g/hooks/pre-commit", ".git/hooks/pre-commit", "../x", "src/../../x", "/etc/x"]) {
    await assert.rejects(editor.create({ dir, path: p, text: "x" }), undefined, `create ${p}`)
    await assert.rejects(editor.mkdir({ dir, path: p }), undefined, `mkdir ${p}`)
    await assert.rejects(editor.move({ dir, from: "src/a.ts", to: p }), undefined, `move to ${p}`)
  }
  for (const p of [".git", "up/secret", "other/f", "..", "."]) await assert.rejects(editor.remove({ dir, path: p }), undefined, `remove ${p}`)
  for (const d of [base, "/etc", "relative", path.join(ws, "none")]) assert.throws(() => editor.tree(d), undefined, `dir ${d}`)
  assert.equal(fs.readFileSync(path.join(base, "secret"), "utf8"), "outside")
  assert.equal(fs.readFileSync(path.join(ws, "other", "f"), "utf8"), "another repo")
  assert.deepEqual([fs.existsSync(at("src/a.ts")), fs.readdirSync(at(".git"))], [true, ["config"]])
})

test("deleting a link, or a folder with one in it, leaves what it leads to", async () => {
  const { editor, dir, at, text } = setup({ "keep/x": "kept" })
  fs.symlinkSync(at("keep"), at("src/k"))
  fs.symlinkSync(at("keep/x"), at("l"))
  await editor.remove({ dir, path: "l" })
  await editor.remove({ dir, path: "src" })
  assert.equal(text("keep/x"), "kept")
})

test("a pipe in a file's place doesn't hang the gateway", { skip: process.platform === "win32" }, () => {
  const { editor, dir, at } = setup()
  spawnSync("mkfifo", [at("pipe")])
  assert.throws(() => editor.open(dir, "pipe"), /Not a file/)
})

test("secrets: masked, and not to be saved until shown", async () => {
  const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789"
  const { editor, dir, text } = setup({ ".env": `# note\nexport DB = hunter2\nEMPTY=\nPORT=80\n`, "c.ts": `const t = "${secret}"\n`, ".env.example": "DB=change-me\n" })
  const env = editor.open(dir, ".env")
  assert.equal(env.text, "# note\nexport DB = [redacted]\nEMPTY=\nPORT=[redacted]\n")
  assert.deepEqual([env.secret, env.version], [true, undefined])
  assert.ok(!JSON.stringify(editor.open(dir, "c.ts")).includes(secret))
  assert.equal(editor.open(dir, ".env", { known: env.mark }).same, true)
  await assert.rejects(editor.save({ dir, path: ".env", version: env.mark, text: env.text }), status(409))
  const shown = editor.open(dir, ".env", { show: true })
  assert.equal(shown.text, text(".env"))
  await editor.save({ dir, path: ".env", version: shown.version, text: "DB=new\n" })
  assert.equal(text(".env"), "DB=new\n")
  assert.equal(editor.open(dir, ".env.example").secret, undefined)
  assert.equal(maskFile("x.txt", "plain"), "plain")
})

test("what can't be edited: binary, not UTF-8, big and huge files, pictures", async () => {
  const { editor, dir } = setup({ bin: Buffer.from([1, 0, 2]), latin: Buffer.from([0x63, 0xe9]), "big.txt": "a".repeat(EDIT_MAX + 1), "p.png": "x", "p.svg": "<svg/>", "huge.log": Buffer.alloc(11 * 1024 * 1024, 97) })
  assert.deepEqual(["bin", "latin", "huge.log", "p.png", "p.svg"].map((p) => editor.open(dir, p).kind), ["binary", "binary", "large", "image", "text"])
  const big = editor.open(dir, "big.txt")
  assert.deepEqual([big.readonly, big.version, big.text.length], [true, undefined, EDIT_MAX + 1])
  const { version } = editor.open(dir, "src/a.ts")
  await assert.rejects(editor.save({ dir, path: "src/a.ts", version, text: "a".repeat(EDIT_MAX + 1) }), status(413))
})

test("a repo's opencode settings: a hand edit drops the trust it had", async () => {
  const { editor, dir, trust } = setup({ "opencode.json": "{}" })
  const save = async (p) => editor.save({ dir, path: p, version: editor.open(dir, p).version, text: "{ }" })
  assert.deepEqual([(await save("src/a.ts")).trust, trust.renders], [false, 0])
  assert.deepEqual([(await save("opencode.json")).trust, trust.renders], [true, 1])
  await editor.create({ dir, path: ".opencode/plugins/x.ts", text: "" })
  await editor.move({ dir, from: ".opencode", to: "old" })
  await editor.move({ dir, from: "old", to: ".claude" })
  assert.equal(trust.renders, 4)
  assert.deepEqual([".codex/skills/a/SKILL.md", "a/OpenCode.jsonc", "src/opencode.ts", "docs/claude"].map(isConfigPath), [true, true, false, false])
})

test("what TypeScript needs: imports, theirs, and tsconfig's shortcuts, never outside", () => {
  const { editor, dir, base, at } = setup({
    "src/main.tsx": `import a from "./a"\nimport { b } from './b.js'\nimport x from "react"\nimport "@/util/c"\nimport o from "../../../../outside"\nimport l from "./leak"`,
    "src/b.ts": `export * from "./dir"\nimport "./main"`,
    "src/dir/index.ts": "export const b = 1",
    "src/util/c.ts": `const key = "ghp_abcdefghijklmnopqrstuvwxyz0123456789"`,
    "tsconfig.json": `{ // shortcuts\n "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"], "bad": ["../../../x"] }, } }`,
  })
  fs.writeFileSync(path.join(base, "outside.ts"), "secret")
  fs.symlinkSync(path.join(base, "outside.ts"), at("src/leak.ts"))
  const r = editor.related(dir, "src/main.tsx")
  assert.deepEqual(r.files.map((f) => f.path).sort(), ["src/a.ts", "src/b.ts", "src/dir/index.ts", "src/util/c.ts"])
  assert.ok(!JSON.stringify(r).includes("ghp_abc"))
  assert.deepEqual(r.paths, { "@/*": ["src/*"], bad: [] })
})

test("a file made to be slow to look through doesn't hold the gateway up", () => {
  const n = 500 * 1024
  const { editor, dir } = setup({ ".env": "\n".repeat(n), ".env.b": " ".repeat(n), ".env.c": "a".repeat(n), "x.ts": `import${" ".repeat(n)}`, "y.ts": "import ".repeat(n / 7), "z.ts": `from "${"a".repeat(n)}`, "tsconfig.json": "/*".repeat(n / 2) })
  const start = performance.now()
  for (const p of [".env", ".env.b", ".env.c"]) editor.open(dir, p)
  for (const p of ["x.ts", "y.ts", "z.ts"]) assert.deepEqual(editor.related(dir, p).files, [])
  assert.ok(performance.now() - start < 5000, `${Math.round(performance.now() - start)} ms`)
})

test("clank-files answers in one line, whatever it is given", () => {
  const { ws } = setup()
  assert.match(run("format", {}, ws).error, /usage/)
  assert.match(run("save", {}, ws).error, /absolute/)
  const r = spawnSync(process.execPath, [SCRIPT, "save", "not json"], { encoding: "utf8" })
  assert.match(JSON.parse(r.stdout).error, /JSON/)
})
