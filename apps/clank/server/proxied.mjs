// GET through the egress proxy (HTTP_PROXY), which node's own fetch doesn't use. Shared by the
// clank MCP server's web_search and share_file, and the offline library (kiwix.mjs). The proxy is the sandbox's
// only way out, so every request here is checked against the gateway's Squid rules.
import http from "node:http"
import https from "node:https"
import tls from "node:tls"

export function proxiedGet(target, { proxy = process.env.HTTP_PROXY || process.env.http_proxy, timeout = 20_000, max = 2 * 1024 * 1024, headers: extra = {}, raw = false } = {}) {
  const url = new URL(target)
  const secure = url.protocol === "https:"
  const port = Number(url.port) || (secure ? 443 : 80)
  return new Promise((resolve, reject) => {
    const done = (res) => {
      let size = 0
      const chunks = []
      res.on("data", (c) => {
        size += c.length
        if (size > max) return res.destroy(new Error("response too large"))
        chunks.push(c)
      })
      res.on("end", () => resolve({ status: res.statusCode, body: raw ? Buffer.concat(chunks) : Buffer.concat(chunks).toString("utf8"), headers: res.headers }))
      res.on("error", reject)
    }
    const headers = { accept: "application/json", "user-agent": "clank", ...extra }
    if (!proxy) {
      const r = (secure ? https : http).get(url, { headers, timeout }, done)
      r.on("timeout", () => r.destroy(new Error("timed out")))
      return r.on("error", reject)
    }
    const p = new URL(proxy)
    if (!secure) {
      const r = http.get({ host: p.hostname, port: Number(p.port) || 80, path: url.href, headers: { ...headers, host: url.host }, timeout }, done)
      r.on("timeout", () => r.destroy(new Error("timed out")))
      return r.on("error", reject)
    }
    const c = http.request({ host: p.hostname, port: Number(p.port) || 80, method: "CONNECT", path: `${url.hostname}:${port}`, timeout })
    c.on("connect", (res, socket) => {
      if (res.statusCode !== 200) return reject(new Error(`the proxy refused ${url.hostname} (${res.statusCode})`))
      const r = https.get(url, { headers, timeout, createConnection: () => tls.connect({ socket, servername: url.hostname }) }, done)
      r.on("timeout", () => r.destroy(new Error("timed out")))
      r.on("error", reject)
    })
    c.on("timeout", () => c.destroy(new Error("timed out")))
    c.on("error", reject)
    c.end()
  })
}
