import { createSignal } from "solid-js"

/** Bumped after /image makes an image, so the open transcript shows it. */
export const [imagesVersion, bumpImages] = createSignal(0)
