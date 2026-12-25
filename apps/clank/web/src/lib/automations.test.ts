import { expect, test } from "bun:test"
import { describe, isRun, toTrigger, toWhen, untilText, wallClock, whenProblem, type When } from "./automations"

test("a schedule survives the form, there and back", () => {
  const forms: When[] = [
    { kind: "once", at: "2027-03-01T09:00" },
    { kind: "every", n: 2, unit: "hours" },
    { kind: "days", days: [1, 2, 3, 4, 5], time: "09:05" },
    { kind: "days", days: [0, 1, 2, 3, 4, 5, 6], time: "00:00" },
    { kind: "cron", cron: "*/15 9-17 * * 1-5" },
  ]
  for (const w of forms) expect(toWhen(toTrigger(w, "Europe/Paris"))).toEqual(w)
  expect(toTrigger({ kind: "days", days: [5, 1, 1], time: "09:05" }, "UTC")).toEqual({ type: "cron", cron: "5 9 * * 1,5", tz: "UTC" })
  expect(toTrigger({ kind: "days", days: [], time: "09:05" }, "UTC")).toEqual({ type: "cron", cron: "5 9 * * *", tz: "UTC" })
})

test("what the agent writes is shown for what it is", () => {
  expect(toWhen({ type: "cron", cron: "0 9 * * MON-FRI" })).toEqual({ kind: "days", days: [1, 2, 3, 4, 5], time: "09:00" })
  expect(toWhen({ type: "cron", cron: "0 9 * * 6-1" })).toEqual({ kind: "days", days: [0, 1, 6], time: "09:00" })
  expect(toWhen({ type: "cron", cron: "0 9 * * 7" })).toEqual({ kind: "days", days: [0], time: "09:00" })
  expect(toWhen({ type: "cron", cron: "0 9 1 * *" })).toEqual({ kind: "cron", cron: "0 9 1 * *" })
  expect(toWhen({ type: "cron", cron: "0 9 * * 1#2" })).toEqual({ kind: "cron", cron: "0 9 * * 1#2" })
  expect(toWhen({ type: "at", at: "2027-03-01T08:00:00.000Z", tz: "Europe/Paris" })).toEqual({ kind: "once", at: "2027-03-01T09:00" })
  expect(toWhen({ type: "every", every: "90 seconds" })).toBeUndefined()
  expect(describe({ type: "every", every: "90 seconds" })).toBe("Every 90 seconds")
  expect(describe({ type: "every", every: "1 hour" })).toBe("Every hour")
  expect(describe({ type: "cron", cron: "0 9 * * 1-5" })).toBe("Weekdays at 09:00")
  expect(describe({ type: "cron", cron: "30 7 * * 1,3" })).toBe("Mon, Wed at 07:30")
  expect(describe({ type: "cron", cron: "0 9 * * *" }, "Pacific/Auckland")).toBe("Every day at 09:00 (Pacific/Auckland)")
})

test("times: the next run, and what can't be sent", () => {
  const now = Date.parse("2027-03-01T12:00:00Z")
  expect([30_000, 5 * 60_000, 3 * 3_600_000].map((d) => untilText(now + d, now))).toEqual(["now", "in 5 min", "in 3 h"])
  expect(wallClock(now, "Asia/Kolkata")).toBe("2027-03-01T17:30")
  expect(whenProblem({ kind: "once", at: wallClock(now - 60_000) }, now)).toBe("That time has passed")
  expect(whenProblem({ kind: "once", at: wallClock(now + 120_000) }, now)).toBeUndefined()
  expect(whenProblem({ kind: "every", n: 0, unit: "hours" })).toContain("whole number")
  expect(whenProblem({ kind: "every", n: Number.NaN, unit: "hours" })).toContain("whole number")
  expect(whenProblem({ kind: "cron", cron: "* * *" })).toContain("5 parts")
})

test("a run's session is told by its name", () => {
  expect(["ses_aut_19abC_12", "ses_aut_19abC", "ses_19abc", "xses_aut_1_1"].map(isRun)).toEqual([true, false, false, false])
})
