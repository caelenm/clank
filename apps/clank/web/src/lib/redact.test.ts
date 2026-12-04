// The browser's side of secret scrubbing. The cases match tests/redact.test.mjs, which also checks
// that the two rule blocks are the same; this one proves the TypeScript copy behaves the same.
import { describe, expect, test } from "bun:test"
import { redact } from "./redact"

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

describe("redact", () => {
  test("masks a password or token in anything the UI shows", () => {
    for (const { text, secret } of FIXTURES) {
      const out = redact(text)
      expect(out).not.toContain(secret)
      expect(out).toContain("[redacted]")
    }
  })

  test("leaves ordinary text alone", () => {
    for (const text of [
      "The password is not set.",
      "PWD=/workspace",
      "container: 4g",
      "tokenizer: bpe",
      "input_tokens: 16600",
      "sk-learn is a library",
      "https://github.com/a/b",
      "secretary: hello there",
    ])
      expect(redact(text)).toBe(text)
    expect(redact(undefined)).toBe("")
    expect(redact("")).toBe("")
  })

  test("a private key and a JWT go too", () => {
    expect(redact("-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----")).toBe("[redacted private key]")
    expect(redact("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk")).not.toContain("dBjftJeZ4")
  })
})
