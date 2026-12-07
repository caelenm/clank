// Works out which of the gateway's networks is the sandbox (the network the opencode server
// sits on), so the gateway can refuse requests that come from it and the egress proxy can
// serve only it. The sandbox is whichever of our own interfaces' subnets holds the server's
// address. Until that is known, both fail closed.
import dns from "node:dns/promises"
import fs from "node:fs"
import os from "node:os"

/**
 * The default gateway from /proc/net/route (little-endian hex), or undefined. In the gateway
 * container that is the Umbrel host's address on umbrel_main_network: the sandbox and voice
 * networks are internal and have no default route.
 */
export function defaultGateway(text) {
  for (const line of String(text ?? "").split("\n").slice(1)) {
    const [, destination, gateway, flags] = line.trim().split(/\s+/)
    // RTF_GATEWAY (0x2) on the 0.0.0.0 route
    if (destination !== "00000000" || !/^[0-9A-Fa-f]{8}$/.test(gateway ?? "") || !(parseInt(flags, 16) & 0x2)) continue
    const n = parseInt(gateway, 16)
    const ip = [0, 8, 16, 24].map((s) => (n >>> s) & 255).join(".")
    if (ip !== "0.0.0.0") return ip
  }
  return undefined
}

export function ipv4ToInt(ip) {
  const parts = ip.split(".").map(Number)
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return undefined
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0
}

export function normalizeAddress(address) {
  if (!address) return ""
  return address.startsWith("::ffff:") ? address.slice(7) : address
}

export function inCidr(address, cidr) {
  const [base, bitsText] = cidr.split("/")
  const bits = Number(bitsText)
  const ip = ipv4ToInt(normalizeAddress(address))
  const net = ipv4ToInt(base)
  if (ip === undefined || net === undefined || !(bits >= 0 && bits <= 32)) return false
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0
  return (ip & mask) === (net & mask)
}

export function networkOf(cidr) {
  const [base, bits] = cidr.split("/")
  const n = Number(bits)
  const mask = n === 0 ? 0 : (~0 << (32 - n)) >>> 0
  const v = ipv4ToInt(base) & mask
  return `${[24, 16, 8, 0].map((s) => (v >>> s) & 255).join(".")}/${n}`
}

/** IPv4 subnets of our own interfaces that contain one of `addresses`. */
export function sandboxCidrs(addresses, interfaces = os.networkInterfaces()) {
  const own = Object.values(interfaces)
    .flat()
    .filter((i) => i && i.family === "IPv4" && !i.internal && i.cidr)
    .map((i) => networkOf(i.cidr))
  return [...new Set(own.filter((cidr) => addresses.some((a) => inCidr(a, cidr))))]
}

/**
 * Browser requests carry an Origin. Accept the page's own origin (whatever address or name you
 * opened clank by), and any Tailscale address (100.64.0.0/10) or MagicDNS name (*.ts.net), so
 * the app works over your tailnet. Anything else is another site trying to use your Umbrel login.
 */
export function originAllowed(headers) {
  const origin = headers.origin
  if (!origin) return true
  let url
  try {
    url = new URL(origin)
  } catch {
    return false
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false
  // Hostnames only: a proxy in front may forward Host without the port, or with its own.
  const hostname = (h) => h.replace(/:\d+$/, "").replace(/^\[|\]$/g, "")
  const hosts = [headers.host, ...String(headers["x-forwarded-host"] ?? "").split(",")]
    .map((h) => hostname(String(h ?? "").trim().toLowerCase()))
    .filter(Boolean)
  const name = url.hostname.toLowerCase().replace(/^\[|\]$/g, "")
  if (hosts.includes(name)) return true
  // Not any *.ts.net name: ts.net is a public suffix, and anyone can serve a page from their own
  // (Tailscale Funnel). A MagicDNS name works when it is the host clank was opened by (above).
  return inCidr(name, "100.64.0.0/10")
}

/**
 * Every write carries `x-clank: 1` (the web UI adds it to all of its requests). A cross-site page
 * can send a text/plain, form or empty POST without asking first, but a custom header makes the
 * browser ask (a CORS preflight), which the gateway never grants. Reads are left alone.
 */
export const WRITE_HEADER = "x-clank"
export function writeAllowed(headers, method) {
  if (method === "GET" || method === "HEAD") return true
  return headers[WRITE_HEADER] === "1"
}

export function createNetGuard({
  serverHost,
  blockHosts = [],
  proxyHosts = [],
  interval = 15_000,
  onChange = () => {},
  log = console,
  lookup = dns.lookup,
  readRoutes = () => fs.readFileSync("/proc/net/route", "utf8"),
}) {
  let cidrs = []
  // The egress proxy also forwards for the sandbox, so its addresses on any network are refused too.
  let blockedIps = new Set()
  // Umbrel's app proxy (with Umbrel's login in front) is the only client the gateway serves.
  // Other apps share Umbrel's network, so an address that isn't the proxy's is refused. umbrelOS
  // runs that proxy in umbreld, on the host, so it arrives from the host's address on Umbrel's
  // network (our default gateway); older releases (and the test stack) run an app_proxy
  // container, found by name.
  let proxyIps = new Set()
  let lastProxyLookup = 0
  // The server container's own addresses: the only client of the gateway's key-adding port. Other
  // containers on the sandbox network (the mcp container, which runs third-party code) aren't.
  let serverIps = new Set()
  let lastServerLookup = 0
  let timer
  const resolveAll = async (hosts) => {
    const ips = new Set()
    for (const host of hosts) {
      try {
        for (const r of await lookup(host, { all: true, family: 4 })) ips.add(normalizeAddress(r.address))
      } catch {}
    }
    return ips
  }
  async function refreshProxy() {
    lastProxyLookup = Date.now()
    const ips = await resolveAll(proxyHosts)
    try {
      const host = defaultGateway(readRoutes())
      if (host) ips.add(host)
    } catch {}
    if ([...ips].join() !== [...proxyIps].join()) log.info?.(`app proxy: ${[...ips].join(", ") || "not found yet"}`)
    proxyIps = ips
  }
  async function refresh() {
    blockedIps = await resolveAll(blockHosts)
    await refreshProxy()
    try {
      lastServerLookup = Date.now()
      const found = (await lookup(serverHost, { all: true, family: 4 })).map((r) => normalizeAddress(r.address))
      serverIps = new Set(found)
      const next = sandboxCidrs(found)
      if (next.length && next.join() !== cidrs.join()) {
        cidrs = next
        log.info?.(`sandbox network: ${cidrs.join(", ")}`)
        onChange(cidrs)
      }
    } catch (error) {
      if (!cidrs.length) log.warn?.(`sandbox network not found yet (${serverHost}: ${error.code ?? error.message})`)
    }
  }
  return {
    async start() {
      await refresh()
      timer = setInterval(refresh, interval)
      timer.unref()
    },
    stop: () => clearInterval(timer),
    cidrs: () => cidrs,
    known: () => cidrs.length > 0,
    /**
     * True when the request comes from Umbrel's app proxy. An address we don't know is looked up
     * again (at most once a second), so a proxy that was just (re)created isn't refused for long.
     */
    async fromProxy(address) {
      const a = normalizeAddress(address)
      if (proxyIps.has(a)) return true
      if (Date.now() - lastProxyLookup > 1000) await refreshProxy()
      return proxyIps.has(a)
    },
    proxyKnown: () => proxyIps.size > 0,
    /**
     * True when the request comes from clank's server container (looked up again at most once a
     * second when the address is new, so a recreated server isn't refused for long).
     */
    async fromServer(address) {
      const a = normalizeAddress(address)
      if (!serverIps.has(a) && Date.now() - lastServerLookup > 1000) {
        lastServerLookup = Date.now()
        try {
          serverIps = new Set((await lookup(serverHost, { all: true, family: 4 })).map((r) => normalizeAddress(r.address)))
        } catch {}
      }
      return serverIps.has(a)
    },
    proxyAddresses: () => [...proxyIps],
    /** True when the request comes from the sandbox, or when we can't tell yet. */
    blocked(address) {
      if (!cidrs.length) return true
      if (blockedIps.has(normalizeAddress(address))) return true
      return cidrs.some((cidr) => inCidr(address, cidr))
    },
  }
}
