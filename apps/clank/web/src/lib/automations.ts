// Automations: a schedule as the form has it, as opencode takes it, and in words.
export type Trigger = { type: "at"; at: string; tz?: string } | { type: "every"; every: string; tz?: string } | { type: "cron"; cron: string; tz?: string }
export type When =
  | { kind: "once"; at: string } // "2027-03-01T09:00", in your time zone
  | { kind: "every"; n: number; unit: Unit }
  | { kind: "days"; days: number[]; time: string } // 0 = Sunday; every day when all or none are picked
  | { kind: "cron"; cron: string }
export const UNITS = ["minutes", "hours", "days"] as const
export type Unit = (typeof UNITS)[number]
export const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]

export const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"

/** "2027-03-01T09:00" for a moment, in a time zone. */
export function wallClock(ms: number, tz = localZone()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(ms).map((x) => [x.type, x.value]))
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`
}

export function toTrigger(w: When, tz = localZone()): Trigger {
  if (w.kind === "once") return { type: "at", at: w.at, tz }
  if (w.kind === "every") return { type: "every", every: `${w.n} ${w.unit}`, tz }
  if (w.kind === "cron") return { type: "cron", cron: w.cron.trim(), tz }
  const [h, m] = w.time.split(":").map(Number)
  const days = [...new Set(w.days)].sort((a, b) => a - b)
  return { type: "cron", cron: `${m} ${h} * * ${days.length % 7 ? days.join(",") : "*"}`, tz }
}

/** The days a cron's last field names ("1-5", "MON,WED", "*"), or undefined for more than the form can show. */
function cronDays(field: string) {
  if (field === "*") return [0, 1, 2, 3, 4, 5, 6]
  const day = (s: string) => (/^[0-7]$/.test(s) ? Number(s) % 7 : DAYS.findIndex((d) => d.toUpperCase() === s.toUpperCase()))
  const out = new Set<number>()
  for (const part of field.split(",")) {
    const [a, b] = part.split("-").map(day)
    if (a < 0 || (b !== undefined && b < 0)) return undefined
    for (let d = a, i = 0; i < 7; i++, d = (d + 1) % 7) {
      out.add(d)
      if (d === (b ?? a)) break
    }
  }
  return [...out].sort((x, y) => x - y)
}

/** A trigger as the form shows it, or undefined when it has no shape there (then it is kept as it is). */
export function toWhen(t: Trigger, due?: number): When | undefined {
  if (t.type === "at") {
    if (/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(t.at)) return { kind: "once", at: t.at }
    const ms = due ?? Date.parse(t.at)
    return Number.isFinite(ms) ? { kind: "once", at: wallClock(ms, t.tz) } : undefined
  }
  if (t.type === "every") {
    const m = /^(\d+) (minute|hour|day)s?$/.exec(t.every.trim())
    return m ? { kind: "every", n: Number(m[1]), unit: `${m[2]}s` as Unit } : undefined
  }
  const m = /^(\d{1,2}) (\d{1,2}) \* \* (\S+)$/.exec(t.cron.trim())
  const days = m && cronDays(m[3])
  return days ? { kind: "days", days, time: `${m![2].padStart(2, "0")}:${m![1].padStart(2, "0")}` } : { kind: "cron", cron: t.cron }
}

export function describe(t: Trigger, tz?: string, due?: number): string {
  const w = toWhen(t, due)
  // Named only when it isn't yours: a schedule in another zone runs at other hours than it says.
  const zone = tz && tz !== localZone() && t.type !== "every" ? ` (${tz.replace(/_/g, " ")})` : ""
  if (!w) return `Every ${t.type === "every" ? t.every : ""}`.trim()
  if (w.kind === "once") {
    const [date, time] = w.at.split("T")
    return `Once, on ${new Date(`${date}T12:00:00Z`).toLocaleDateString(undefined, { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" })} at ${time}${zone}`
  }
  if (w.kind === "every") return w.n === 1 ? `Every ${w.unit.slice(0, -1)}` : `Every ${w.n} ${w.unit}`
  if (w.kind === "cron") return `Cron ${w.cron}${zone}`
  const names = w.days.length === 7 ? "Every day" : w.days.join() === "1,2,3,4,5" ? "Weekdays" : w.days.join() === "0,6" ? "Weekends" : w.days.map((d) => DAYS[d]).join(", ")
  return `${names} at ${w.time}${zone}`
}

/** "in 5 min", "in 3 h", "tomorrow at 09:00", or the date. */
export function untilText(ms: number, now = Date.now()) {
  const left = ms - now
  if (left < 60_000) return "now"
  if (left < 3_600_000) return `in ${Math.round(left / 60_000)} min`
  if (left < 12 * 3_600_000) return `in ${Math.round(left / 3_600_000)} h`
  const [day, time] = wallClock(ms).split("T")
  if (day === wallClock(now).split("T")[0]) return `today at ${time}`
  if (day === wallClock(now + 86_400_000).split("T")[0]) return `tomorrow at ${time}`
  return `${new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short" })} at ${time}`
}

/** What is wrong with a schedule before it is sent; opencode checks the rest. */
export function whenProblem(w: When, now = Date.now()): string | undefined {
  if (w.kind === "once") return !w.at ? "Pick a day and time" : w.at <= wallClock(now) ? "That time has passed" : undefined
  if (w.kind === "every") return Number.isInteger(w.n) && w.n >= 1 ? undefined : "The interval must be a whole number, 1 or more"
  if (w.kind === "days") return /^\d\d:\d\d$/.test(w.time) ? undefined : "Pick a time"
  return w.cron.trim().split(/\s+/).length === 5 ? undefined : "A cron expression has 5 parts: minute, hour, day of the month, month, day of the week"
}

/** Whether a session is one run of an automation (gateway/automations.mjs names them). */
export const isRun = (sessionID: string) => /^ses_aut_[A-Za-z0-9]+_\d+$/.test(sessionID)
