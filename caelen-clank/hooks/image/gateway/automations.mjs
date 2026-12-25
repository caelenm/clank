// Automations: prompts that run at a time, at an interval or on a cron, through opencode's own
// scheduler (/api/experimental/automation). What clank adds is who decides, and what it may cost.
//
// - A task runs only once you approved it as it is. The list of approvals is in the policy folder,
//   which the agent's container mounts read-only (patches/0022 checks it before every run), with a
//   fingerprint of what runs, where and when. Making or editing a task on the page approves it; one
//   the agent made or changed waits.
// - A task on a paid endpoint has a spending limit. Every run is a session of its own, named after
//   the task (ses_<task>_<run>), so the sandbox port (sandboxproxy.mjs) knows whose each model call is,
//   its subagents' too. At the limit, calls are refused and the task is paused until you say otherwise.
//   The call that crosses the line still finishes: its price isn't known before it is over.
//
// State: <state>/automations.json, in the gateway's own volume.
import fs from "node:fs"
import path from "node:path"
import { createHash } from "node:crypto"
import { endpointHosting, UserError, writeFileAtomic } from "./settings.mjs"

const ID_RE = /^aut_[A-Za-z0-9]{1,64}$/
const RUN_RE = /^ses_(aut_[A-Za-z0-9]{1,64})_(\d{1,9})$/
const RUNS_KEPT = 50
const NOTHING = () => ({ usd: 0, input: 0, output: 0, calls: 0 })

const canonical = (v) => {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`
  if (v !== null && typeof v === "object")
    return `{${Object.entries(v).filter(([, x]) => x !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`).join(",")}}`
  return JSON.stringify(v) ?? "null"
}
/** What an approval is for. packages/core/src/automation/clank.ts (patches/0022) computes the same. */
export const fingerprint = ({ directory, trigger, tz, action }) => createHash("sha256").update(canonical({ directory, trigger, tz, action })).digest("hex")

/** The task a session belongs to, from its id. */
export const taskOfRun = (session) => RUN_RE.exec(session ?? "")?.[1]

/** Dollars for one call: what the endpoint reported, or its published prices. Undefined when it says neither. */
export function callCost(usage, rates) {
  if (Number.isFinite(usage?.cost)) return Math.max(0, usage.cost)
  if (!usage || !rates || !["input", "output"].some((k) => Number(rates[k]) > 0)) return undefined
  const cached = Math.min(usage.cached ?? 0, usage.input)
  const cacheRead = Number(rates.cacheRead) > 0 ? Number(rates.cacheRead) : Number(rates.input) || 0
  return ((usage.input - cached) * (Number(rates.input) || 0) + cached * cacheRead + usage.output * (Number(rates.output) || 0)) / 1e6
}

const clean = (v, max, what) => {
  const s = typeof v === "string" ? v.trim() : ""
  if (!s) throw new UserError(`${what} is missing`)
  if (s.length > max) throw new UserError(`${what} is too long (${max} characters at most)`)
  return s
}

/** The schedule as opencode takes it; it checks the times themselves. */
export function cleanTrigger(t) {
  const tz = t?.tz === undefined || t.tz === "" ? undefined : clean(t.tz, 64, "The time zone")
  const zone = tz ? { tz } : {}
  if (t?.type === "at") return { type: "at", at: clean(t.at, 64, "The time"), ...zone }
  if (t?.type === "every") return { type: "every", every: clean(t.every, 40, "The interval"), ...zone }
  if (t?.type === "cron") return { type: "cron", cron: clean(t.cron, 100, "The cron expression"), ...zone }
  throw new UserError("Pick when it runs")
}

/** { usd } or { tokens }, or undefined for none. */
export function cleanLimit(l) {
  if (l === undefined || l === null) return undefined
  const usd = Number(l.usd)
  const tokens = Number(l.tokens)
  if (l.usd !== undefined && Number.isFinite(usd) && usd >= 0.01 && usd <= 100_000) return { usd: Math.round(usd * 100) / 100 }
  if (l.tokens !== undefined && Number.isInteger(tokens) && tokens >= 1000 && tokens <= 1e12) return { tokens }
  throw new UserError("The spending limit must be at least $0.01, or 1,000 tokens")
}

export function createAutomations({ stateDir, policyDir, workspace, settings, request, usage, git, trust, log = console, now = Date.now }) {
  const file = path.join(stateDir, "automations.json")
  // Where the agent's container reads it, and can't write.
  const policy = path.join(policyDir, "automations.json")
  let tasks = {}
  try {
    tasks = JSON.parse(fs.readFileSync(file, "utf8")).tasks ?? {}
  } catch {}
  const parents = new Map() // subagent session -> its parent, as its calls say

  function save() {
    writeFileAtomic(file, JSON.stringify({ tasks }, null, 2) + "\n", 0o600)
  }
  /** What may run: approved, and not stopped by its limit. */
  function writePolicy() {
    const approved = Object.fromEntries(Object.entries(tasks).filter(([, t]) => t.hash && !t.stopped).map(([id, t]) => [id, t.hash]))
    writeFileAtomic(policy, JSON.stringify({ approved }, null, 2) + "\n")
  }
  writePolicy()

  const endpointOf = (ref) => settings.endpoints().find((e) => typeof ref === "string" && ref.startsWith(`${e.providerID}/`) && e.models?.some((m) => m.id === ref.slice(e.providerID.length + 1).split("#")[0]))
  /** What a model's use is counted in: nothing for your own, dollars where the price is known, else tokens. */
  function unitOf(ref) {
    const e = endpointOf(ref)
    if (!e) return undefined
    if (endpointHosting(e) === "self") return "free"
    const m = e.models.find((x) => ref === `${e.providerID}/${x.id}`)
    return callCost({ input: 1, output: 1, cached: 0 }, m?.rates) !== undefined || usage?.reportsCost(e.providerID) ? "usd" : "tokens"
  }
  const over = (t) => Boolean(t.limit) && (t.limit.usd !== undefined ? t.spent.usd >= t.limit.usd : t.spent.input + t.spent.output >= t.limit.tokens)

  // ---- counting (called by the sandbox port)

  function taskFor(session, parent) {
    if (session && parent) {
      if (parents.size > 5000) parents.delete(parents.keys().next().value)
      parents.set(session, parent)
    }
    for (let id = session, i = 0; id && i < 20; id = parents.get(id), i++) {
      const task = taskOfRun(id)
      if (task) return { id: task, run: id }
    }
    return undefined
  }

  /** Whether a model call is made for a task. */
  const owns = ({ session, parent }) => taskFor(session, parent) !== undefined

  function stop(id, why) {
    const t = tasks[id]
    if (!t || t.stopped) return
    t.stopped = why
    save()
    writePolicy()
    log.info?.(`automation ${id} stopped: ${why}`)
    // It shows as paused in opencode too. If this fails, the policy still keeps it from running.
    void Promise.resolve(request("POST", `/api/experimental/automation/${id}/pause`)).catch((e) => log.warn?.(`automation ${id}: pause: ${e.message}`))
  }

  /** Before a model call: why it may not be made, or undefined. */
  function refuse({ session, parent, endpoint }) {
    const own = taskFor(session, parent)
    if (!own) return undefined
    const t = tasks[own.id]
    if (!t) return "This automation was deleted, or never approved. See clank's Automations page."
    if (endpointHosting(endpoint) === "self") return undefined
    if (!t.limit) stop(own.id, "no-limit")
    else if (over(t)) stop(own.id, "limit")
    if (t.stopped === "no-limit") return "This automation has no spending limit, and this model is on a paid endpoint. Set one on clank's Automations page."
    if (t.stopped === "no-price") return "This automation has a limit in dollars, and this endpoint doesn't say what a call costs. Set a limit in tokens on clank's Automations page."
    if (t.stopped) return "This automation reached its spending limit. Raise it on clank's Automations page."
    return undefined
  }

  /** After one. `usage` is undefined when the reply was cut off or had none: then it is `size` (bytes sent) that counts. */
  function record({ session, parent, endpoint, model, usage: u, size = 0 }) {
    const own = taskFor(session, parent)
    const t = own && tasks[own.id]
    if (!t || endpointHosting(endpoint) === "self") return
    const rates = endpoint.models?.find((m) => m.id === model)?.rates
    const counted = u ?? { input: Math.ceil(size / 4), output: 0, cached: 0 }
    let usd = callCost(counted, rates)
    // Paid for all the same, at a price nobody told: the dearest call so far stands in for it.
    if (usd === undefined && !u) usd = t.dearest
    for (const x of [t.spent, (t.runs[own.run] ??= { ...NOTHING(), at: now() })]) {
      x.input += counted.input
      x.output += counted.output
      x.calls++
      x.usd += usd ?? 0
    }
    if (u && usd !== undefined) t.dearest = Math.max(t.dearest ?? 0, usd)
    const runs = Object.keys(t.runs)
    for (const old of runs.slice(0, Math.max(0, runs.length - RUNS_KEPT))) delete t.runs[old]
    save()
    if (over(t)) stop(own.id, "limit")
    else if (usd === undefined && t.limit?.usd !== undefined) stop(own.id, "no-price")
  }

  // ---- the page

  const modelRef = (info) => info.action?.to?.model
  const approvedAs = (info) => Boolean(tasks[info.id]?.hash) && tasks[info.id].hash === fingerprint(info)

  function view(info, active = {}) {
    const t = tasks[info.id]
    const ref = modelRef(info)
    const last = info.runCount > 0 ? `ses_${info.id}_${info.runCount}` : undefined
    // One from before clank approved tasks may send into a session: it runs as Build once you approve it.
    const agent = info.action?.to?.subagent ?? "build"
    return {
      id: info.id,
      name: info.name,
      prompt: info.action?.prompt ?? "",
      // A script, or one that waits for an event, from before clank approved tasks: it can only be deleted.
      odd: info.action?.type !== "prompt" || info.trigger?.type === "event",
      trigger: info.trigger,
      tz: info.tz,
      dir: info.directory,
      agent,
      model: ref,
      unit: unitOf(ref),
      fromSession: info.sessionID,
      hash: fingerprint(info),
      state: !approvedAs(info) ? "waiting" : t.stopped ? "stopped" : info.status,
      stopped: t?.stopped,
      nextDueAt: info.nextDueAt,
      runCount: info.runCount,
      lastRunAt: info.lastRunAt,
      lastOutcome: info.lastOutcome,
      lastOutput: info.lastOutput,
      lastSession: last,
      running: Boolean(last && active[last]),
      limit: t?.limit,
      spent: t?.spent ?? NOTHING(),
      created: info.time?.created,
    }
  }

  const get = async (id) => {
    if (!ID_RE.test(id)) throw new UserError("Not an automation")
    return (await request("GET", `/api/experimental/automation/${id}`)).data
  }

  async function list() {
    const [infos, active] = await Promise.all([request("GET", "/api/experimental/automation").then((r) => r.data), request("GET", "/api/session/active").then((r) => r?.data ?? r ?? {}, () => ({}))])
    // One deleted elsewhere is forgotten here too.
    const ids = new Set(infos.map((i) => i.id))
    const gone = Object.keys(tasks).filter((id) => !ids.has(id) && !(now() - (tasks[id].approvedAt ?? 0) < 60_000))
    if (gone.length) {
      for (const id of gone) delete tasks[id]
      save()
      writePolicy()
    }
    const units = Object.fromEntries(settings.endpoints().flatMap((e) => (e.models ?? []).map((m) => [`${e.providerID}/${m.id}`, unitOf(`${e.providerID}/${m.id}`)])))
    return { automations: infos.map((i) => view(i, active)).sort((a, b) => (b.created ?? 0) - (a.created ?? 0)), units }
  }

  function checkModel(ref) {
    const e = endpointOf(clean(ref, 300, "The model"))
    if (!e) throw new UserError("That model isn't in Settings → Model endpoints any more. Pick another.")
    return ref
  }
  const AGENTS = ["build", "plan", "chat", "chat_offline"]
  function checkAgent(agent, ref) {
    if (!AGENTS.includes(agent)) throw new UserError("Pick Build or Plan")
    const e = endpointOf(ref)
    const modes = e?.models.find((m) => ref === `${e.providerID}/${m.id}`)?.modes
    if (["build", "plan"].includes(agent) && modes?.length && !modes.includes(agent)) throw new UserError(`Settings keeps this model out of ${agent === "plan" ? "Plan" : "Build"} mode`)
    return agent
  }
  function checkLimit(limit, ref) {
    const l = cleanLimit(limit)
    const unit = unitOf(ref)
    if (unit !== "free" && !l) throw new UserError("This model is on a paid endpoint: set a spending limit")
    if (unit === "tokens" && l?.usd !== undefined) throw new UserError("This endpoint doesn't say what a call costs, so the limit has to be in tokens")
    return l
  }
  function checkDir(dir) {
    const real = typeof dir === "string" && path.isAbsolute(dir) ? path.resolve(dir) : ""
    if (real !== workspace && !real.startsWith(workspace + "/")) throw new UserError("Pick a project")
    if (!fs.statSync(real, { throwIfNoEntry: false })?.isDirectory()) throw new UserError("That folder isn't there any more", 404)
    return real
  }

  function approveAs(info, limit) {
    const old = tasks[info.id]
    const next = { spent: NOTHING(), runs: {}, ...old, hash: fingerprint(info), limit, approvedAt: now() }
    if (!limit) delete next.limit
    delete next.stopped
    if (over(next)) throw new UserError("It already spent that much. Set a higher limit, or start its count again.")
    tasks[info.id] = next
    save()
    writePolicy()
  }
  const ACTS = {
    pause: (id) => request("POST", `/api/experimental/automation/${id}/pause`),
    resume: (id) => request("POST", `/api/experimental/automation/${id}/resume`),
    run: (id) => request("POST", `/api/experimental/automation/${id}/run`),
  }
  const act = (id, what) => ACTS[what](id).then((r) => r.data)
  /** opencode's own words for a time or cron it can't take. */
  const plain = (e) => {
    throw e instanceof UserError ? new UserError(e.message, 400) : e
  }

  async function create(body) {
    const name = clean(body.name, 100, "The name")
    const prompt = clean(body.prompt, 20_000, "The prompt")
    const trigger = cleanTrigger(body.trigger)
    const model = checkModel(body.model)
    const agent = checkAgent(body.agent, model)
    const limit = checkLimit(body.limit, model)
    const chat = agent.startsWith("chat")
    let directory = chat ? path.join(workspace, ".chats") : checkDir(body.dir)
    let copy
    if (!chat && body.copy && directory !== workspace) {
      copy = (await git.worktreeAdd(directory, `auto-${name}`)).dir
      trust.render()
      directory = copy
    }
    let info
    try {
      info = (await request("POST", "/api/experimental/automation", { body: { name, directory, trigger, action: { type: "prompt", prompt, to: { subagent: agent, model } } } }).catch(plain)).data
    } catch (e) {
      if (copy) await git.worktreeRemove(copy).then(() => trust.render(), () => {})
      throw e
    }
    approveAs(info, limit)
    return view(await act(info.id, "resume"))
  }

  /** Saves the form, which is also your approval of what it says. `hash` is the task you were looking at. */
  async function update(id, body) {
    const before = await get(id)
    if (body.hash !== fingerprint(before)) throw new UserError("This automation changed since you opened it. Look at it again.", 409)
    const was = view(before)
    if (was.odd) throw new UserError("clank can't run this kind of automation. Delete it.")
    const model = checkModel(body.model)
    const agent = checkAgent(body.agent, model)
    if (agent.startsWith("chat") !== was.agent.startsWith("chat")) throw new UserError("Make a new automation for that")
    const limit = checkLimit(body.limit, model)
    const next = { name: clean(body.name, 100, "The name"), action: { type: "prompt", prompt: clean(body.prompt, 20_000, "The prompt"), to: { subagent: agent, model } } }
    // A one-off time that has passed can't be sent again; left out, it stays as it is.
    const trigger = cleanTrigger(body.trigger)
    if (canonical(trigger) !== canonical(before.trigger)) next.trigger = trigger
    const info = (await request("PATCH", `/api/experimental/automation/${id}`, { body: next }).catch(plain)).data
    approveAs(info, limit)
    // One you had paused stays so, unless this was the approval it waited for, or it was the limit that held it.
    const resume = was.state !== "paused"
    return view(info.status === "paused" && resume ? await act(id, "resume") : info)
  }

  async function resume(id) {
    const info = await get(id)
    if (!approvedAs(info)) throw new UserError("Look at it and approve it first", 409)
    if (tasks[id].stopped) throw new UserError("It is stopped by its spending limit. Raise it, or start its count again.", 409)
    return view(await act(id, "resume"))
  }

  async function run(id) {
    const info = await get(id)
    if (!approvedAs(info) || tasks[id].stopped) throw new UserError("It can't run until it's approved and under its limit", 409)
    if (info.status !== "active") throw new UserError("Resume it first", 409)
    const before = info.runCount
    const after = await act(id, "run").catch(plain)
    if (after.runCount === before) throw new UserError(after.lastOutput || "It didn't start", 409)
    return view(after)
  }

  /** Starts the count again, and the task with it when the limit had stopped it. */
  async function reset(id) {
    const info = await get(id)
    const t = tasks[id]
    if (!t) throw new UserError("Look at it and approve it first", 409)
    const held = Boolean(t.stopped)
    t.spent = NOTHING()
    if (t.stopped === "limit") delete t.stopped
    save()
    writePolicy()
    return view(held && !t.stopped && approvedAs(info) ? await act(id, "resume") : info)
  }

  async function runs(id) {
    const info = await get(id)
    const ids = Array.from({ length: Math.min(20, info.runCount) }, (_, i) => `ses_${id}_${info.runCount - i}`)
    const [found, active] = await Promise.all([
      Promise.all(ids.map((s) => request("GET", `/api/session/${s}`).then((r) => r.data ?? r, () => undefined))),
      request("GET", "/api/session/active").then((r) => r?.data ?? r ?? {}, () => ({})),
    ])
    const waiting = new Set(
      (await Promise.all(found.filter((s) => s && active[s.id]).map((s) => request("GET", `/api/session/${s.id}/permission`).then((r) => ((r?.data ?? r ?? []).length ? s.id : undefined), () => undefined)))).filter(Boolean),
    )
    return { runs: found.filter(Boolean).map((s) => ({ session: s.id, at: s.time?.created, updated: s.time?.updated, running: Boolean(active[s.id]), waiting: waiting.has(s.id), spent: tasks[id]?.runs[s.id] })) }
  }

  /** The task, its runs' sessions, and its own copy of the repo unless that holds work. */
  async function remove(id) {
    const info = await get(id)
    await request("DELETE", `/api/experimental/automation/${id}`)
    delete tasks[id]
    save()
    writePolicy()
    for (let n = info.runCount; n > 0; n -= 8)
      await Promise.all(Array.from({ length: Math.min(8, n) }, (_, i) => `ses_${id}_${n - i}`).map((run) => request("DELETE", `/api/session/${run}`).catch(() => {})))
    let kept
    if (/\/\.worktrees\/.*\/auto-[^/]+$/.test(info.directory)) {
      const r = await git.worktreeRemove(info.directory).catch((e) => ({ removed: false, reason: e.message }))
      if (r.removed) trust.render()
      else kept = r.reason
    }
    return { removed: true, kept }
  }

  return { list, create, update, resume, run, reset, runs, remove, pause: async (id) => view((await get(id), await act(id, "pause"))), owns, refuse, record }
}
