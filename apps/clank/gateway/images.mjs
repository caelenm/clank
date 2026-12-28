// The Images page: pictures from an image endpoint of its own (Settings → Images), apart from the
// chat models. You ask for each one; the agent has no part in it, and never gets the key.
//
// - One format: OpenAI's /images/generations and /images/edits, which OpenRouter, LiteLLM, LocalAI
//   and others speak too, with the few differences each has (requestFor).
// - A picture is made in the background: it is saved even if you close the page meanwhile.
// - Pictures are files in <workspace>/images, written in the server's container (the gateway only
//   reads the workspace). What they were asked with is kept here, in <state>/images.json.
// - The key stays in the gateway's state, and goes only to the address it was saved with.
import dns from "node:dns/promises"
import fs from "node:fs"
import net from "node:net"
import path from "node:path"
import { randomBytes } from "node:crypto"
import { isNanoGPT } from "./modelinfo.mjs"
import { inCidr } from "./netguard.mjs"
import { redact } from "./redact.mjs"
import { sq } from "./server-api.mjs"
import { endpointHosting, UserError, writeFileAtomic } from "./settings.mjs"
import { CLANK_FILES } from "./editor.mjs"

// The gateway has 384 MB: a reply and what is made from it are in memory together, for each one running.
export const PICTURE_MAX = 24 * 1024 * 1024
const REPLY_MAX = 48 * 1024 * 1024
const REFERENCES_MAX = 20 * 1024 * 1024 // together
export const BODY_MAX = 30 * 1024 * 1024
const TIMEOUT = 5 * 60_000
const RUNNING_MAX = 2
const SHOWN = 500
const DAYS = 400
export const SHAPES = {
  auto: {},
  square: { size: "1024x1024", ratio: "1:1" },
  landscape: { size: "1536x1024", ratio: "3:2" },
  portrait: { size: "1024x1536", ratio: "2:3" },
}
const NAME_RE = /^[\w][\w.-]{0,150}\.(png|jpe?g|webp)$/i

/** What a picture is, by its first bytes: what the endpoint or a file name says doesn't count. */
export function pictureType(b) {
  if (b.length > 8 && b.readUInt32BE(0) === 0x89504e47) return { ext: "png", mime: "image/png" }
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { ext: "jpg", mime: "image/jpeg" }
  if (b.length > 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return { ext: "webp", mime: "image/webp" }
  return undefined
}

const hostIs = (baseURL, name) => {
  const host = new URL(baseURL).hostname
  return host === name || host.endsWith(`.${name}`)
}

/** The request for a picture: { path, json } or { path, form }. `references` are { data, mime }. */
export function requestFor({ baseURL, model, prompt, n, shape, references = [], inline = true }) {
  const { size, ratio } = SHAPES[shape] ?? {}
  const dataUrl = (r) => `data:${r.mime};base64,${r.data.toString("base64")}`
  // OpenRouter: references go along with the request, and shapes are ratios.
  if (hostIs(baseURL, "openrouter.ai"))
    return { path: "/images/generations", json: { model, prompt, n, ...(ratio && { aspect_ratio: ratio }), ...(references.length && { input_references: references.map((r) => ({ type: "image_url", image_url: { url: dataUrl(r) } })) }) } }
  if (hostIs(baseURL, "x.ai")) {
    const refs = references.map((r) => ({ type: "image_url", url: dataUrl(r) }))
    return { path: refs.length ? "/images/edits" : "/images/generations", json: { model, prompt, n, response_format: "b64_json", ...(ratio && { aspect_ratio: ratio }), ...(refs.length === 1 ? { image: refs[0] } : refs.length ? { images: refs } : {}) } }
  }
  // GPT Image always sends the picture itself and refuses to be asked; other hosts may send a link unless they are.
  const ask = inline && !/gpt-image|chatgpt-image/i.test(model) ? { response_format: "b64_json" } : {}
  if (!references.length) return { path: "/images/generations", json: { model, prompt, n, ...(size && { size }), ...ask } }
  const form = new FormData()
  for (const [k, v] of Object.entries({ model, prompt, n, ...(size && { size }), ...ask })) form.append(k, String(v))
  references.forEach((r, i) => form.append(references.length > 1 ? "image[]" : "image", new Blob([r.data], { type: r.mime }), `image-${i + 1}.${r.mime.slice(6)}`))
  return { path: "/images/edits", form }
}

/** An address one folder off is a page of the service's website, which says nothing about models: say that instead. */
function aWebPage(baseURL, res, text) {
  if (!/^\s*<(!doctype|html)/i.test(text)) return
  const { host, hostname } = new URL(baseURL)
  throw new UserError(`${host} answered with a web page, not an image API (${res.status}). Check the address in Settings → Images: it usually ends in /v1${isNanoGPT(hostname) ? ", for NanoGPT https://nano-gpt.com/api/v1" : ""}.`, 502)
}

/** Dollars, when the endpoint says: OpenRouter's usage.cost, xAI's ticks, LiteLLM's header, NanoGPT's cost. */
export function reportedCost(json, headers) {
  const u = json?.usage ?? {}
  const ticks = Number(u.cost_in_usd_ticks)
  const header = headers?.get?.("x-litellm-response-cost")
  for (const v of [u.cost, u.cost_in_usd_ticks !== undefined ? ticks / 1e10 : undefined, header ? Number(header) : undefined, json?.cost]) if (Number.isFinite(v) && v >= 0) return v
  return undefined
}

const PRIVATE = ["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24", "192.168.0.0/16", "198.18.0.0/15", "224.0.0.0/3"]
export const isPublicAddress = (ip) => {
  const v4 = net.isIPv4(ip) ? ip : /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1]
  if (v4) return !PRIVATE.some((c) => inCidr(v4, c))
  // Only global unicast, and not the ranges that wrap an IPv4 address (6to4, NAT64, Teredo).
  return /^[23]/i.test(ip) && !/^2002:|^2001:0{0,4}:/i.test(ip)
}

export function createImages({ stateDir, workspace, settings, upload, shell, log = console, now = Date.now, fetchImpl = (...a) => globalThis.fetch(...a), lookup = (h) => dns.lookup(h, { all: true }) }) {
  const file = path.join(stateDir, "images.json")
  const dir = path.join(workspace, "images")
  let data = { made: {}, days: {} }
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"))
    data = { made: raw.made ?? {}, days: raw.days ?? {} }
  } catch {}
  const save = () => writeFileAtomic(file, JSON.stringify(data) + "\n", 0o600)
  const jobs = new Map()

  const config = () => {
    const c = settings.get().images
    if (!c?.baseURL || !c.model) throw new UserError("Set up an image endpoint first (Settings → Images)", 409)
    return c
  }
  const authorized = () => {
    const key = settings.imageKey()
    return key ? { authorization: `Bearer ${key}` } : {}
  }
  const reach = (host, e) => (e instanceof UserError ? e : e.name === "TimeoutError" ? new UserError(`${host} took longer than 5 minutes`, 504) : new UserError(`Could not reach ${host}: ${e.cause?.code ?? e.message}`, 502))

  async function readLimited(res, max) {
    const chunks = []
    let size = 0
    for await (const c of res.body ?? []) {
      if ((size += c.length) > max) throw new UserError("The endpoint sent more than clank takes")
      chunks.push(c)
    }
    return Buffer.concat(chunks)
  }

  /**
   * A picture the endpoint sent a link to. The link is the endpoint's word, so it may lead to the endpoint itself or
   * to a public https address, never into your network. No key goes with it.
   */
  async function download(link, base, signal) {
    const inline = /^data:image\/[\w.+-]+;base64,([\s\S]+)$/.exec(link)
    if (inline) return Buffer.from(inline[1], "base64")
    let url
    try {
      url = new URL(link)
    } catch {
      throw new UserError("The endpoint sent a link clank can't read", 502)
    }
    if (url.origin !== new URL(base).origin) {
      const host = url.hostname.replace(/^\[|\]$/g, "")
      const addresses = net.isIP(host) ? [{ address: host }] : url.protocol === "https:" ? await lookup(host).catch(() => []) : []
      if (url.protocol !== "https:" || !addresses.length || !addresses.every((a) => isPublicAddress(a.address))) throw new UserError("The endpoint sent a link clank won't follow: it isn't a public https address", 502)
    }
    const res = await fetchImpl(url.href, { redirect: "error", signal }).catch((e) => {
      throw reach(url.host, e)
    })
    if (!res.ok) throw new UserError(`The link to the picture answered ${res.status}`, 502)
    return readLimited(res, PICTURE_MAX)
  }

  async function ask(c, input, signal) {
    const host = new URL(c.baseURL).host
    const send = async (inline) => {
      const r = requestFor({ baseURL: c.baseURL, model: c.model, ...input, inline })
      const res = await fetchImpl(c.baseURL + r.path, {
        method: "POST",
        headers: { ...authorized(), ...(r.json ? { "content-type": "application/json" } : {}) },
        body: r.json ? JSON.stringify(r.json) : r.form,
        redirect: "error",
        signal,
      }).catch((e) => {
        throw reach(host, e)
      })
      const text = (await readLimited(res, REPLY_MAX)).toString("utf8")
      let json
      try {
        json = JSON.parse(text)
      } catch {}
      return { res, json, text }
    }
    let out = await send(true)
    // A host that doesn't know the field refuses the request before making anything.
    if (out.res.status === 400 && /response_format/.test(out.text)) out = await send(false)
    const { res, json, text } = out
    if (!json) aWebPage(c.baseURL, res, text)
    if (!res.ok) {
      const said = json?.error?.message ?? (typeof json?.error === "string" ? json.error : json?.message) ?? text.slice(0, 200)
      if (res.status === 404) throw new UserError(`${host} has no image API at this address, or no model called ${c.model} (404: ${redact(String(said)).slice(0, 200)})`, 502)
      throw new UserError(`${host} answered ${res.status}: ${redact(String(said)).slice(0, 500)}`, 502)
    }
    const items = Array.isArray(json?.data) ? json.data : []
    const cost = reportedCost(json, res.headers)
    const pictures = []
    let problem
    for (const item of items.slice(0, 8)) {
      try {
        const bytes = item?.b64_json ? Buffer.from(String(item.b64_json).replace(/^data:[^,]*,/, ""), "base64") : item?.url ? await download(String(item.url), c.baseURL, signal) : undefined
        const type = bytes && pictureType(bytes)
        if (!type) throw new UserError("The endpoint sent something that isn't a PNG, JPEG or WebP picture", 502)
        pictures.push({ bytes, ext: type.ext })
      } catch (e) {
        problem = e
      }
    }
    return { pictures, cost, problem: pictures.length ? undefined : (problem ?? new UserError("The endpoint answered without a picture. It may have refused the prompt.", 502)) }
  }

  const slug = (s) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "image"

  /** Written in the server's container; tried again for a while, since it is paid for. */
  async function keep(name, bytes) {
    for (let i = 0; ; i++) {
      try {
        return await upload(workspace, `${dir}/${name}`, bytes)
      } catch (e) {
        if (i >= 4) throw new UserError(`The picture was made, but couldn't be saved: ${e.message}`, 502)
        await new Promise((r) => setTimeout(r, 1000 * 2 ** i))
      }
    }
  }

  async function work(job, c, input) {
    try {
      const { pictures, cost, problem } = await ask(c, input, AbortSignal.any([job.abort.signal, AbortSignal.timeout(TIMEOUT)]))
      const at = now()
      const day = new Date(at).toISOString().slice(0, 10)
      const today = (data.days[day] ??= { cost: 0, pictures: 0 })
      // Said to be paid for, with or without a picture that can be used.
      today.cost += cost ?? 0
      today.pictures += pictures.length
      for (const old of Object.keys(data.days).sort().slice(0, -DAYS)) delete data.days[old]
      save()
      if (problem) throw problem
      for (const p of pictures) {
        const name = `${new Date(at).toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-")}-${slug(job.prompt)}-${randomBytes(3).toString("hex")}.${p.ext}`
        await keep(name, p.bytes)
        data.made[name] = { prompt: job.prompt, shape: job.shape, model: c.model, at, ...(cost !== undefined && { cost: cost / pictures.length }), ...(job.from.length && { from: job.from }) }
        save()
      }
      jobs.delete(job.id)
    } catch (e) {
      if (job.abort.signal.aborted) return void jobs.delete(job.id)
      log.warn?.(`image: ${redact(e.message)}`)
      Object.assign(job, { status: "failed", error: e.message, ended: now() })
    }
  }

  const reading = (name) => {
    if (!NAME_RE.test(name ?? "")) throw new UserError("Not a picture")
    // The agent can put a link or a pipe in a picture's place.
    const at = path.join(fs.realpathSync(dir), name)
    const stat = fs.lstatSync(at, { throwIfNoEntry: false })
    if (!stat?.isFile()) throw new UserError("That picture isn't there any more", 404)
    if (stat.size > REFERENCES_MAX) throw new UserError("Too big to start from (20 MB at most, together)", 413)
    return fs.readFileSync(at)
  }

  function start(body) {
    const c = config()
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : ""
    if (!prompt) throw new UserError("Say what the picture should show")
    if (prompt.length > 32_000) throw new UserError("That prompt is too long")
    const n = Number(body.n ?? 1)
    if (!Number.isInteger(n) || n < 1 || n > 4) throw new UserError("Ask for 1 to 4 pictures")
    const shape = Object.hasOwn(SHAPES, body.shape ?? "auto") ? (body.shape ?? "auto") : "auto"
    const given = Array.isArray(body.references) ? body.references : []
    if (given.length > 4) throw new UserError("Start from 4 pictures at most")
    let together = 0
    const references = given.map((r) => {
      const bytes = r?.name ? reading(r.name) : Buffer.from(String(r?.data ?? "").replace(/^data:[^,]*,/, ""), "base64")
      if ((together += bytes.length) > REFERENCES_MAX) throw new UserError("Too big to start from (20 MB at most, together)", 413)
      const type = pictureType(bytes)
      if (!type) throw new UserError("Start from a PNG, JPEG or WebP picture")
      return { data: bytes, mime: type.mime }
    })
    if ([...jobs.values()].filter((j) => j.status === "running").length >= RUNNING_MAX) throw new UserError("Two are being made already. Wait for one to finish.", 429)
    const job = { id: randomBytes(8).toString("hex"), status: "running", prompt, shape, n, from: given.filter((r) => r?.name).map((r) => r.name), started: now(), abort: new AbortController() }
    jobs.set(job.id, job)
    void work(job, { ...c }, { prompt, n, shape, references })
    return { id: job.id }
  }

  function list() {
    const c = settings.get().images
    let names = []
    try {
      names = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && NAME_RE.test(e.name)).map((e) => e.name)
    } catch {}
    const pictures = names
      .flatMap((name) => {
        const stat = fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false })
        return stat ? [{ name, path: `${dir}/${name}`, size: stat.size, at: stat.mtimeMs, ...data.made[name] }] : []
      })
      .sort((a, b) => b.at - a.at)
    for (const [id, j] of jobs) if (j.status === "failed" && now() - j.ended > 3_600_000) jobs.delete(id)
    const month = new Date(now()).toISOString().slice(0, 7)
    const spent = Object.entries(data.days).filter(([d]) => d.startsWith(month)).reduce((t, [, d]) => ({ cost: t.cost + d.cost, pictures: t.pictures + d.pictures }), { cost: 0, pictures: 0 })
    return {
      ready: Boolean(c?.baseURL && c.model),
      model: c?.model ?? "",
      host: c?.baseURL ? new URL(c.baseURL).host : "",
      hosting: c?.baseURL ? endpointHosting(c) : undefined,
      pictures: pictures.slice(0, SHOWN),
      more: Math.max(0, pictures.length - SHOWN),
      jobs: [...jobs.values()].map(({ abort, ...j }) => j).sort((a, b) => b.started - a.started),
      month: spent,
    }
  }

  /** Stops one being made, or puts a failed one away. */
  function cancel(id) {
    const job = jobs.get(id)
    if (job?.status === "running") job.abort.abort()
    jobs.delete(id)
    return {}
  }

  async function remove(name) {
    if (!NAME_RE.test(name ?? "")) throw new UserError("Not a picture")
    const r = await shell(workspace, `${CLANK_FILES} remove ${sq(JSON.stringify({ dir: workspace, path: `images/${name}` }))}`, { wait: 30_000 })
    let out
    try {
      out = JSON.parse(r.output.trim().split("\n").at(-1))
    } catch {}
    if (!out?.ok && out?.code !== "gone") throw new UserError(out?.error ?? "The server's file tool didn't answer", 502)
    delete data.made[name]
    save()
    return {}
  }

  /** The endpoint's models, those that make pictures first when it says which do. Costs nothing. */
  async function models({ baseURL, apiKey }) {
    const c = settings.checkImages({ baseURL })
    // The saved key only for the saved address.
    const key = typeof apiKey === "string" && apiKey ? apiKey : c.sameHost ? settings.imageKey() : ""
    const host = new URL(c.baseURL).host
    // NanoGPT lists its image models apart from the others.
    const list = isNanoGPT(new URL(c.baseURL).hostname) ? "/image-models" : hostIs(c.baseURL, "openrouter.ai") ? "/models?output_modalities=image" : "/models"
    const res = await fetchImpl(`${c.baseURL}${list}`, { headers: key ? { authorization: `Bearer ${key}` } : {}, redirect: "error", signal: AbortSignal.timeout(20_000) }).catch((e) => {
      throw reach(host, e)
    })
    const text = await res.text()
    let json
    try {
      json = JSON.parse(text)
    } catch {
      aWebPage(c.baseURL, res, text)
    }
    if (!res.ok) throw new UserError(`${host} answered ${res.status}: ${redact(String(json?.error?.message ?? "")).slice(0, 300)}`, 502)
    const rows = (Array.isArray(json?.data) ? json.data : []).filter((m) => typeof m?.id === "string")
    const says = (m) => m.architecture?.output_modalities ?? m.output_modalities
    const known = rows.filter((m) => Array.isArray(says(m)))
    const makes = (m) => (Array.isArray(says(m)) ? says(m).includes("image") : /image|dall-?e|flux|diffusion|imagen|sdxl|sd-?3|recraft|ideogram|seedream|qwen-?image/i.test(m.id))
    const pick = known.length ? known.filter(makes) : rows
    return { models: [...new Set(pick.sort((a, b) => Number(makes(b)) - Number(makes(a)) || a.id.localeCompare(b.id)).map((m) => m.id))].slice(0, 500) }
  }

  /** For Settings → Usage: what each day's pictures cost, where the endpoint said. */
  const usage = () => Object.entries(data.days).filter(([, d]) => d.cost > 0).map(([day, d]) => ({ day, ...d }))

  return { list, start, cancel, remove, models, usage }
}
