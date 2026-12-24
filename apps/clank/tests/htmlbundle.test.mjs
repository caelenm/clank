// Shared web pages: made self-contained (gateway/htmlbundle.mjs), and shown running but shut off
// from clank and the network (gateway/files.mjs createPageViewer).
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { bundleHtml, insertFirst } from "../gateway/htmlbundle.mjs"
import { createPageViewer } from "../gateway/files.mjs"

function site(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clank-page-"))
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    fs.writeFileSync(path.join(dir, name), body)
  }
  const readLocal = async (p) => (p.startsWith(dir) && fs.existsSync(p) ? fs.readFileSync(p) : undefined)
  return { dir, bundle: (fetchRemote) => bundleHtml(files["index.html"], { file: path.join(dir, "index.html"), readLocal, fetchRemote }) }
}
const decoded = (html, type) => [...html.matchAll(new RegExp(`data:${type};base64,([A-Za-z0-9+/=]+)`, "g"))].map((m) => Buffer.from(m[1], "base64").toString())

test("a page that needs nothing is left exactly as it is", async () => {
  const html = '<!doctype html><h1 style="background:url(data:image/png;base64,AA)">Hi</h1><a href="#x">x</a><script>let a = 1 < 2</script>'
  assert.deepEqual(await site({ "index.html": html }).bundle(), { html, missing: [] })
})

test("scripts, styles, images and fonts go in; defer keeps its meaning", async () => {
  const { html, missing } = await site({
    "index.html": '<!doctype html><link rel="stylesheet" href="css/a.css" integrity="x"><script defer src="/app.js?v=1" crossorigin></script><img src="p.png" srcset="p.png 1x, big.png 2x"><!-- <img src="no.png"> -->',
    "css/a.css": '@import "b.css"; body { background: url("../p.png") }',
    "css/b.css": "h1 { color: red }",
    "app.js": 'document.title = "</script>"',
    "p.png": "PNG",
    "big.png": "BIG",
  }).bundle()
  assert.deepEqual(missing, [])
  assert.match(html, /<script defer src="data:text\/javascript;base64,[^"]+"><\/script>/)
  assert.doesNotMatch(html, /integrity|crossorigin/)
  assert.deepEqual(decoded(html, "text/javascript"), ['document.title = "</script>"'])
  const [css] = decoded(html, "text/css")
  assert.match(css, /@import url\("data:text\/css;base64,/)
  assert.match(css, /url\("data:image\/png;base64,UE5H"\)/)
  assert.match(html, /srcset="data:image\/png;base64,UE5H 1x, data:image\/png;base64,QklH 2x"/)
  assert.match(html, /<!-- <img src="no.png"> -->/)
})

test("modules: shared once through an import map, with the page's own map and packages from the web", async () => {
  const asked = []
  const { html, missing } = await site({
    "index.html": '<!doctype html><script type="importmap">{"imports":{"three":"https://cdn.test/three.js","three/addons/":"https://cdn.test/jsm/"}}</script><script type="module" src="./main.js"></script>',
    "main.js": 'import * as T from "three"\nimport { O } from "three/addons/o.js"\nimport { b } from "./b.js"\n// import x from "./example.js"\nconsole.log(T, O, b)',
    "b.js": 'import "./main.js"; export const b = 1',
  }).bundle(async (url) => {
    asked.push(url)
    return { "https://cdn.test/three.js": { body: Buffer.from('export * from"./core.js"'), type: "text/javascript; charset=utf-8" }, "https://cdn.test/core.js": { body: Buffer.from("export const core = 1") }, "https://cdn.test/jsm/o.js": { body: Buffer.from('import { core } from "three"; export const O = core') } }[url]
  })
  assert.deepEqual(missing, [])
  assert.deepEqual(asked.sort(), ["https://cdn.test/core.js", "https://cdn.test/jsm/o.js", "https://cdn.test/three.js"], "each once")
  assert.equal(html.match(/type="importmap"/g).length, 1)
  assert.ok(html.indexOf("importmap") < html.indexOf('type="module"'))
  const map = JSON.parse(/<script type="importmap">(.*?)<\/script>/.exec(html)[1]).imports
  const code = Object.fromEntries(Object.entries(map).filter(([k]) => k.startsWith("clank-module-")).map(([k, v]) => [k, Buffer.from(v.split(",")[1], "base64").toString()]))
  const threeName = Object.entries(code).find(([, c]) => c.startsWith("export * from"))[0]
  assert.ok(Object.values(code).filter((c) => c.includes(`"${threeName}"`)).length === 2, "main and the addon import the same three")
  assert.match(Object.values(code).join("\n"), /\/\/ import x from ".\/example.js"/)
  assert.deepEqual(await site({ "index.html": html }).bundle(), { html, missing: [] }, "a page made self-contained stays as it is")
})

test("what can't go in is named: a refused address, and files a script loads as it runs", async () => {
  const { html, missing } = await site({ "index.html": '<script src="https://cdn.test/x.js"></script><script>load("horse.glb"); load("nothere.glb")</script>', "horse.glb": "x" }).bundle(async () => undefined)
  assert.deepEqual(missing, ["https://cdn.test/x.js", "horse.glb"])
  assert.match(html, /src="https:\/\/cdn.test\/x.js"/)
})

test("something put first goes after the doctype, so the page keeps its mode", () => {
  assert.equal(insertFirst("\n<!-- a --><!DOCTYPE html><p>", "X"), "\n<!-- a --><!DOCTYPE html>X<p>")
  assert.equal(insertFirst("<p>", "X"), "X<p>")
})

test("viewing a page: a frame of clank's, then the page once, with scripts and no network", async () => {
  const { dir } = site({ "index.html": "<!doctype html><script src=a.js></script><img src=../../secret.png>", "a.js": "1", "notes.txt": "x" })
  let time = 1000
  const viewer = createPageViewer({ workspace: dir, now: () => time })
  const get = async (what, query) => {
    const out = {}
    await viewer[what]({}, { writeHead: (status, headers) => Object.assign(out, { status, headers }), end: (body) => (out.body = body) }, new URL(`http://x/?${new URLSearchParams(query)}`))
    return out
  }
  const frame = await get("view", { path: path.join(dir, "index.html") })
  assert.match(frame.headers["content-security-policy"], /default-src 'none'; frame-src 'self'/)
  assert.doesNotMatch(frame.headers["content-security-policy"], /script-src/)
  assert.match(frame.body, /isn't part of the file/, "says what is missing")
  const id = /run\?id=([\w-]+)"/.exec(frame.body)[1]
  assert.doesNotMatch(/sandbox="([^"]*)"/.exec(frame.body)[1], /same-origin|popups|top-navigation/)
  const page = await get("run", { id })
  const csp = page.headers["content-security-policy"]
  assert.match(csp, /^sandbox allow-scripts/)
  assert.doesNotMatch(csp, /same-origin|https?:|'self'(?!$)/, "nothing from anywhere, and its own origin")
  assert.match(page.body, /^<!doctype html><script>.*localStorage/s)
  assert.match(page.body, /src="data:text\/javascript;base64,MQ=="/)
  await assert.rejects(get("run", { id }), /again/, "only once")
  const late = /run\?id=([\w-]+)"/.exec((await get("view", { path: path.join(dir, "index.html") })).body)[1]
  time += 61_000
  await assert.rejects(get("run", { id: late }), /again/, "and not for long")
  await assert.rejects(get("view", { path: path.join(dir, "notes.txt") }), /Not a web page/)
  await assert.rejects(get("view", { path: path.join(os.tmpdir(), "x.html") }), /No such file|workspace/)
})
