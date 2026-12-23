// Turns one finished eval job into a verdict.
//
//   node compare.mjs <job directory>
//
// A change is accepted when it passes more tasks, or costs less without passing fewer:
//   pass  at least 3 more passes, and
//   cost  the median task at least 5% cheaper, with at most 1 pass fewer
// Agent runs vary a lot, so either result also has to be unlikely (p <= 0.05) if both builds were the
// same. That is checked by shuffling the build labels within each task and counting how often chance
// does as well. Without it, a build compared with itself would often look like an improvement.
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

export const RULE = { passes: 3, cheaper: 0.05, fewer: 1, p: 0.05, shuffles: 4000 }
export const ARMS = ["base", "candidate"]

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}
/** Small seeded generator, so a report can be reproduced. */
const random = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const passesOf = (runs) => runs.filter((r) => r.pass).length
/** Net passes gained, and the median over tasks of (candidate cost / base cost). */
function measure(tasks) {
  return {
    net: tasks.reduce((n, t) => n + passesOf(t.candidate) - passesOf(t.base), 0),
    ratio: median(tasks.map((t) => mean(t.candidate.map((r) => r.usd)) / mean(t.base.map((r) => r.usd)))),
  }
}

/** `trials`: { task, arm, pass, usd, valid }. `expected`: { tasks, samples }. */
export function compare(trials, expected, rule = RULE) {
  const tasks = expected.tasks.map((task) => ({
    task,
    ...Object.fromEntries(ARMS.map((arm) => [arm, trials.filter((t) => t.task === task && t.arm === arm && t.valid)])),
  }))
  const missing = tasks.flatMap((t) =>
    ARMS.filter((arm) => t[arm].length !== expected.samples || t[arm].some((r) => !(r.usd > 0))).map(
      (arm) => `${t.task} (${arm}): ${t[arm].filter((r) => r.usd > 0).length} of ${expected.samples} usable runs`,
    ),
  )
  if (missing.length) return { verdict: "incomplete", missing, tasks }

  const seen = measure(tasks)
  const next = random(1)
  let morePasses = 0
  let cheaper = 0
  for (let i = 0; i < rule.shuffles; i++) {
    const shuffled = tasks.map((t) => {
      const all = [...t.base, ...t.candidate]
      for (let j = all.length - 1; j > 0; j--) {
        const k = Math.floor(next() * (j + 1))
        ;[all[j], all[k]] = [all[k], all[j]]
      }
      return { base: all.slice(0, t.base.length), candidate: all.slice(t.base.length) }
    })
    const chance = measure(shuffled)
    if (chance.net >= seen.net) morePasses++
    if (chance.ratio <= seen.ratio) cheaper++
  }
  const p = { passes: (morePasses + 1) / (rule.shuffles + 1), cost: (cheaper + 1) / (rule.shuffles + 1) }
  const byPasses = seen.net >= rule.passes && p.passes <= rule.p
  const byCost = seen.ratio <= 1 - rule.cheaper && seen.net >= -rule.fewer && p.cost <= rule.p
  return { verdict: byPasses || byCost ? "accept" : "refuse", ...seen, p, tasks }
}

/** Reads Harbor's per-trial results and the meter's log into trials. */
export function readJob(dir) {
  const spent = new Map()
  const capped = new Set()
  const log = path.join(dir, "meter.jsonl")
  for (const line of fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : []) {
    const row = JSON.parse(line)
    if (row.refused) capped.add(row.attempt)
    else spent.set(row.attempt, (spent.get(row.attempt) ?? 0) + row.usd)
  }
  const jobs = path.join(dir, "harbor")
  const trials = []
  for (const name of fs.readdirSync(jobs)) {
    const file = path.join(jobs, name, "result.json")
    if (!fs.existsSync(file)) continue
    const result = JSON.parse(fs.readFileSync(file, "utf8"))
    if (!result.task_name) continue
    let mark = {}
    try {
      mark = JSON.parse(fs.readFileSync(path.join(jobs, name, "agent", "clank-eval.json"), "utf8"))
    } catch {}
    const rewards = result.verifier_result?.rewards ?? {}
    trials.push({
      task: result.task_name.split("/").at(-1),
      arm: mark.arm,
      pass: Number(rewards.reward ?? 0) >= 1,
      usd: spent.get(mark.attempt) ?? 0,
      // Infrastructure errors have no valid reward; neither has a run the spending cap cut short.
      valid: result.reward_valid === true && !capped.has(mark.attempt),
      error: result.exception_info?.exception_type,
    })
  }
  return trials
}

export function report(result, info = {}) {
  const lines = []
  for (const [k, v] of Object.entries(info)) lines.push(`${k}: ${v}`)
  if (result.verdict === "incomplete") {
    lines.push("", "INCOMPLETE: no verdict. Runs missing or unusable:", ...result.missing.map((m) => `  ${m}`))
    return lines.join("\n")
  }
  const usd = (runs) => "$" + mean(runs.map((r) => r.usd)).toFixed(4)
  const row = (...cells) => cells[0].padEnd(28) + cells.slice(1).map((c) => String(c).padStart(12)).join("")
  lines.push("", row("task", "base", "candidate", "base cost", "cand. cost"))
  for (const t of result.tasks)
    lines.push(row(t.task, `${passesOf(t.base)}/${t.base.length}`, `${passesOf(t.candidate)}/${t.candidate.length}`, usd(t.base), usd(t.candidate)))
  lines.push(
    "",
    `Passes: ${result.net >= 0 ? "+" : ""}${result.net} (chance of this or better from identical builds: ${(result.p.passes * 100).toFixed(1)}%)`,
    `Median task cost: ${((result.ratio - 1) * 100).toFixed(1)}% (chance: ${(result.p.cost * 100).toFixed(1)}%)`,
    "",
    result.verdict === "accept" ? "ACCEPT" : "REFUSE: no improvement in pass rate or cost that chance doesn't explain.",
    "This set is small. It finds large effects; a refusal doesn't prove the change is harmful.",
  )
  return lines.join("\n")
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2]
  if (!dir) throw Error("Usage: node compare.mjs <job directory>")
  const { info, expected } = JSON.parse(fs.readFileSync(path.join(dir, "eval.json"), "utf8"))
  const result = compare(readJob(dir), expected)
  console.log(report(result, info))
  process.exitCode = result.verdict === "accept" ? 0 : result.verdict === "refuse" ? 1 : 2
}
