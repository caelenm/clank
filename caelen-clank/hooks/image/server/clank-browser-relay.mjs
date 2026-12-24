#!/usr/bin/env node
// Lets the gateway reach the shared Chromium's DevTools. Chromium listens on loopback only (it no
// longer takes --remote-debugging-address), so this passes connections on from this container's
// address on the sandbox network, and only the gateway's: DevTools means control of the browser.
// Started by clank-browser; ends by itself soon after Chromium does.
import dns from "node:dns/promises"
import net from "node:net"
import os from "node:os"

const PORT = Number(process.env.CLANK_BROWSER_PORT ?? 9222)
// The same setting that keeps opencode's API to the gateway (patches/0006).
const PEERS = (process.env.OPENCODE_API_ALLOWED_PEERS ?? "").split(",").map((p) => p.trim()).filter(Boolean)
const plain = (address) => String(address).replace(/^::ffff:/, "")

async function allowed(address) {
  for (const peer of PEERS) {
    const found = net.isIP(peer) ? [{ address: peer }] : await dns.lookup(peer, { all: true }).catch(() => [])
    if (found.some((f) => f.address === address)) return true
  }
  return false
}

const server = (address) =>
  net
    .createServer({ pauseOnConnect: true }, async (client) => {
      client.on("error", () => client.destroy())
      if (!(await allowed(plain(client.remoteAddress)))) return client.destroy()
      const chrome = net.connect(PORT, "127.0.0.1")
      chrome.on("error", () => client.destroy())
      chrome.on("close", () => client.destroy())
      client.on("close", () => chrome.destroy())
      client.pipe(chrome).pipe(client)
      client.resume()
    })
    // Taken already: another relay is running.
    .on("error", () => process.exit(0))
    .listen(PORT, address)

for (const a of Object.values(os.networkInterfaces()).flat()) if (a.family === "IPv4" && !a.internal) server(a.address)

let misses = 0
setInterval(() => {
  const s = net.connect(PORT, "127.0.0.1")
  s.on("connect", () => ((misses = 0), s.destroy()))
  s.on("error", () => ++misses >= 2 && process.exit(0))
}, 3000)
