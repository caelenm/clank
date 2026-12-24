// Line icons (24px grid, 1.75 stroke), drawn for clank.
import type { JSX } from "solid-js"
import { GLYPH_ARC, GLYPH_SQUARE, GLYPH_STROKE } from "../lib/glyph-path"

// Functions, not elements: a JSX element is one DOM node, and reusing it would move it.
const paths: Record<string, () => JSX.Element> = {
  sidebar: () => (
    <>
      <rect x="3" y="4.5" width="18" height="15" rx="2.5" />
      <path d="M8.5 4.5v15" />
    </>
  ),
  plus: () => <path d="M12 5v14M5 12h14" />,
  "eye-off": () => (
    <>
      <path d="M3 3l18 18" />
      <path d="M10.6 5.1A10.6 10.6 0 0 1 12 5c6 0 9.5 7 9.5 7a17 17 0 0 1-3.2 4.1M6.6 6.6C4 8.3 2.5 12 2.5 12s3.5 7 9.5 7a9.7 9.7 0 0 0 5.4-1.6" />
      <path d="M9.9 9.9a3 3 0 0 0 4.2 4.2" />
    </>
  ),
  search: () => (
    <>
      <circle cx="11" cy="11" r="6.5" />
      <path d="m20 20-4.2-4.2" />
    </>
  ),
  more: () => (
    <>
      <circle cx="5.5" cy="12" r="1.1" fill="currentColor" />
      <circle cx="12" cy="12" r="1.1" fill="currentColor" />
      <circle cx="18.5" cy="12" r="1.1" fill="currentColor" />
    </>
  ),
  settings: () => (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </>
  ),
  shield: () => <path d="M12 3 5 6v5c0 4.5 3 8.3 7 10 4-1.7 7-5.5 7-10V6l-7-3z" />,
  chart: () => <path d="M4 20V10M10 20V4M16 20v-7M22 20H2" />,
  box: () => (
    <>
      <path d="m21 7.5-9-4.5-9 4.5v9l9 4.5 9-4.5z" />
      <path d="m3 7.5 9 4.5 9-4.5M12 12v9" />
    </>
  ),
  repo: () => (
    <>
      <path d="M5 4.5A1.5 1.5 0 0 1 6.5 3H19v15H6.5A1.5 1.5 0 0 0 5 19.5z" />
      <path d="M5 19.5A1.5 1.5 0 0 0 6.5 21H19v-3" />
    </>
  ),
  branch: () => (
    <>
      <circle cx="6" cy="5.5" r="2.2" />
      <circle cx="6" cy="18.5" r="2.2" />
      <circle cx="18" cy="7.5" r="2.2" />
      <path d="M6 7.7v8.6M18 9.7c0 4-6 3.5-11 6.8" />
    </>
  ),
  terminal: () => (
    <>
      <rect x="3" y="4.5" width="18" height="15" rx="2.5" />
      <path d="m7 10 3 2.5L7 15M12.5 15H17" />
    </>
  ),
  panel: () => (
    <>
      <rect x="3" y="4.5" width="18" height="15" rx="2.5" />
      <path d="M14.5 4.5v15" />
    </>
  ),
  globe: () => (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18M12 3c2.5 2.7 3.8 5.7 3.8 9s-1.3 6.3-3.8 9c-2.5-2.7-3.8-5.7-3.8-9S9.5 5.7 12 3z" />
    </>
  ),
  caret: () => <path d="m6 9 6 6 6-6" />,
  chevron: () => <path d="m9 6 6 6-6 6" />,
  check: () => <path d="m5 12.5 4.5 4.5L19 7.5" />,
  x: () => <path d="M6 6l12 12M18 6 6 18" />,
  arrowLeft: () => <path d="M19 12H5M11 6l-6 6 6 6" />,
  arrowRight: () => <path d="M5 12h14M13 6l6 6-6 6" />,
  play: () => <path d="M7.5 5.2v13.6L18.5 12z" />,
  phone: () => (
    <>
      <rect x="7" y="3" width="10" height="18" rx="2.2" />
      <path d="M11 18h2" />
    </>
  ),
  arrowUp: () => <path d="M12 19V5M6 11l6-6 6 6" />,
  enter: () => <path d="M20 5v7a3 3 0 0 1-3 3H5m0 0 4-4m-4 4 4 4" />,
  stop: () => <rect x="7" y="7" width="10" height="10" rx="1.5" fill="currentColor" stroke="none" />,
  mic: () => (
    <>
      <rect x="9" y="3" width="6" height="11" rx="3" />
      <path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21" />
    </>
  ),
  paperclip: () => <path d="m20 11.5-7.8 7.8a5 5 0 0 1-7-7l8.2-8.2a3.3 3.3 0 0 1 4.7 4.7l-8.2 8.2a1.7 1.7 0 0 1-2.4-2.4l7.6-7.6" />,
  slash: () => <path d="M15 4 9 20" />,
  folder: () => <path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />,
  cloud: () => <path d="M7 18a4.5 4.5 0 0 1-.6-8.96A6 6 0 0 1 18 9.5a4 4 0 0 1-.5 8.5z" />,
  monitor: () => (
    <>
      <rect x="3" y="4" width="18" height="12" rx="2" />
      <path d="M8 20h8M12 16v4" />
    </>
  ),
  push: () => <path d="M12 16V4m0 0-4.5 4.5M12 4l4.5 4.5M5 14v4.5A1.5 1.5 0 0 0 6.5 20h11a1.5 1.5 0 0 0 1.5-1.5V14" />,
  diff: () => (
    <>
      <path d="M12 3v8M8 7h8M8 17h8" />
      <rect x="3" y="3" width="18" height="18" rx="2.5" />
    </>
  ),
  trash: () => <path d="M4 7h16M9 7V4.5h6V7m-8.5 0 1 13h9l1-13" />,
  pencil: () => <path d="M4 20h4L19.5 8.5a2.8 2.8 0 0 0-4-4L4 16z" />,
  download: () => <path d="M12 4v12m0 0-4.5-4.5M12 16l4.5-4.5M5 20h14" />,
  refresh: () => <path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7" />,
  copy: () => (
    <>
      <rect x="8" y="8" width="12" height="12" rx="2" />
      <path d="M16 8V5.5A1.5 1.5 0 0 0 14.5 4h-9A1.5 1.5 0 0 0 4 5.5v9A1.5 1.5 0 0 0 5.5 16H8" />
    </>
  ),
  alert: () => (
    <>
      <path d="M12 3 2 20h20z" />
      <path d="M12 10v4.5M12 17.2v.3" />
    </>
  ),
  lock: () => (
    <>
      <rect x="5" y="11" width="14" height="10" rx="2" />
      <path d="M8 11V8a4 4 0 0 1 8 0v3" />
    </>
  ),
  list: () => <path d="M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01" />,
  bolt: () => <path d="M13 2 4 14h7l-1 8 9-12h-7z" />,
  file: () => (
    <>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <path d="M14 3v5h5M9 13h6M9 17h4" />
    </>
  ),
  image: () => (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <circle cx="9" cy="10" r="1.8" />
      <path d="m21 16-5-5-8 9" />
    </>
  ),
  code: () => <path d="m8 7-5 5 5 5M16 7l5 5-5 5M14 4l-4 16" />,
  external: () => <path d="M14 4h6v6M20 4l-9 9M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4" />,
  chat: () => <path d="M20 12.5a7.5 7.5 0 0 1-11.2 6.5L4 20l1.1-4.3A7.5 7.5 0 1 1 20 12.5Z" />,
  speaker: () => (
    <>
      <path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z" />
      <path d="M15.5 9a4.5 4.5 0 0 1 0 6M18 6.5a8 8 0 0 1 0 11" />
    </>
  ),
  user: () => (
    <>
      <circle cx="12" cy="8.5" r="3.8" />
      <path d="M4.5 20a7.5 7.5 0 0 1 15 0" />
    </>
  ),
  users: () => (
    <>
      <circle cx="9" cy="8.5" r="3.3" />
      <path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 5.6a3.3 3.3 0 0 1 0 5.8M17.5 14a6.5 6.5 0 0 1 4 6" />
    </>
  ),
  plug: () => <path d="M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0zM12 17v4" />,
  pulse: () => <path d="M3 12h4l2.5-6 4 12 2.5-6H21" />,
  sparkle: () => <path d="M12 3.5 13.8 10.2 20.5 12 13.8 13.8 12 20.5 10.2 13.8 3.5 12 10.2 10.2z" />,
  // Rewind to a message.
  clock: () => (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </>
  ),
  rewind: () => (
    <>
      <path d="M11 7 6 12l5 5z" />
      <path d="M18 7l-5 5 5 5z" />
    </>
  ),
  // Agents: a robot head with an antenna.
  bot: () => (
    <>
      <rect x="4.5" y="8" width="15" height="11" rx="3" />
      <path d="M12 8V4.5M2.5 12.5v3M21.5 12.5v3" />
      <circle cx="12" cy="3.6" r="0.9" />
      <path d="M9.2 12.6v1.2M14.8 12.6v1.2M9.5 16.3h5" />
    </>
  ),
  // Plugins: a jigsaw piece.
  puzzle: () => (
    <path d="M5 8h3.2a2.3 2.3 0 1 1 4.6 0H16v3.2a2.3 2.3 0 1 1 0 4.6V19h-3.2a2.3 2.3 0 1 0-4.6 0H5v-3.2a2.3 2.3 0 1 0 0-4.6z" />
  ),
  // Incognito: a ghost.
  ghost: () => (
    <>
      <path d="M5 20.5V11a7 7 0 0 1 14 0v9.5l-2.35-1.6-2.3 1.6-2.35-1.6-2.35 1.6-2.3-1.6z" />
      <path d="M9.6 10.6v1.3M14.4 10.6v1.3" />
    </>
  ),
  package: () => (
    <>
      <path d="m12 3 8 4.5v9L12 21l-8-4.5v-9z" />
      <path d="m4 7.5 8 4.5 8-4.5M12 12v9" />
    </>
  ),
}

export function Icon(props: { name: keyof typeof paths | string; class?: string; size?: number; title?: string }) {
  return (
    <svg
      class={`icon ${props.class ?? ""}`}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.75"
      stroke-linecap="round"
      stroke-linejoin="round"
      style={props.size ? { width: `${props.size}px`, height: `${props.size}px` } : undefined}
      aria-hidden={props.title ? undefined : "true"}
      role={props.title ? "img" : undefined}
    >
      {props.title && <title>{props.title}</title>}
      {paths[props.name]?.()}
    </svg>
  )
}

/** clank's glyph: a thick open "c" ring with a square in its opening holding 10 over 01. */
export function Glyph(props: { color?: string; class?: string }) {
  const c = () => props.color ?? "var(--clank-blue)"
  return (
    <svg class={props.class} viewBox="0 0 100 100" aria-hidden="true">
      <path d={GLYPH_ARC} fill="none" stroke={c()} stroke-width={GLYPH_STROKE} stroke-linecap="round" />
      <path d={GLYPH_SQUARE} fill={c()} fill-rule="evenodd" />
    </svg>
  )
}

// A small pixel robot: antenna, square head with two eyes, arms, two feet. 13 x 9 pixels.
const ROBOT = [
  "......#......",
  "......#......",
  "...#######...",
  "...#.###.#...",
  "##.#######.##",
  "#..#######..#",
  "...#######...",
  "....#...#....",
  "...##...##...",
]

export function Mascot(props: { class?: string; color?: string }) {
  const cells = ROBOT.flatMap((row, y) => [...row].flatMap((ch, x) => (ch === "#" ? [[x, y]] : [])))
  return (
    <svg class={props.class} viewBox="0 0 13 9" shape-rendering="crispEdges" aria-hidden="true">
      {cells.map(([x, y]) => (
        <rect x={x} y={y} width="1.02" height="1.02" fill={props.color ?? "var(--clank-blue)"} />
      ))}
    </svg>
  )
}
