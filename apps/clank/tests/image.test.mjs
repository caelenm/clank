// The /image command's gateway side: settings, request, response handling and storage.
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createSettings } from "../gateway/settings.mjs"
import { generateImages, imageEndpointUrl, imageRequest, listImages, parseImageCommand, saveImages } from "../gateway/image.mjs"

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4830000000049454e44ae426082", "hex")
const answer = (status, body) => ({ ok: status < 400, status, json: async () => body, arrayBuffer: async () => body })

test("image endpoint URL: a full generations URL or a base URL", () => {
  assert.equal(imageEndpointUrl("https://nano-gpt.com/api/v1/images/generations"), "https://nano-gpt.com/api/v1/images/generations")
  assert.equal(imageEndpointUrl("https://nano-gpt.com/api/v1/"), "https://nano-gpt.com/api/v1/images/generations")
  assert.throws(() => imageEndpointUrl("ftp://x"), /http\(s\)/)
})

test("/image command: prompt and options; other text is not one", () => {
  assert.deepEqual(parseImageCommand("/image a red fox"), { prompt: "a red fox", n: 1, size: undefined })
  assert.deepEqual(parseImageCommand("/image --n 2 --size 1024x1536 a fox"), { prompt: "a fox", n: 2, size: "1024x1536" })
  assert.equal(parseImageCommand("/images x"), undefined)
  assert.equal(parseImageCommand("draw /image x"), undefined)
  assert.deepEqual(parseImageCommand("/image"), { prompt: "", n: 1, size: undefined })
})

test("image request: validated before anything is sent", () => {
  assert.deepEqual(imageRequest({ prompt: " fox " }, "flux"), { model: "flux", prompt: "fox", n: 1, response_format: "b64_json" })
  assert.throws(() => imageRequest({ prompt: "" }, "flux"), /what to draw/)
  assert.throws(() => imageRequest({ prompt: "x", n: 9 }, "flux"), /--n/)
  assert.throws(() => imageRequest({ prompt: "x", size: "huge" }, "flux"), /--size/)
  assert.throws(() => imageRequest({ prompt: "x" }, ""), /image model/)
})

test("image generation: one POST with the key; b64 and url answers; errors are clear", async () => {
  const calls = []
  const fake = async (url, init) => {
    calls.push({ url, init })
    if (url === "https://cdn.example.com/a.png") return answer(200, PNG)
    return answer(200, { data: [{ b64_json: PNG.toString("base64") }, { url: "https://cdn.example.com/a.png" }, { url: "http://evil.example/b.png" }, { b64_json: "bm90IGFuIGltYWdl" }] })
  }
  const request = imageRequest({ prompt: "fox", n: 2 }, "flux")
  const out = await generateImages({ url: "https://nano-gpt.com/api/v1/images/generations", key: "sk-img", request, fetchImpl: fake })
  assert.equal(out.length, 2)
  assert.ok(out.every((i) => i.mime === "image/png"))
  assert.equal(calls[0].init.headers.authorization, "Bearer sk-img")
  assert.deepEqual(JSON.parse(calls[0].init.body), request)
  // Plain http to another host is never fetched.
  assert.ok(!calls.some((c) => c.url.startsWith("http://evil")))
  await assert.rejects(generateImages({ url: "https://x/images/generations", request, fetchImpl: async () => answer(402, { error: { message: "Insufficient balance" } }) }), /Insufficient balance/)
  await assert.rejects(generateImages({ url: "https://x/images/generations", request, fetchImpl: async () => answer(200, { data: [] }) }), /no image/)
})

test("generated images are saved per session and listed in order", () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "clank-img-"))
  assert.deepEqual(listImages(ws, "ses_1"), [])
  const [a] = saveImages(ws, "ses_1", "A red fox!", "flux", [{ buf: PNG, mime: "image/png" }], 1000)
  assert.equal(a.path, ".chats/files/generated/ses_1/1000-a-red-fox.png")
  assert.ok(fs.readFileSync(path.join(ws, a.path)).equals(PNG))
  saveImages(ws, "ses_1", "two", "flux", [{ buf: PNG, mime: "image/png" }, { buf: PNG, mime: "image/png" }], 2000)
  assert.deepEqual(listImages(ws, "ses_1").map((r) => r.time), [1000, 2000, 2000])
  fs.rmSync(path.join(ws, a.path))
  assert.equal(listImages(ws, "ses_1").length, 2)
  assert.throws(() => listImages(ws, "../etc"), /Bad session/)
  assert.throws(() => saveImages(ws, "a/b", "x", "m", []), /Bad session/)
})

test("image settings: key kept apart, off clears it, shown only as hasKey", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-imgset-"))
  const s = createSettings({ stateDir: `${dir}/state`, configDir: `${dir}/config`, egressDir: `${dir}/egress`, log: {} })
  s.setImage({ url: "https://nano-gpt.com/api/v1/images/generations", model: "hidream", apiKey: "sk-img" })
  assert.deepEqual(s.get().image, { url: "https://nano-gpt.com/api/v1/images/generations", model: "hidream", hasKey: true })
  assert.equal(s.imageKey(), "sk-img")
  assert.ok(!fs.readFileSync(`${dir}/state/settings.json`, "utf8").includes("sk-img"))
  // Not written where opencode (and so the agent) reads its config.
  assert.ok(!fs.existsSync(s.files.opencodeFile) || !fs.readFileSync(s.files.opencodeFile, "utf8").includes("nano-gpt"))
  assert.throws(() => s.setImage({ model: "" }), /model/)
  s.setImage({ url: "" })
  assert.deepEqual(s.get().image, { url: "", model: "", hasKey: false })
  assert.equal(s.imageKey(), "")
})
