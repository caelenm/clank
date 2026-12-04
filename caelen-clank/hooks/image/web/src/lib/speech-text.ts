// What the speaker icon reads: a reply's Markdown turned into plain sentences, then cut into
// pieces short enough to synthesize quickly (the first one plays while the next are made).
// No DOM, so `bun test` covers it.

/** Markdown -> plain text for reading aloud. Fenced code is replaced, markup is dropped. */
export function speechText(markdown: string): string {
  let s = markdown.replace(/\r\n?/g, "\n")
  // Fenced code blocks (``` or ~~~), closed or still open at the end.
  s = s.replace(/^(```|~~~)[^\n]*\n[\s\S]*?(?:^\1[^\n]*$|(?![\s\S]))/gm, "\nCode block omitted.\n")
  // Indented code (4 spaces after a blank line).
  s = s.replace(/(^|\n\n)((?: {4}|\t)[^\n]*(?:\n(?: {4}|\t)[^\n]*)*)/g, "$1Code block omitted.")
  // HTML tags and comments.
  s = s.replace(/<!--[\s\S]*?-->/g, "").replace(/<\/?[a-zA-Z][^>]*>/g, "")
  // Images: their alt text; links: their text.
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1")
  s = s.replace(/^\s*\[[^\]]+\]:\s*\S+.*$/gm, "")
  // Bare URLs read badly: say just the host.
  s = s.replace(/\bhttps?:\/\/([^\s/)]+)[^\s)]*/g, "$1")
  // Tables: drop separator rows, turn cells into a list.
  s = s.replace(/^[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*(\|[ \t]*:?-{3,}:?[ \t]*)*\|?[ \t]*$/gm, "")
  s = s.replace(/^[ \t]*\|(.*)\|[ \t]*$/gm, (_, row: string) => row.split("|").map((c) => c.trim()).filter(Boolean).join(", ") + ".")
  // Headings, quotes, list markers, rules.
  s = s.replace(/^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/gm, "$1.")
  s = s.replace(/^\s{0,3}>\s?/gm, "")
  s = s.replace(/^\s*[-*+]\s+\[[ xX]\]\s+/gm, "")
  s = s.replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, "")
  s = s.replace(/^\s*([-*_])(\s*\1){2,}\s*$/gm, "")
  // Emphasis and strike; inline code keeps its text.
  s = s.replace(/\*\*(.+?)\*\*/g, "$1").replace(/(?<!\w)__(.+?)__(?!\w)/g, "$1").replace(/\*(?=\S)(.+?)(?<=\S)\*/g, "$1").replace(/(?<!\w)_(?=\S)(.+?)(?<=\S)_(?!\w)/g, "$1").replace(/~~(.+?)~~/g, "$1")
  s = s.replace(/`([^`]+)`/g, "$1")
  // Lines that end without punctuation become sentences, so the voice pauses.
  s = s
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => (/[.!?:;,…]$/.test(l) ? l : l + "."))
    .join(" ")
  return s.replace(/\s+/g, " ").replace(/\.\.+/g, ".").replace(/\s+([.,!?;:])/g, "$1").trim()
}

/** Splits text into sentence-sized pieces of at most `max` characters. */
export function speechChunks(text: string, max = 300): string[] {
  // A sentence ends at . ! ? or … followed by a space (so "report.pdf" and "v1.2" stay whole).
  const sentences = text.split(/(?<=[.!?…]["')\]]*)\s+/).map((s) => s.trim()).filter(Boolean)
  const out: string[] = []
  let cur = ""
  const push = (s: string) => {
    if (!cur) cur = s
    else if (cur.length + 1 + s.length <= max) cur += " " + s
    else {
      out.push(cur)
      cur = s
    }
  }
  for (const sentence of sentences) {
    if (sentence.length <= max) {
      push(sentence)
      continue
    }
    // A very long sentence: break at commas, then at spaces.
    for (const part of sentence.split(/(?<=[,;:])\s+/)) {
      if (part.length <= max) push(part)
      else for (let i = 0; i < part.length; ) {
        let end = Math.min(part.length, i + max)
        if (end < part.length) {
          const space = part.lastIndexOf(" ", end)
          if (space > i) end = space
        }
        push(part.slice(i, end).trim())
        i = end
      }
    }
  }
  if (cur) out.push(cur)
  return out
}
