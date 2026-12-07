// clank's service worker: just enough to install the UI as an app, and to say so plainly when
// the Umbrel can't be reached. It must never strand a browser on an old build, so:
//
// - Navigations go to the network first. The page, Umbrel's login redirect and every update come
//   from the gateway; only when the network fails is the offline page shown.
// - /assets/* is cache first. Vite names those files by content hash, so a cached one is always
//   the right one, and a new build asks for new names.
// - Everything else (the API, the manifest) goes straight through: replies stream, and a cached
//   manifest would hide an update.

const VERSION = "1"
const OFFLINE_CACHE = `clank-offline-${VERSION}`
const ASSET_CACHE = `clank-assets-${VERSION}`
const OFFLINE = "/offline.html"
const MAX_ASSETS = 80

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(OFFLINE_CACHE)
      .then((cache) => cache.addAll([OFFLINE, "/icon-192.png", "/icon-512.png"]))
      .then(() => self.skipWaiting()),
  )
})

self.addEventListener("activate", (event) => {
  const keep = [OFFLINE_CACHE, ASSET_CACHE]
  event.waitUntil(
    caches
      .keys()
      .then((names) => Promise.all(names.filter((name) => !keep.includes(name)).map((name) => caches.delete(name))))
      .then(() => self.clients.claim()),
  )
})

self.addEventListener("fetch", (event) => {
  const { request } = event
  const url = new URL(request.url)
  if (request.method !== "GET" || url.origin !== self.location.origin) return

  if (request.mode === "navigate") {
    event.respondWith(fetch(request).catch(() => caches.match(OFFLINE).then((page) => page ?? Response.error())))
    return
  }

  if (!url.pathname.startsWith("/assets/")) return
  event.respondWith(
    caches.open(ASSET_CACHE).then(async (cache) => {
      const hit = await cache.match(request)
      if (hit) return hit
      const response = await fetch(request)
      if (response.ok) {
        await cache.put(request, response.clone())
        const keys = await cache.keys()
        for (const key of keys.slice(0, Math.max(0, keys.length - MAX_ASSETS))) await cache.delete(key)
      }
      return response
    }),
  )
})
