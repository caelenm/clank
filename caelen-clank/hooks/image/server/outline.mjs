// clank_file_outline: a map of one file (its functions, classes, types and headings with their line ranges) so the
// agent can read a file bigger than its context window a part at a time instead of all at once. Universal Ctags when
// it is installed (the image has it), otherwise a regex for the common languages. No dependencies.
import fs from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"

/** The most entries shown; the rest are counted. */
export const MAX_ENTRIES = 300

/**
 * A short, stable fingerprint of a file's content (FNV-1a over UTF-16 code units). The same function as in
 * opencode's context trim (patches/0007), so the agent can match the ledger's "last written … (fingerprint)" to disk.
 */
export function fingerprint(text) {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193)
  return (hash >>> 0).toString(16).padStart(8, "0")
}

export const lineCount = (text) => (text ? text.split("\n").length - (text.endsWith("\n") ? 1 : 0) : 0)

// Declarations by language family, matched on one line. Only the first capture that is set is the name.
const PATTERNS = [
  // JavaScript / TypeScript: top level and class members.
  { exts: [".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx"], re: /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function\*?|class|interface|type|enum|namespace)\s+([A-Za-z_$][\w$]*)/, kind: (m) => m[1].replace("*", ""), name: (m) => m[2] },
  { exts: [".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx"], re: /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/, kind: () => "function", name: (m) => m[1] },
  { exts: [".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx"], re: /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/, kind: () => "const", name: (m) => m[1] },
  { exts: [".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx"], re: /^\s{2,4}(?:(?:public|private|protected|static|readonly|async|override|get|set)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\([^)]*\)\s*(?::[^{]+)?\{\s*$/, kind: () => "method", name: (m) => m[1], member: true },
  // Python
  { exts: [".py", ".pyi"], re: /^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)/, kind: (m) => (m[1] ? "method" : "function"), name: (m) => m[2], member: (m) => Boolean(m[1]) },
  { exts: [".py", ".pyi"], re: /^(\s*)class\s+([A-Za-z_]\w*)/, kind: () => "class", name: (m) => m[2], member: (m) => Boolean(m[1]) },
  // Go
  { exts: [".go"], re: /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/, kind: () => "func", name: (m) => m[1] },
  { exts: [".go"], re: /^type\s+([A-Za-z_]\w*)\s+(struct|interface)/, kind: (m) => m[2], name: (m) => m[1] },
  // Rust
  { exts: [".rs"], re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(fn|struct|enum|trait|impl|mod|type)\s+([A-Za-z_][\w]*)/, kind: (m) => m[1], name: (m) => m[2], member: (m) => /^\s/.test(m.input) },
  // Java, Kotlin, C#, C, C++: types, and functions defined at the start of a line or one indent in.
  { exts: [".java", ".kt", ".cs", ".c", ".h", ".cc", ".cpp", ".hpp", ".swift"], re: /^\s*(?:(?:public|private|protected|internal|static|final|abstract|sealed|data|open)\s+)*(class|interface|struct|enum|record|object|protocol)\s+([A-Za-z_]\w*)/, kind: (m) => m[1], name: (m) => m[2] },
  { exts: [".java", ".kt", ".cs", ".c", ".h", ".cc", ".cpp", ".hpp", ".swift"], re: /^\s{0,4}(?:(?:public|private|protected|internal|static|final|abstract|override|virtual|inline|func|fun)\s+)*[\w<>\[\],:*& ]*?\b([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:const\s*)?(?:->\s*[\w<>:&* ]+)?\s*\{\s*$/, kind: () => "function", name: (m) => m[1] },
  // Shell
  { exts: [".sh", ".bash", ".zsh"], re: /^(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\)\s*\{/, kind: () => "function", name: (m) => m[1] },
  // Markdown, CSS and HTML landmarks
  { exts: [".md", ".markdown", ".mdx"], re: /^(#{1,6})\s+(.+?)\s*#*\s*$/, kind: (m) => `h${m[1].length}`, name: (m) => m[2] },
  { exts: [".css", ".scss", ".less"], re: /^([^\s{}@][^{}]*?)\s*\{\s*$/, kind: () => "rule", name: (m) => m[1] },
  { exts: [".html", ".htm", ".vue", ".svelte"], re: /^\s*<(script|style|template|section|header|main|footer|nav|form)\b[^>]*?(?:\sid="([^"]+)")?/, kind: (m) => m[1], name: (m) => m[2] ?? `<${m[1]}>` },
]

const KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "return", "else", "do", "try", "with", "when", "foreach", "sizeof"])

/** Entries by regex: { line, end, kind, name, member }. `end` is the line before the next entry at the same level. */
export function regexOutline(text, ext) {
  const patterns = PATTERNS.filter((p) => p.exts.includes(ext))
  if (!patterns.length) return []
  const lines = text.split("\n")
  const out = []
  lines.forEach((line, i) => {
    for (const p of patterns) {
      const m = line.match(p.re)
      if (!m) continue
      const name = String(p.name(m) ?? "").trim()
      if (!name || KEYWORDS.has(name)) continue
      const member = typeof p.member === "function" ? p.member(m) : Boolean(p.member)
      out.push({ line: i + 1, kind: p.kind(m), name: name.slice(0, 80), member })
      break
    }
  })
  return withEnds(out, lines.length)
}

function withEnds(entries, total) {
  return entries.map((e, i) => {
    const next = entries.slice(i + 1).find((n) => e.member || !n.member)
    return { ...e, end: e.end ?? (next ? Math.max(e.line, next.line - 1) : total) }
  })
}

/** Entries by Universal Ctags, or undefined when it is missing or fails. */
export function ctagsOutline(file, run = execFileSync) {
  let out
  try {
    out = run("ctags", ["--output-format=json", "--fields=+nKeZ", "--sort=no", "-f", "-", file], { encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 32 * 1024 * 1024 })
  } catch {
    return undefined
  }
  const entries = []
  for (const line of String(out).split("\n")) {
    if (!line.trim()) continue
    let tag
    try {
      tag = JSON.parse(line)
    } catch {
      continue
    }
    if (tag._type !== "tag" || !tag.line) continue
    if (["variable", "local", "parameter", "label"].includes(tag.kind) && tag.scope) continue
    entries.push({ line: tag.line, end: tag.end, kind: tag.kind ?? "tag", name: String(tag.name).slice(0, 80), member: Boolean(tag.scope) })
  }
  entries.sort((a, b) => a.line - b.line)
  return entries.length ? withEnds(entries, Infinity) : undefined
}

/** The outline as text the model reads: a header, then one entry per line with its line range. */
export function formatOutline(file, text, entries, max = MAX_ENTRIES) {
  const total = lineCount(text)
  const header = `${file}: ${total} lines, ${Buffer.byteLength(text)} bytes, fingerprint ${fingerprint(text)}`
  if (!entries.length)
    return `${header}\nNo functions, classes or headings found. Read it in parts with the read tool's offset and limit (about 200 lines each).`
  const shown = entries.slice(0, max).map((e) => {
    const end = Math.min(e.end ?? total, total)
    const range = end > e.line ? `${e.line}–${end}` : `${e.line}`
    return `${e.member ? "    " : ""}${range.padEnd(e.member ? 9 : 13)} ${e.kind} ${e.name}`
  })
  const more = entries.length > max ? [`… ${entries.length - max} more entries; read the file by line range to see them`] : []
  return [header, ...shown, ...more, "Read a part with the read tool: offset is the first line, limit the number of lines."].join("\n")
}

/** The outline of `real` (an absolute path already checked to be in the workspace). */
export function outline(real, { run } = {}) {
  const stat = fs.statSync(real)
  if (stat.size > 64 * 1024 * 1024) throw new Error(`${real} is ${stat.size} bytes: too big to outline`)
  const text = fs.readFileSync(real, "utf8")
  const entries = ctagsOutline(real, run) ?? regexOutline(text, path.extname(real).toLowerCase())
  return { text: formatOutline(real, text, entries), entries: entries.length, lines: lineCount(text), fingerprint: fingerprint(text) }
}
