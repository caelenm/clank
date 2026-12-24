// Local speech: the models the `speech` container runs, downloaded on request by the gateway (the
// one part of clank with a route out that isn't the agent's egress), and the calls to that
// container.
//
// Every file is pinned: a Hugging Face repo at a fixed commit, and each file's size and sha256 in
// speech-models.json. A file that doesn't match is deleted and the download fails. A model is
// downloaded into <dir>/<id>.partial and only renamed to <dir>/<id> (with a `.complete` marker)
// when every file checks out, so the speech container never sees half a model.
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { Readable } from "node:stream"
import { UserError } from "./settings.mjs"

export const SPEECH_MODELS = JSON.parse(fs.readFileSync(new URL("./speech-models.json", import.meta.url), "utf8"))

/** What to say when a data folder belongs to root (an update that predates the pre-start hook). */
export const notWritable = (dir) =>
  `clank can't write to ${dir}: the folder belongs to root. Restart clank, which fixes this. If it comes back, see Settings → Doctor.`

export function createSpeechModels({ dir, manifest = SPEECH_MODELS, baseUrl = "https://huggingface.co", log = console, fetchImpl = fetch }) {
  const jobs = new Map() // id -> { done, total, file, error, controller }

  const finalDir = (id) => path.join(dir, id)
  const partialDir = (id) => path.join(dir, `${id}.partial`)
  const marker = (id) => path.join(finalDir(id), ".complete")

  function state(id) {
    const job = jobs.get(id)
    if (job && !job.error && !job.finished) return "downloading"
    try {
      const info = JSON.parse(fs.readFileSync(marker(id), "utf8"))
      return info.revision === manifest[id].revision ? "ready" : "outdated"
    } catch {
      return "absent"
    }
  }

  function list() {
    return Object.entries(manifest).map(([id, m]) => {
      const job = jobs.get(id)
      return {
        id,
        kind: m.kind,
        title: m.title,
        by: m.by,
        license: m.license,
        languages: m.languages,
        size: m.size,
        gpu: Boolean(m.gpu),
        note: m.note,
        state: state(id),
        progress: job && !job.finished ? { done: job.done, total: job.total, file: job.file } : undefined,
        error: job?.error,
      }
    })
  }

  async function fetchFile(id, m, [rel, size, sha256], job) {
    if (rel.split("/").some((p) => p === ".." || p === "") || path.isAbsolute(rel)) throw new Error(`bad path in manifest: ${rel}`)
    const target = path.join(partialDir(id), rel)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    // Resume: a file already here with the right hash is kept.
    if (fs.existsSync(target) && fs.statSync(target).size === size) {
      const have = crypto.createHash("sha256").update(fs.readFileSync(target)).digest("hex")
      if (have === sha256) return void (job.done += size)
    }
    const url = `${baseUrl.replace(/\/+$/, "")}/${m.repo}/resolve/${m.revision}/${rel.split("/").map(encodeURIComponent).join("/")}`
    const res = await fetchImpl(url, { signal: job.controller.signal, redirect: "follow" })
    if (!res.ok || !res.body) throw new Error(`${rel}: download failed (${res.status})`)
    const hash = crypto.createHash("sha256")
    const out = fs.createWriteStream(target)
    let got = 0
    try {
      for await (const chunk of Readable.fromWeb(res.body)) {
        hash.update(chunk)
        got += chunk.length
        job.done += chunk.length
        if (!out.write(chunk)) await new Promise((r) => out.once("drain", r))
      }
    } finally {
      await new Promise((r) => out.end(r))
    }
    const digest = hash.digest("hex")
    if (got !== size || digest !== sha256) {
      fs.rmSync(target, { force: true })
      throw new Error(`${rel}: checksum mismatch (expected ${sha256.slice(0, 12)}…, got ${digest.slice(0, 12)}…). The file was deleted.`)
    }
  }

  async function run(id, job) {
    const m = manifest[id]
    try {
      fs.mkdirSync(partialDir(id), { recursive: true })
      for (const file of m.files) {
        job.file = file[0]
        await fetchFile(id, m, file, job)
      }
      fs.writeFileSync(path.join(partialDir(id), ".complete"), JSON.stringify({ revision: m.revision, at: Date.now() }) + "\n")
      fs.rmSync(finalDir(id), { recursive: true, force: true })
      fs.renameSync(partialDir(id), finalDir(id))
      log.info?.(`speech model ${id} downloaded`)
    } catch (error) {
      job.error = job.controller.signal.aborted ? "Cancelled" : error.code === "EACCES" ? notWritable(dir) : error.message
      log.warn?.(`speech model ${id}: ${job.error}`)
    } finally {
      job.finished = true
    }
  }

  return {
    list,
    state,
    download(id) {
      if (!manifest[id]) throw new UserError("No such model", 404)
      // Already here and current, or already on its way.
      if (state(id) === "downloading" || state(id) === "ready") return list()
      const job = { done: 0, total: manifest[id].size, file: "", controller: new AbortController(), finished: false }
      jobs.set(id, job)
      job.promise = run(id, job)
      return list()
    },
    /** Waits for a running download (tests). */
    wait: (id) => jobs.get(id)?.promise,
    cancel(id) {
      jobs.get(id)?.controller.abort()
    },
    remove(id) {
      if (!manifest[id]) throw new UserError("No such model", 404)
      jobs.get(id)?.controller.abort()
      jobs.delete(id)
      fs.rmSync(finalDir(id), { recursive: true, force: true })
      fs.rmSync(partialDir(id), { recursive: true, force: true })
      return list()
    },
  }
}

/** Whether this install includes the speech container. The Windows, Mac, Linux and Docker installs
 *  leave it out until it's asked for (compose profile `voice`); Umbrel, which has no profiles,
 *  always has it. */
export const speechInstalled = (profiles) => !profiles || profiles.split(",").some((p) => ["voice", "*"].includes(p.trim()))

/** Calls to the speech container. */
export function createSpeechClient({ url, installed = true }) {
  async function call(pathname, init = {}, timeout = 180_000) {
    if (!installed) throw Object.assign(new UserError("Local speech isn't installed yet. Settings → Voice says how to finish.", 503), { notInstalled: true })
    const res = await fetch(url.replace(/\/+$/, "") + pathname, { ...init, signal: AbortSignal.timeout(timeout) }).catch((e) => {
      const code = e.cause?.code ?? e.message
      // No such name, or nothing listening: the container is stopped, not slow.
      const down = ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"].includes(code)
      throw new UserError(down ? `clank's speech container isn't running (${code}). Start clank again; if that doesn't help, its log says why.` : `The speech service isn't reachable: ${code}`, 502)
    })
    if (!res.ok) {
      const json = await res.json().catch(() => ({}))
      throw new UserError(json?.error?.message ?? `speech service answered ${res.status}`, res.status === 409 ? 409 : 502)
    }
    return res
  }
  return {
    /** The text, and the model that heard it (undefined for audio too short to say anything).
     *  `model` asks for one by name; the service ignores a name it doesn't know. */
    async transcribe(audio, type, model) {
      const query = model ? `?model=${encodeURIComponent(model)}` : ""
      const res = await call(`/v1/audio/transcriptions${query}`, { method: "POST", body: audio, headers: { "content-type": type || "audio/webm" } })
      const json = await res.json()
      return { text: json.text ?? "", model: json.model ?? undefined }
    },
    async speak({ text, voice, speed }) {
      const res = await call("/v1/audio/speech", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: text, voice, speed, response_format: "wav" }),
      })
      return { audio: Buffer.from(await res.arrayBuffer()), type: res.headers.get("content-type") ?? "audio/wav" }
    },
    async voices() {
      return (await call("/v1/voices", {}, 10_000)).json()
    },
    async health() {
      return (await call("/health", {}, 5_000)).json()
    },
    async models() {
      return (await call("/v1/models", {}, 5_000)).json()
    },
  }
}
