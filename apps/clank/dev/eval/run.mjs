// The eval gate: the same tasks, model and settings with two Clank builds, then a verdict.
//
//   node run.mjs --endpoint https://host/v1 --model <id> --context 128000 --rates 0.5,0.05,2 --max-usd 10
//
//   --base <ref>        what to compare against (default: origin/main)
//   --candidate <ref>   the change (default: ".", the working tree)
//   --rates             USD per million tokens: input,cached input,output. For a self-hosted model give
//                       the rates you want costs compared at; the cap then counts at those rates.
//   --max-usd           refuses model calls past this. Required: there is no default.
//   --key-env <NAME>    the variable holding the endpoint's key; it never enters a task container
//   --max-output <n>    output limit per call (default 8192)
//   --limit <n>         the candidate's context limit (default: what Clank gives a new endpoint)
//   --concurrent <n>    tasks at once (default 2)
//   --tasks a,b         only these, for a trial run: fewer tasks or samples can't give a useful verdict
//   --samples <n>       runs per task and build (default: tasks.json)
//   --path <dir>        local Harbor tasks instead of the pinned dataset
//   --out <dir>         where the job is kept (default: a new folder under .eval/)
//
// Needs Docker, git, Node 22+ and Harbor 0.31.0 (`uv tool install harbor==0.31.0`, or HARBOR=/path/to/harbor).
import { execFileSync, spawn } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { contextFile, normalizeContext } from "../../gateway/context.mjs"
import { ARMS, compare, readJob, report } from "./compare.mjs"
import { createMeter } from "./meter.mjs"

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, "../../../..")
const string = { type: "string" }
const { values: o } = parseArgs({
  options: {
    base: { ...string, default: "origin/main" },
    candidate: { ...string, default: "." },
    endpoint: string,
    model: string,
    context: string,
    rates: string,
    "max-usd": string,
    "key-env": string,
    "max-output": { ...string, default: "8192" },
    concurrent: { ...string, default: "2" },
    limit: string,
    tasks: string,
    samples: string,
    path: string,
    out: string,
  },
})
const need = (ok, message) => {
  if (!ok) throw Error(message)
}
const pinned = JSON.parse(fs.readFileSync(path.join(here, "tasks.json"), "utf8"))
need(/^https?:\/\//.test(o.endpoint ?? ""), "--endpoint must be an http(s) URL ending in the API's version, like https://host/v1")
need(o.model, "--model is required")
const context = Number(o.context)
need(Number.isInteger(context) && context > 0, "--context must be the model's context window in tokens")
const maxUsd = Number(o["max-usd"])
need(o["max-usd"] !== undefined && maxUsd > 0, "--max-usd is required: the most this run may spend")
const rates = (o.rates ?? "").split(",").map(Number)
need(rates.length === 3 && rates.every((r) => Number.isFinite(r) && r >= 0) && rates[0] > 0, "--rates must be input,cached,output in USD per million tokens")
const key = o["key-env"] ? process.env[o["key-env"]] : undefined
need(!o["key-env"] || key, `${o["key-env"]} is empty`)
const samples = Number(o.samples ?? pinned.samples)
need(Number.isInteger(samples) && samples > 0, "--samples must be a positive number")
const tasks = o.tasks ? o.tasks.split(",") : o.path ? fs.readdirSync(o.path).filter((t) => fs.existsSync(path.join(o.path, t, "task.toml"))) : pinned.tasks
need(tasks.length, "no tasks")

const out = path.resolve(o.out ?? path.join(root, ".eval", new Date().toISOString().replace(/[:.]/g, "-")))
need(!fs.existsSync(out), `${out} exists already`)
fs.mkdirSync(path.join(out, "bin"), { recursive: true })

const run = (command, args, options = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "inherit", ...options })
    child.on("error", reject)
    child.on("exit", (code) => (code === 0 ? resolve() : reject(Error(`${path.basename(command)} exited with code ${code}`))))
  })
const posix = (p) => p.replaceAll("\\", "/")
const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim()
const describe = (ref) =>
  git("rev-parse", "--short=12", ref === "." ? "HEAD" : `${ref}^{commit}`) + (ref === "." && git("status", "--porcelain", "--", "apps/clank") ? " + uncommitted changes" : "")
const sha = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex").slice(0, 16)

const refs = { base: o.base, candidate: o.candidate }
const names = Object.fromEntries(ARMS.map((arm) => [arm, describe(refs[arm])]))
console.log(`Building ${ARMS.map((arm) => `${arm} (${names[arm]})`).join(" and ")}`)
await Promise.all(ARMS.map((arm) => run("sh", [posix(path.join(here, "build.sh")), refs[arm], posix(path.join(out, "bin", arm))], { cwd: root })))

const { server, token, state } = createMeter({
  upstream: o.endpoint,
  key,
  model: o.model,
  rates: { input: rates[0], cached: rates[1], output: rates[2] },
  maxUsd,
  logFile: path.join(out, "meter.jsonl"),
})
// Task containers reach the host through Docker's bridge, so it can't listen on loopback alone. The token guards it.
await new Promise((resolve) => server.listen(0, "0.0.0.0", resolve))

const provider = "clank-eval"
const endpoint = { id: provider, baseURL: "https://eval.invalid/v1", hosting: "remote" }
const policy = normalizeContext(o.limit ? { limit: o.limit } : {}, undefined, endpoint)
// Both builds read one settings file, each its own part: up to 0.4.36 a remote endpoint got the fields of `before`.
const before = { strategy: "trim", budget: 24000, promptBudget: 0, efficient: [provider], savings: { [provider]: 50 } }
const settings = JSON.stringify({ ...before, ...JSON.parse(contextFile(undefined, [{ providerID: provider, endpoint: { ...endpoint, context: policy } }])) })
const compose = path.join(out, "compose.json")
fs.writeFileSync(compose, JSON.stringify({ services: { main: { extra_hosts: ["host.docker.internal:host-gateway"] } } }))
const config = path.join(out, "job.json")
fs.writeFileSync(
  config,
  JSON.stringify(
    {
      schema_version: 2,
      job_name: "harbor",
      jobs_dir: out,
      n_samples: samples,
      n_concurrent_trials: Number(o.concurrent),
      skip_credential_checks: true,
      retry: { max_retries: 2 },
      environment: { type: "docker", extra_docker_compose: [compose] },
      // One job with both builds, so they meet the same machine load and endpoint conditions.
      agents: ARMS.map((arm) => ({ import_path: "clank_agent:ClankAgent", model_name: `${provider}/model`, kwargs: { arm } })),
      datasets: [o.path ? { path: path.resolve(o.path), task_names: tasks } : { name: pinned.dataset, version: pinned.version, task_names: tasks }],
    },
    null,
    2,
  ),
)
const expected = { tasks, samples }
const info = {
  Base: `${names.base} (${sha(path.join(out, "bin", "base"))})`,
  Candidate: `${names.candidate} (${sha(path.join(out, "bin", "candidate"))})`,
  Model: `${o.model}, ${context} token window, context limit ${policy.limit}`,
  Tasks: `${o.path ? "local" : `${pinned.dataset}@${pinned.version}`}, ${tasks.length} tasks, ${samples} runs per build`,
}
fs.writeFileSync(path.join(out, "eval.json"), JSON.stringify({ info, expected }, null, 2))

let failed
try {
  await run(process.env.HARBOR || "harbor", ["run", "--yes", "--config", config], {
    cwd: out,
    env: {
      ...process.env,
      ...(o["key-env"] && { [o["key-env"]]: undefined }),
      PYTHONPATH: here,
      PYTHONUTF8: "1",
      PYTHONDONTWRITEBYTECODE: "1",
      CLANK_EVAL_BINARIES: path.join(out, "bin"),
      CLANK_EVAL_METER: `http://host.docker.internal:${server.address().port}/${token}`,
      CLANK_EVAL_TRIM: settings,
      CLANK_EVAL_MODEL: JSON.stringify({ name: o.model, limit: { context, output: Number(o["max-output"]) }, capabilities: { tools: true } }),
    },
  })
} catch (error) {
  failed = error
} finally {
  server.closeAllConnections()
  server.close()
}
info.Spent = `$${state.spent.toFixed(4)} of $${maxUsd} in ${state.calls} calls${state.refused ? `, ${state.refused} refused at the cap` : ""}`
fs.writeFileSync(path.join(out, "eval.json"), JSON.stringify({ info, expected }, null, 2))
if (failed) throw failed
const result = compare(readJob(out), expected)
const text = report(result, info)
fs.writeFileSync(path.join(out, "report.txt"), text + "\n")
console.log(`\n${text}\n\nKept in ${out}`)
process.exitCode = result.verdict === "accept" ? 0 : result.verdict === "refuse" ? 1 : 2
