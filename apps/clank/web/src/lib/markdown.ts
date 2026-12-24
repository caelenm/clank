// Assistant Markdown: marked -> DOMPurify. Code blocks get a header with the language and a copy
// button; Shiki highlights them once its (lazily loaded) highlighter is ready.
import { Marked } from "marked"
import DOMPurify from "dompurify"
import { redact } from "./redact"
import type { HighlighterCore } from "shiki/core"

const marked = new Marked({ gfm: true, breaks: false })

const escape = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")

marked.use({
  renderer: {
    code({ text, lang }) {
      const language = (lang ?? "").trim().split(/\s+/)[0].toLowerCase()
      return (
        `<div class="codeblock" data-lang="${escape(language)}"><div class="bar"><span>${escape(language || "text")}</span>` +
        `<button class="copy" data-copy>Copy</button></div><pre><code>${escape(text)}</code></pre></div>`
      )
    },
    link({ href, title, tokens }) {
      const text = this.parser.parseInline(tokens)
      return `<a href="${escape(href)}" target="_blank" rel="noopener noreferrer"${title ? ` title="${escape(title)}"` : ""}>${text}</a>`
    },
  },
})

DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A") {
    node.setAttribute("target", "_blank")
    node.setAttribute("rel", "noopener noreferrer")
  }
})

export function renderMarkdown(text: string) {
  // Before marked, so code blocks, highlights and the copy button all carry the scrubbed text.
  const html = marked.parse(redact(text), { async: false }) as string
  return DOMPurify.sanitize(html, { ADD_ATTR: ["target", "data-copy", "data-lang"] })
}

// ---------------------------------------------------------------------------------------------
// Highlighting

const LANGS: Record<string, () => Promise<unknown>> = {
  ts: () => import("shiki/langs/typescript.mjs"),
  typescript: () => import("shiki/langs/typescript.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  js: () => import("shiki/langs/javascript.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  jsonc: () => import("shiki/langs/jsonc.mjs"),
  py: () => import("shiki/langs/python.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  sh: () => import("shiki/langs/shellscript.mjs"),
  bash: () => import("shiki/langs/shellscript.mjs"),
  shell: () => import("shiki/langs/shellscript.mjs"),
  console: () => import("shiki/langs/shellscript.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  rs: () => import("shiki/langs/rust.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
  yml: () => import("shiki/langs/yaml.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  md: () => import("shiki/langs/markdown.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  diff: () => import("shiki/langs/diff.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  java: () => import("shiki/langs/java.mjs"),
  c: () => import("shiki/langs/c.mjs"),
  cpp: () => import("shiki/langs/cpp.mjs"),
  dockerfile: () => import("shiki/langs/dockerfile.mjs"),
}
const ALIAS: Record<string, string> = {
  ts: "typescript", js: "javascript", py: "python", sh: "shellscript", bash: "shellscript", shell: "shellscript",
  console: "shellscript", rs: "rust", yml: "yaml", md: "markdown",
}

let highlighter: Promise<HighlighterCore> | undefined
const loaded = new Set<string>()

function getHighlighter() {
  highlighter ??= (async () => {
    const [{ createHighlighterCore }, { createJavaScriptRegexEngine }, theme] = await Promise.all([
      import("shiki/core"),
      import("shiki/engine/javascript"),
      import("shiki/themes/dark-plus.mjs"),
    ])
    return createHighlighterCore({ themes: [theme.default], langs: [], engine: createJavaScriptRegexEngine() })
  })()
  return highlighter
}

// Bound the in-memory cache both by count and by the size of each block.
const highlights = new Map<string, string>()

/** Highlights the code blocks inside `root` in place. Safe to call repeatedly. */
export async function highlightWithin(root: HTMLElement) {
  const blocks = [...root.querySelectorAll<HTMLElement>(".codeblock[data-lang]:not([data-hl])")]
  for (const block of blocks) {
    const lang = block.dataset.lang ?? ""
    if (!LANGS[lang]) {
      block.dataset.hl = "none"
      continue
    }
    const hl = await getHighlighter()
    const id = ALIAS[lang] ?? lang
    if (!loaded.has(id)) {
      const mod = (await LANGS[lang]()) as { default: Parameters<HighlighterCore["loadLanguage"]>[0] }
      await hl.loadLanguage(mod.default)
      loaded.add(id)
    }
    const code = block.querySelector("code")?.textContent ?? ""
    const pre = block.querySelector("pre")
    if (!pre || block.dataset.hl) continue
    if (code.length > 50_000) {
      block.dataset.hl = "plain"
      continue
    }
    const key = id + "\n" + code
    let html = highlights.get(key)
    if (!html) {
      html = DOMPurify.sanitize(hl.codeToHtml(code, { lang: id, theme: "dark-plus" }))
      if (html.length <= 64_000) {
        if (highlights.size >= 64) highlights.delete(highlights.keys().next().value!)
        highlights.set(key, html)
      }
    }
    const wrapper = document.createElement("div")
    wrapper.innerHTML = html
    const shiki = wrapper.firstElementChild
    if (shiki) pre.replaceWith(shiki)
    block.dataset.hl = "1"
  }
}

/** Delegated click handler for the copy buttons that renderMarkdown emits. */
export function handleCopyClick(event: MouseEvent) {
  const button = (event.target as HTMLElement).closest<HTMLElement>("[data-copy]")
  if (!button) return
  const code = button.closest(".codeblock")?.querySelector("code, pre")?.textContent ?? ""
  void copyText(code).then(() => {
    button.textContent = "Copied"
    setTimeout(() => (button.textContent = "Copy"), 1200)
  })
}

export async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    // Plain http on a LAN address is not a secure context, so the Clipboard API may be missing.
    const area = document.createElement("textarea")
    area.value = text
    area.style.position = "fixed"
    area.style.opacity = "0"
    document.body.appendChild(area)
    area.select()
    document.execCommand("copy")
    area.remove()
  }
}
