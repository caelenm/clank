import { createSignal, onCleanup } from "solid-js"

export function createMediaQuery(query: string) {
  const mql = window.matchMedia(query)
  const [matches, setMatches] = createSignal(mql.matches)
  const on = (e: MediaQueryListEvent) => setMatches(e.matches)
  mql.addEventListener("change", on)
  onCleanup(() => mql.removeEventListener("change", on))
  return matches
}
