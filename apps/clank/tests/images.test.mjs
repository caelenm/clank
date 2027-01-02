// The Images page (gateway/images.mjs) and its endpoint's settings.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createImages, isPublicAddress, pictureType, reportedCost, requestFor } from "../gateway/images.mjs"
import { createSettings } from "../gateway/settings.mjs"

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64")
const reply = (body, { status = 200, headers = {} } = {}) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers })
const picture = { b64_json: PNG.toString("base64") }

function setup({ answer = () => reply({ data: [picture] }), lookup = async () => [{ address: "93.184.216.34" }], uploadFails = 0, base = fs.mkdtempSync(path.join(os.tmpdir(), "clank-img-")) } = {}) {
  const d = (n) => (fs.mkdirSync(path.join(base, n), { recursive: true }), path.join(base, n))
  const settings = createSettings({ stateDir: d("state"), configDir: d("config"), egressDir: d("egress"), sandboxUrl: "", log: { info() {}, warn() {} } })
  const workspace = d("ws")
  const sent = []
  let fails = uploadFails
  const images = createImages({
    stateDir: d("state"),
    workspace,
    settings,
    log: {},
    lookup,
    fetchImpl: async (url, init) => (sent.push({ url: String(url), key: new Headers(init?.headers).get("authorization"), init, body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body }), answer(String(url), init, sent)),
    upload: async (cwd, file, data) => {
      if (fails-- > 0) throw new Error("server is starting")
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, data)
    },
    shell: async (cwd, command) => {
      const { path: p } = JSON.parse(/'(\{.*\})'$/.exec(command)[1])
      fs.rmSync(path.join(workspace, p))
      return { output: '{"ok":true}\n' }
    },
  })
  settings.setImages({ baseURL: "https://api.example.com/v1/", model: "pic-1", apiKey: "sk-one" })
  const settled = async () => {
    for (let i = 0; i < 300 && images.list().jobs.some((j) => j.status === "running"); i++) await new Promise((r) => setTimeout(r, 10))
    return images.list()
  }
  return { base, workspace, settings, images, sent, settled }
}
const status = (n) => (e) => e.status === n

test("each host gets the request it takes", () => {
  const refs = [{ data: PNG, mime: "image/png" }]
  const ask = (baseURL, more) => requestFor({ baseURL, model: "m", prompt: "a cat", n: 1, shape: "landscape", ...more })
  assert.deepEqual(ask("https://api.example.com/v1"), { path: "/images/generations", json: { model: "m", prompt: "a cat", n: 1, size: "1536x1024", response_format: "b64_json" } })
  assert.deepEqual(ask("https://api.openai.com/v1", { model: "gpt-image-1", shape: "auto" }).json, { model: "gpt-image-1", prompt: "a cat", n: 1 })
  assert.deepEqual(ask("https://openrouter.ai/api/v1").json, { model: "m", prompt: "a cat", n: 1, aspect_ratio: "3:2" })
  const router = ask("https://openrouter.ai/api/v1", { references: refs })
  assert.deepEqual([router.path, router.json.input_references[0].image_url.url.slice(0, 26)], ["/images/generations", "data:image/png;base64,iVBO"])
  const xai = ask("https://api.x.ai/v1", { references: refs })
  assert.deepEqual([xai.path, xai.json.image.type, xai.json.aspect_ratio], ["/images/edits", "image_url", "3:2"])
  const edit = ask("https://api.example.com/v1", { references: [...refs, ...refs] })
  assert.deepEqual([edit.path, edit.form.getAll("image[]").length, edit.form.get("size"), edit.form.get("prompt")], ["/images/edits", 2, "1536x1024", "a cat"])
  // A name that only looks like one of them.
  assert.equal(ask("https://notopenrouter.ai/v1").json.aspect_ratio, undefined)
})

test("what it cost, however the endpoint says so", () => {
  assert.equal(reportedCost({ usage: { cost: 0.04 } }), 0.04)
  assert.equal(reportedCost({ usage: { cost_in_usd_ticks: 200_000_000 } }), 0.02)
  assert.equal(reportedCost({}, new Headers({ "x-litellm-response-cost": "0.03" })), 0.03)
  assert.equal(reportedCost({ cost: 0.005, paymentSource: "USD" }), 0.005)
  for (const j of [{}, { usage: { cost: "x" } }, { usage: { cost: -1 } }, undefined]) assert.equal(reportedCost(j, new Headers()), undefined)
})

test("a picture is saved in the workspace with what it was asked with", async () => {
  const { images, settled, workspace, sent } = setup({ answer: () => reply({ data: [picture, picture], usage: { cost: 0.08 } }) })
  const { id } = images.start({ prompt: " A red fox, at DAWN! ", shape: "square", n: 2 })
  assert.equal(images.list().jobs[0].id, id)
  const { pictures, jobs, month } = await settled()
  assert.deepEqual([pictures.length, jobs.length, month], [2, 0, { cost: 0.08, pictures: 2 }])
  assert.match(pictures[0].name, /^\d{8}-\d{6}-a-red-fox-at-dawn-[0-9a-f]{6}\.png$/)
  assert.deepEqual([pictures[0].prompt, pictures[0].model, pictures[0].cost], ["A red fox, at DAWN!", "pic-1", 0.04])
  assert.deepEqual(fs.readFileSync(path.join(workspace, "images", pictures[0].name)), PNG)
  assert.deepEqual([sent.length, sent[0].url, sent[0].key, sent[0].init.redirect], [1, "https://api.example.com/v1/images/generations", "Bearer sk-one", "error"])
  assert.equal(images.usage()[0].cost, 0.08)
  await images.remove(pictures[0].name)
  assert.deepEqual([images.list().pictures.length, images.list().month.pictures], [1, 2])
})

test("a paid picture isn't lost: the server away for a moment, the gateway restarted", async () => {
  const s = setup({ uploadFails: 1 })
  s.images.start({ prompt: "x" })
  assert.equal((await s.settled()).pictures.length, 1)
  assert.equal(setup({ base: s.base }).images.list().pictures[0].prompt, "x")
})

test("a host that refuses response_format is asked again without it, and only then", async () => {
  const s = setup({ answer: (url, init) => (JSON.parse(init.body).response_format ? reply({ error: { message: "Unknown parameter: 'response_format'" } }, { status: 400 }) : reply({ data: [picture] })) })
  s.images.start({ prompt: "x" })
  assert.deepEqual([(await s.settled()).pictures.length, s.sent.length], [1, 2])
  const t = setup({ answer: () => reply({ error: { message: "Your prompt was rejected sk-abcdefghijklmnopqrstuvwx" } }, { status: 400 }) })
  t.images.start({ prompt: "x" })
  const [job] = (await t.settled()).jobs
  assert.deepEqual([job.status, t.sent.length], ["failed", 1])
  assert.match(job.error, /answered 400: Your prompt was rejected sk-\[redacted\]/)
  t.images.cancel(job.id)
  assert.equal(t.images.list().jobs.length, 0)
})

test("a wrong address says so, not that the model is missing", async () => {
  const page = () => new Response('<!DOCTYPE html><html lang="en"><head>', { status: 404, headers: { "content-type": "text/html" } })
  const s = setup({ answer: page })
  s.images.start({ prompt: "x" })
  assert.match((await s.settled()).jobs[0].error, /answered with a web page, not an image API \(404\).*usually ends in \/v1\.$/)
  await assert.rejects(s.images.models({ baseURL: "https://nano-gpt.com/api" }), /for NanoGPT https:\/\/nano-gpt\.com\/api\/v1/)
})

test("NanoGPT's image models come from their own list", async () => {
  const s = setup({ answer: () => reply({ data: [{ id: "z-image-turbo", architecture: { output_modalities: ["image"] } }] }) })
  assert.deepEqual((await s.images.models({ baseURL: "https://nano-gpt.com/api/v1" })).models, ["z-image-turbo"])
  assert.equal(s.sent[0].url, "https://nano-gpt.com/api/v1/image-models")
})

test("security: the key goes only to the address it was saved with", async () => {
  const { settings, images, sent } = setup({ answer: () => reply({ data: [{ id: "gpt-image-1" }, { id: "gpt-5" }] }) })
  assert.deepEqual((await images.models({ baseURL: "https://api.example.com/v1" })).models, ["gpt-image-1", "gpt-5"])
  await images.models({ baseURL: "https://evil.example.net/v1" })
  await images.models({ baseURL: "http://api.example.com/v1" })
  await images.models({ baseURL: "https://evil.example.net/v1", apiKey: "sk-two" })
  assert.deepEqual(sent.map((s) => s.key), ["Bearer sk-one", null, null, "Bearer sk-two"])
  settings.setImages({ baseURL: "https://api.example.com/v2", model: "m" })
  assert.equal(settings.imageKey(), "sk-one")
  settings.setImages({ baseURL: "https://other.example.com/v1", model: "m" })
  assert.deepEqual([settings.imageKey(), settings.get().images.hasKey], ["", false])
  for (const baseURL of ["ftp://x/v1", "x", "https://me:pw@x.com/v1"]) assert.throws(() => settings.setImages({ baseURL, model: "m" }), /http\(s\) address/)
  assert.throws(() => settings.setImages({ baseURL: "https://x.com/v1", model: " " }), /which model/)
  settings.setImages({ baseURL: "https://x.com/v1", model: "m", apiKey: "k" })
  settings.setImages({ baseURL: "" })
  assert.deepEqual([settings.get().images.baseURL, settings.imageKey()], ["", ""])
  assert.throws(() => images.start({ prompt: "x" }), /Set up an image endpoint/)
})

test("security: a link the endpoint sends can't lead into your network, and gets no key", async () => {
  const link = (url, lookup) => {
    const s = setup({ lookup, answer: (u) => (u.endsWith("/images/generations") ? reply({ data: [{ url }] }) : new Response(PNG)) })
    s.images.start({ prompt: "x" })
    return s.settled().then((l) => ({ ...l, sent: s.sent }))
  }
  const ok = await link("https://cdn.example.org/a.png")
  assert.deepEqual([ok.pictures.length, ok.sent[1].key, ok.sent[1].init.redirect], [1, null, "error"])
  assert.equal((await link("https://api.example.com/files/a.png")).pictures.length, 1)
  assert.equal((await link(`data:image/png;base64,${PNG.toString("base64")}`)).pictures.length, 1)
  const refused = [
    ["http://cdn.example.org/a.png"], ["https://10.0.0.5/a.png"], ["https://[::1]/a.png"], ["https://[::ffff:10.0.0.1]/a.png"], ["http://169.254.169.254/latest"], ["file:///etc/passwd"], ["not a link"],
    ["https://inside.example.org/a.png", async () => [{ address: "93.184.216.34" }, { address: "192.168.1.4" }]],
    ["https://none.example.org/a.png", async () => Promise.reject(new Error("ENOTFOUND"))],
    ["http://caelen-clank_server_1:4096/api/session"],
  ]
  for (const [url, lookup] of refused) {
    const r = await link(url, lookup)
    assert.deepEqual([r.pictures.length, r.sent.length, r.jobs[0]?.status], [0, 1, "failed"], url)
  }
  for (const ip of ["8.8.8.8", "2606:4700::1111"]) assert.ok(isPublicAddress(ip), ip)
  for (const ip of ["100.100.1.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "fd00::1", "fe80::1", "::", "2002:a00:1::", "2001:0:1::"]) assert.ok(!isPublicAddress(ip), ip)
})

test("only pictures are kept, whatever they are called", async () => {
  for (const body of [{ data: [{ b64_json: Buffer.from("<svg onload=alert(1)>").toString("base64") }] }, { data: [] }, { data: "x" }, {}, "<html>"]) {
    const s = setup({ answer: () => reply(body) })
    s.images.start({ prompt: "x" })
    const l = await s.settled()
    assert.deepEqual([l.pictures.length, l.jobs[0].status], [0, "failed"], JSON.stringify(body))
  }
  assert.deepEqual([pictureType(PNG)?.ext, pictureType(Buffer.from([0xff, 0xd8, 0xff, 1]))?.ext, pictureType(Buffer.from("GIF89a")), pictureType(Buffer.alloc(0))], ["png", "jpg", undefined, undefined])
})

test("starting from pictures: yours or an uploaded one, nothing else in the workspace", async () => {
  const s = setup()
  s.images.start({ prompt: "first" })
  const [first] = (await s.settled()).pictures
  s.images.start({ prompt: "bluer", references: [{ name: first.name }, { data: `data:image/png;base64,${PNG.toString("base64")}` }] })
  const made = (await s.settled()).pictures.find((p) => p.prompt === "bluer")
  assert.deepEqual([made.from, s.sent[1].url.endsWith("/images/edits"), s.sent[1].body.getAll("image[]").length], [[first.name], true, 2])
  fs.writeFileSync(path.join(s.workspace, "secret.png"), PNG)
  fs.symlinkSync(path.join(s.workspace, "secret.png"), path.join(s.workspace, "images", "link.png"))
  fs.writeFileSync(path.join(s.workspace, "images", "fake.png"), "SECRET=1")
  const from = (r) => () => s.images.start({ prompt: "x", references: [r] })
  assert.throws(from({ name: "../secret.png" }), /Not a picture/)
  assert.throws(from({ name: "link.png" }), status(404))
  assert.throws(from({ name: "fake.png" }), /PNG, JPEG or WebP/)
  assert.throws(from({ data: "aGk=" }), /PNG, JPEG or WebP/)
  assert.throws(() => s.images.start({ prompt: "x", references: Array(5).fill({ name: first.name }) }), /4 pictures at most/)
  await assert.rejects(s.images.remove("../secret.png"), /Not a picture/)
  assert.ok(!s.images.list().pictures.some((p) => p.name === "link.png"))
})

test("asking: checked first, two at a time, and one can be stopped", async () => {
  const s = setup({ answer: (url, init) => new Promise((_, no) => init.signal.addEventListener("abort", () => no(init.signal.reason))) })
  for (const b of [{}, { prompt: " " }, { prompt: "x", n: 5 }, { prompt: "x", n: 1.5 }, { prompt: "x".repeat(32_001) }]) assert.throws(() => s.images.start(b))
  assert.equal(s.sent.length, 0)
  const a = s.images.start({ prompt: "a" })
  s.images.start({ prompt: "b" })
  assert.throws(() => s.images.start({ prompt: "c" }), status(429))
  s.images.cancel(a.id)
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(s.images.list().jobs.map((j) => j.prompt), ["b"])
  assert.equal(s.images.list().jobs[0].abort, undefined)
  s.images.cancel(s.images.list().jobs[0].id)
})
