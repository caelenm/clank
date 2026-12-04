// Storage, for Settings → Internet & sandbox → Storage: the top few objects by size, and what a
// selection adds up to. Kept out of the component so `bun test src` can check it.
export const TOP = 10

/** The biggest k, since the panel's job is "what is taking the space". */
export function topBySize<T extends { size: number }>(objects: readonly T[], k = TOP): T[] {
  return [...objects].sort((a, b) => b.size - a.size).slice(0, Math.max(0, k))
}

/** Bytes across the objects whose ids are in the selection. */
export function bytesOf(objects: readonly { id: string; size: number }[], ids: Iterable<string>): number {
  const want = new Set(ids)
  let total = 0
  for (const o of objects) if (want.has(o.id)) total += o.size
  return total
}
