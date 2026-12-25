// Suggestions for languages CodeMirror has none for: the words in the files you have open.
import type { CompletionContext, CompletionResult } from "@codemirror/autocomplete"

const WORD = /[\p{L}_$][\p{L}\p{N}_$-]{2,59}/gu
const SCAN = 400_000

/** Words of the texts, the ones nearest `pos` in the first text first; without the one being typed. */
export function wordsIn(texts: string[], pos: number, typing: string, limit = 2000) {
  const found = new Map<string, number>()
  texts.forEach((text, i) => {
    const start = i === 0 ? Math.max(0, pos - SCAN / 2) : 0
    for (const m of text.slice(start, start + SCAN).matchAll(WORD)) {
      const word = m[0].replace(/-+$/, "")
      const at = start + m.index
      if (i === 0 && at <= pos && pos <= at + m[0].length) continue
      const far = i === 0 ? Math.abs(at - pos) : SCAN + i
      if (word !== typing && word.length > 2 && far < (found.get(word) ?? Infinity)) found.set(word, far)
    }
  })
  return [...found].sort((a, b) => a[1] - b[1]).slice(0, limit).map(([word]) => word)
}

export const wordSource =
  (others: () => string[]) =>
  (context: CompletionContext): CompletionResult | null => {
    const typed = context.matchBefore(/[\p{L}_$][\p{L}\p{N}_$-]*/u)
    if (!context.explicit && (!typed || typed.to - typed.from < 2)) return null
    const mine = context.state.doc.toString()
    let words = wordsIn([mine, ...others()], context.pos, typed?.text ?? "")
    // A language with suggestions of its own has this file's names already: only the other files' are new.
    if (context.state.languageDataAt("autocomplete", context.pos).length > 1) {
      const known = new Set(wordsIn([mine], context.pos, "", Infinity))
      words = words.filter((w) => !known.has(w))
    }
    return { from: typed?.from ?? context.pos, options: words.map((label, i) => ({ label, type: "text", boost: -1 - Math.min(90, i / 20) })), validFor: /^[\p{L}\p{N}_$-]*$/u }
  }
