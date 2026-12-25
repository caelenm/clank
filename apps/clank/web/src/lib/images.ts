// The Images page: small pieces without an interface.
import type { ImageShape, Picture } from "./api"

export const MAX_REFERENCES = 4
export const SHAPES: { id: ImageShape; label: string }[] = [
  { id: "auto", label: "Any shape" },
  { id: "square", label: "Square" },
  { id: "landscape", label: "Landscape" },
  { id: "portrait", label: "Portrait" },
]

/** A picture's size with its longer edge at most `max`, in the same proportions. */
export function scaledSize(width: number, height: number, max = 2048) {
  const by = Math.min(1, max / Math.max(width, height))
  return { width: Math.max(1, Math.round(width * by)), height: Math.max(1, Math.round(height * by)), same: by === 1 }
}

/** For screen readers, and wherever a picture needs a name. */
export const pictureLabel = (p: Pick<Picture, "name" | "prompt">) => (p.prompt ? p.prompt.replace(/\s+/g, " ").slice(0, 200) : p.name)
