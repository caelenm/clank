// Unit tests for secret scrubbing: node --test apps/clank/tests/redact.test.mjs
//
// The cases are the ones the web UI is held to as well (web/src/lib/redact.test.ts): a password in
// a command, a token in a URL, an Authorization header, a key in an env dump. The last test keeps
// the two rule blocks identical, so a fix in one file can't quietly miss the other.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { redact, redactChat, looksSecret } from "../gateway/redact.mjs"

const GH = "gh" + "p_" + "a".repeat(24)
const FIXTURES = [
  { text: `curl -H "Authorization: Bearer abcdef123456" https://llm/v1`, secret: "abcdef123456" },
  { text: `git clone https://user:${GH}@github.com/a/b.git`, secret: GH },
  { text: "mysql --password=hunter2 mydb", secret: "hunter2" },
  { text: "PASSWORD='Xk9vQ2mZ7pL4rT8w' node start.js", secret: "Xk9vQ2mZ7pL4rT8w" },
  { text: '{"token": "abcdef1234567890"}', secret: "abcdef1234567890" },
  { text: "sshpass -p s3cretpass rsync ./x host:", secret: "s3cretpass" },
  { text: "docker run -e OPENCODE_SERVER_PASSWORD=Zq81Kd0mPx example", secret: "Zq81Kd0mPx" },
  { text: "postgres://admin:pa55w0rd@db:5432/app", secret: "pa55w0rd" },
]

test("redact: a password or token in anything clank shows is masked", () => {
  for (const { text, secret } of FIXTURES) {
    const out = redact(text)
    assert.ok(!out.includes(secret), `still has the secret: ${out}`)
    assert.match(out, /\[redacted\]/, out)
  }
})

test("redact: ordinary text is left alone", () => {
  for (const text of [
    "The password is not set.",
    "PWD=/workspace",
    "container: 4g",
    "tokenizer: bpe",
    "input_tokens: 16600",
    "sk-learn is a library",
    "https://github.com/a/b",
    "secretary: hello there",
    "npm test ran in 1.2s",
  ]) {
    assert.equal(redact(text), text)
  }
  assert.equal(redact(""), "")
  assert.equal(redact(undefined), undefined)
})

test("redact: a private key, a JWT and an AWS key go too", () => {
  const pem = "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----"
  assert.equal(redact(pem), "[redacted private key]")
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk"
  assert.ok(!redact(jwt).includes("dBjftJeZ4"))
  assert.equal(redact("AKIAIOSFODNN7EXAMPLE"), "AKIA[redacted]")
})

test("redact: a long line, or one made to be slow, doesn't hold the gateway up", () => {
  const n = 1024 * 1024
  for (const piece of ["a", "aB3+x/Zq9", "a.b-c+", "token", "eyJaaaaaaaa-", "eyJaaaaaaaa.", "-----BEGIN PRIVATE KEY-----", "a://b:", "token=", " --token", "Bearer ", "Authorization:", " "]) {
    const text = piece.repeat(n / piece.length)
    const start = performance.now()
    redact(text)
    const ms = performance.now() - start
    assert.ok(ms < 5000, `${piece}: ${Math.round(ms)} ms for 1 MB`)
  }
})

test("looksSecret: what a memory is refused for", () => {
  assert.ok(looksSecret(GH))
  assert.ok(looksSecret("password=Xk9vQ2mZ7pL4rT8w"))
  assert.ok(!looksSecret("The user prefers uv over pip"))
})

test("the web copy's rules are the same rules", () => {
  const block = (file) => {
    const text = fs.readFileSync(file, "utf8")
    const m = /\/\/ RULES-BEGIN\n([\s\S]*?)\/\/ RULES-END/.exec(text)
    assert.ok(m, `no RULES block in ${file}`)
    return m[1].trim()
  }
  const here = path.join(import.meta.dirname, "..")
  assert.equal(block(path.join(here, "web/src/lib/redact.ts")), block(path.join(here, "gateway/redact.mjs")))
})

test("redactChat: a conversation for an outside summarizer loses its secrets and pictures, and nothing else", () => {
  const calls = FIXTURES.map(({ text }, i) => ({ id: `call_${i}`, type: "function", function: { name: "shell", arguments: JSON.stringify({ command: text }) } }))
  const body = {
    model: "m",
    stream: true,
    tools: [{ type: "function", function: { name: "shell" } }],
    messages: [
      { role: "user", content: `Deploy it. ${FIXTURES[1].text}` },
      { role: "assistant", content: null, reasoning_content: `The key is ${GH}`, reasoning_details: [{ data: GH }], tool_calls: calls },
      ...FIXTURES.map(({ text }, i) => ({ role: "tool", tool_call_id: `call_${i}`, content: text })),
      { role: "assistant", content: "x", tool_calls: [{ id: "call_9", type: "function", function: { name: "login", arguments: '{"token":"plainvalue1","max_tokens":4096,"note":"token budget"}' } }] },
      { role: "user", content: [{ type: "text", text: "-----BEGIN RSA PRIVATE KEY-----\nMIIcut" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] },
    ],
  }
  const before = JSON.stringify(body)
  const out = redactChat(body)
  const text = JSON.stringify(out)
  for (const { secret } of FIXTURES) assert.ok(!text.includes(secret), secret)
  for (const gone of [GH, "plainvalue1", "MIIcut", "base64,AAAA", "reasoning_details"]) assert.ok(!text.includes(gone), gone)
  // Every call still parses and keeps its id; plain text, tools and the caller's own copy are untouched.
  for (const m of out.messages) for (const c of m.tool_calls ?? []) JSON.parse(c.function.arguments)
  assert.deepEqual(out.messages[1].tool_calls.map((c) => c.id), calls.map((c) => c.id))
  assert.deepEqual(JSON.parse(out.messages.at(-2).tool_calls[0].function.arguments), { token: "[redacted]", max_tokens: 4096, note: "token budget" })
  assert.match(out.messages[0].content, /^Deploy it\. git clone/)
  assert.deepEqual([out.model, out.stream, out.tools], [body.model, true, body.tools])
  assert.equal(JSON.stringify(body), before)
})
