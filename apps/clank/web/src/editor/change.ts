/** The one change that turns `a` into `b`: what they share at both ends stays, so the cursor and the scroll do too. */
export function smallestChange(a: string, b: string) {
  if (a === b) return undefined
  const max = Math.min(a.length, b.length)
  let from = 0
  while (from < max && a[from] === b[from]) from++
  let end = 0
  while (end < max - from && a[a.length - 1 - end] === b[b.length - 1 - end]) end++
  return { from, to: a.length - end, insert: b.slice(from, b.length - end) }
}

export type LineEnding = "\n" | "\r\n" | "mixed"
/**
 * How a file's lines end. The editor works with \n and puts the file's own back on saving (so what you
 * paste fits in). In a mixed file every \r stays where it was, as a character: saving can't touch it.
 */
export const lineEnding = (text: string): LineEnding => (!text.includes("\r") ? "\n" : /\r(?!\n)|(^|[^\r])\n/.test(text) ? "mixed" : "\r\n")
/** The editor's text (lines ending in \n) as the file has it. */
export const asFile = (text: string, ending: LineEnding) => (ending === "\r\n" ? text.replace(/\n/g, "\r\n") : text)

/** What one more indent is in this file. */
export function indentOf(text: string) {
  const counts = new Map<string, number>()
  let previous = 0
  for (const line of text.slice(0, 100_000).split("\n", 2000)) {
    if (!line.trim()) continue
    if (line[0] === "\t") counts.set("\t", (counts.get("\t") ?? 0) + 1)
    const spaces = /^ */.exec(line)![0].length
    const step = Math.abs(spaces - previous)
    if ([2, 4, 8].includes(step)) counts.set(" ".repeat(step), (counts.get(" ".repeat(step)) ?? 0) + 1)
    previous = spaces
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "  "
}
