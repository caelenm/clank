// Unit tests for web/public/sw.js, clank's service worker: node --test apps/clank/tests/pwa.test.mjs
//
// It runs the real file against stand-ins for the worker globals, so what is checked is the
// policy itself: a launch goes to the network first and falls back to the offline page, hashed
// assets are served from cache, and nothing touches the API.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import vm from "node:vm"

const PUBLIC = path.join(import.meta.dirname, "..", "web", "public")
const SW = path.join(PUBLIC, "sw.js")
const OFFLINE_HTML = fs.readFileSync(path.join(PUBLIC, "offline.html"), "utf8")
const ORIGIN = "http://clank.test"

function worker({ online = true } = {}) {
  const handlers = {}
  const stores = new Map()
  const calls = { fetched: [], cached: [] }
  const store = (name) => {
    if (!stores.has(name)) stores.set(name, new Map())
    const entries = stores.get(name)
    return {
      addAll: async (urls) => {
        for (const u of urls) entries.set(ORIGIN + u, new Response(u === "/offline.html" ? OFFLINE_HTML : "shell " + u))
      },
      match: async (request) => {
        calls.cached.push(request)
        const hit = entries.get(typeof request === "string" ? ORIGIN + request : request.url)
        return hit?.clone()
      },
      put: async (request, response) => entries.set(request.url, response),
      keys: async () => [...entries.keys()].map((url) => ({ url })),
      delete: async (key) => entries.delete(typeof key === "string" ? ORIGIN + key : key.url),
    }
  }
  const caches = {
    open: async (name) => store(name),
    keys: async () => [...stores.keys()],
    delete: async (name) => stores.delete(name),
    match: async (request) => {
      for (const name of stores.keys()) {
        const hit = await store(name).match(request)
        if (hit) return hit
      }
    },
  }
  const fetch = async (request) => {
    calls.fetched.push(request.url)
    if (!online) throw new TypeError("fetch failed")
    return new Response("network " + request.url, { status: 200 })
  }
  const self = {
    location: new URL(ORIGIN + "/sw.js"),
    addEventListener: (type, fn) => ((handlers[type] ??= []).push(fn)),
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
  }
  vm.runInNewContext(fs.readFileSync(SW, "utf8"), { self, caches, fetch, URL, Response, Promise, console })
  const run = async (type, event) => {
    const waits = []
    event.waitUntil = (p) => waits.push(p)
    event.respondWith = (p) => (event.response = p)
    for (const fn of handlers[type] ?? []) fn(event)
    await Promise.all(waits)
    return event.response
  }
  const request = (url, mode = "no-cors", method = "GET") => ({ url: ORIGIN + url, mode, method })
  return { run, request, calls, stores, setOnline: (v) => (online = v) }
}

const install = async (w) => {
  await w.run("install", {})
  await w.run("activate", {})
}

test("install keeps the offline page, and activate drops caches from other versions", async () => {
  const w = worker()
  w.stores.set("clank-assets-old", new Map())
  await install(w)
  assert.deepEqual([...w.stores.keys()], ["clank-offline-1"], "the old version's cache is gone")
  const cached = [...w.stores.get("clank-offline-1").keys()]
  assert.ok(cached.includes(ORIGIN + "/offline.html"))
  assert.ok(cached.includes(ORIGIN + "/icon-192.png"))
  // Not the page itself: a cached index.html would outlive an update.
  assert.ok(!cached.includes(ORIGIN + "/"))
})

test("a launch goes to the network, and only a failure falls back to the offline page", async () => {
  const w = worker()
  await install(w)
  const online = { request: w.request("/s/abc", "navigate") }
  assert.equal(await (await w.run("fetch", online)).text(), "network " + ORIGIN + "/s/abc")

  w.setOnline(false)
  const offline = { request: w.request("/s/abc", "navigate") }
  const page = await w.run("fetch", offline)
  assert.equal(page.status, 200)
  assert.match(await page.text(), /clank can't reach its server/)
})

test("hashed assets are served from cache after the first fetch", async () => {
  const w = worker()
  await install(w)
  const first = await w.run("fetch", { request: w.request("/assets/index-abc123.js") })
  assert.equal(await first.text(), "network " + ORIGIN + "/assets/index-abc123.js")
  const fetches = w.calls.fetched.length
  const second = await w.run("fetch", { request: w.request("/assets/index-abc123.js") })
  assert.equal(await second.text(), "network " + ORIGIN + "/assets/index-abc123.js")
  assert.equal(w.calls.fetched.length, fetches, "served from the cache, no second request")
})

test("the asset cache stops at 300 files, so it can't grow with every build", async () => {
  const w = worker()
  await install(w)
  for (let i = 0; i < 305; i++) await w.run("fetch", { request: w.request(`/assets/chunk-${i}.js`) })
  const assets = [...w.stores.keys()].find((name) => name.startsWith("clank-assets-"))
  assert.equal(w.stores.get(assets).size, 300)
  assert.ok(w.stores.get(assets).has(ORIGIN + "/assets/chunk-304.js"), "the newest are the ones kept")
})

test("the API, the manifest and other origins are never intercepted", async () => {
  const w = worker()
  await install(w)
  for (const [url, mode] of [
    ["/api/session", "cors"],
    ["/clank/api/settings", "cors"],
    ["/manifest.webmanifest", "no-cors"],
  ]) {
    assert.equal(await w.run("fetch", { request: w.request(url, mode) }), undefined, url + " left alone")
  }
  const elsewhere = { url: "https://umbrel.local:8517/", mode: "navigate", method: "GET" }
  assert.equal(await w.run("fetch", { request: elsewhere }), undefined, "another origin left alone")
  assert.equal(await w.run("fetch", { request: w.request("/api/session", "cors", "POST") }), undefined, "a POST left alone")
})
