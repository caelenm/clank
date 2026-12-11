// clank_file_outline (server/outline.mjs): a file's map with line ranges, so big files are read in parts.
//   node --test apps/clank/tests/outline.test.mjs
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { ctagsOutline, fingerprint, formatOutline, lineCount, outline, regexOutline, MAX_ENTRIES } from "../server/outline.mjs"

const TS = `import { x } from "y"

export interface Options {
  depth: number
}

export async function parse(input: string): Promise<Node> {
  return build(input)
}

export const render = (node: Node) => {
  return node.text
}

export class Printer {
  print(node: Node): string {
    return render(node)
  }
}

const LIMIT = 10
`

test("TypeScript: functions, arrow functions, interfaces, classes and their methods, with line ranges", () => {
  const entries = regexOutline(TS, ".ts")
  assert.deepEqual(
    entries.map((e) => [e.line, e.kind, e.name, e.member]),
    [
      [3, "interface", "Options", false],
      [7, "function", "parse", false],
      [11, "function", "render", false],
      [15, "class", "Printer", false],
      [16, "method", "print", true],
      [21, "const", "LIMIT", false],
    ],
  )
  // A top-level entry ends where the next top-level one starts; a member where the next entry starts.
  const parse = entries.find((e) => e.name === "parse")
  assert.equal(parse.end, 10)
  const printer = entries.find((e) => e.name === "Printer")
  assert.equal(printer.end, 20)
})

test("Python, Go, Rust and Markdown", () => {
  const py = regexOutline("class A:\n    def run(self):\n        pass\n\ndef main():\n    A().run()\n", ".py")
  assert.deepEqual(py.map((e) => [e.kind, e.name, e.member]), [["class", "A", false], ["method", "run", true], ["function", "main", false]])
  const go = regexOutline("package m\n\ntype Server struct {\n}\n\nfunc (s *Server) Start() error {\n}\n\nfunc main() {\n}\n", ".go")
  assert.deepEqual(go.map((e) => e.name), ["Server", "Start", "main"])
  const rs = regexOutline("pub struct App;\nimpl App {\n    pub fn run(&self) {}\n}\nfn main() {}\n", ".rs")
  assert.deepEqual(rs.map((e) => [e.name, e.member]), [["App", false], ["App", false], ["run", true], ["main", false]])
  const md = regexOutline("# Title\n\ntext\n\n## Part one\n\n### Detail\n", ".md")
  assert.deepEqual(md.map((e) => [e.kind, e.name]), [["h1", "Title"], ["h2", "Part one"], ["h3", "Detail"]])
})

test("control flow is not mistaken for a function", () => {
  const c = regexOutline("int main(void) {\n  if (x) {\n  }\n  while (y) {\n  }\n}\n", ".c")
  assert.deepEqual(c.map((e) => e.name), ["main"])
})

test("the text the model reads: header with lines and fingerprint, ranges, a cap with a count", () => {
  const text = formatOutline("/workspace/a.ts", TS, regexOutline(TS, ".ts"))
  const lines = text.split("\n")
  assert.equal(lines[0], `/workspace/a.ts: ${lineCount(TS)} lines, ${Buffer.byteLength(TS)} bytes, fingerprint ${fingerprint(TS)}`)
  assert.match(text, /^7–10\s+function parse$/m)
  assert.match(text, /^    16–20\s+method print$/m)
  assert.match(text, /offset is the first line/)
  const many = Array.from({ length: MAX_ENTRIES + 5 }, (_, i) => ({ line: i + 1, end: i + 1, kind: "function", name: `f${i}`, member: false }))
  assert.match(formatOutline("/x.ts", "a\n".repeat(400), many), /… 5 more entries/)
  assert.match(formatOutline("/x.txt", "plain text\n", []), /No functions, classes or headings found/)
})

test("fingerprint matches the one in opencode's context trim (FNV-1a), so the ledger and disk agree", () => {
  assert.equal(fingerprint(""), "811c9dc5")
  assert.equal(fingerprint("a"), "e40c292c")
  assert.equal(lineCount("a\nb\n"), 2)
  assert.equal(lineCount("a\nb"), 2)
})

test("ctags is used when it answers, and a missing ctags falls back to the regex", () => {
  const json = [
    { _type: "tag", name: "parse", line: 7, end: 9, kind: "function" },
    { _type: "tag", name: "LIMIT", line: 21, kind: "constant" },
    { _type: "tag", name: "local", line: 8, kind: "variable", scope: "parse" },
    { _type: "ptag", name: "JSON_OUTPUT_VERSION" },
  ]
    .map((t) => JSON.stringify(t))
    .join("\n")
  const fake = () => json
  assert.deepEqual(ctagsOutline("/x.ts", fake).map((e) => [e.name, e.end]), [["parse", 9], ["LIMIT", Infinity]])
  const missing = () => {
    throw Object.assign(new Error("spawn ctags ENOENT"), { code: "ENOENT" })
  }
  assert.equal(ctagsOutline("/x.ts", missing), undefined)

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-outline-"))
  const file = path.join(dir, "a.ts")
  fs.writeFileSync(file, TS)
  const r = outline(file, { run: missing })
  assert.equal(r.entries, 6)
  assert.equal(r.lines, lineCount(TS))
  assert.match(r.text, /function parse/)
})
