/**
 * The /image command: "/image [--n 2] [--size 1024x1536] prompt". The gateway generates the image
 * with the image endpoint (Settings → Model endpoints); no text model sees the prompt or the
 * result, so it uses nothing from a text model's allowance. Mirrors gateway/image.mjs.
 */
export function parseImageCommand(text: string): { prompt: string; n: number; size?: string } | undefined {
  const m = /^\/image(?:\s+([\s\S]*))?$/.exec(text.trim())
  if (!m) return undefined
  let rest = (m[1] ?? "").trim()
  let n = 1
  let size: string | undefined
  for (;;) {
    const opt = /^--(n|size)[\s=]+(\S+)\s*/.exec(rest)
    if (!opt) break
    if (opt[1] === "n") n = Number(opt[2])
    else size = opt[2]
    rest = rest.slice(opt[0].length)
  }
  return { prompt: rest, n, ...(size ? { size } : {}) }
}

/** Where each generated image goes in a transcript: after the last message made before it (-1: first). */
export function placeImages<T extends { time: number }>(messageTimes: number[], images: T[]): Map<number, T[]> {
  const ms = (t: number) => (t > 0 && t < 1e12 ? t * 1000 : t)
  const out = new Map<number, T[]>()
  for (const img of images) {
    let at = -1
    messageTimes.forEach((t, i) => {
      if (ms(t) <= img.time) at = i
    })
    out.set(at, [...(out.get(at) ?? []), img])
  }
  return out
}
