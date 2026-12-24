// Settings → Internet & sandbox → SOCKS5 proxy. The agent's public web traffic goes out through it:
// Squid still decides what is allowed, then hands the request to clank-socks (egress/socks), which
// speaks SOCKS5. This file checks what is typed in Settings and answers its Test button.
import dns from "node:dns/promises"
import net from "node:net"
import { UserError, isHostName } from "./settings.mjs"

export const SOCKS_DEFAULT = { enabled: false, host: "", port: 1080, username: "" }
// The first of these this machine's DNS knows (some networks don't resolve example.com).
const TEST_HOSTS = ["example.com", "github.com"]

/** The settings after `input`, without the password (kept apart, like the other secrets). */
export function normalizeSocks(input, current) {
  const next = { ...SOCKS_DEFAULT, ...current }
  if (input.host !== undefined) {
    const host = String(input.host).trim().toLowerCase().replace(/^\[|\]$/g, "")
    if (host && !isHostName(host) && !net.isIP(host)) throw new UserError("SOCKS5 host: a name or an IP address only, e.g. 192.168.1.20 (no socks5:// and no port)")
    if (host === "localhost" || host === "::1" || host.startsWith("127."))
      throw new UserError("Here localhost is clank's own container. Use this machine's IP address, or host.docker.internal in the desktop apps")
    next.host = host
  }
  if (input.port !== undefined) {
    const port = Number(input.port)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UserError("SOCKS5 port: 1 to 65535")
    next.port = port
  }
  if (input.username !== undefined) next.username = String(input.username).trim()
  if (Buffer.byteLength(next.username) > 255) throw new UserError("SOCKS5 username: up to 255 bytes")
  if (typeof input.password === "string") {
    if (Buffer.byteLength(input.password) > 255) throw new UserError("SOCKS5 password: up to 255 bytes")
    if (input.password && !next.username) throw new UserError("Enter the SOCKS5 username that goes with the password")
  }
  if (input.enabled !== undefined) next.enabled = Boolean(input.enabled)
  if (next.enabled && !next.host) throw new UserError("Enter the SOCKS5 proxy's host first")
  return { enabled: next.enabled, host: next.host, port: next.port, username: next.username }
}

const REPLIES = { 1: "it failed", 2: "its rules don't allow it", 3: "the network is unreachable", 4: "the host is unreachable", 5: "the connection was refused", 6: "it timed out", 7: "it doesn't support CONNECT", 8: "it doesn't support that address type" }

/**
 * Signs in to the proxy and asks it for a connection to a public site's port 443, as clank-socks does
 * (the name is looked up here). Nothing is sent over that connection.
 */
export async function testSocks({ host, port, username = "", password = "" }, { timeout = 10_000, lookup = (h) => dns.lookup(h, { family: 4 }) } = {}) {
  const started = Date.now()
  const where = `${host}:${port}`
  let site, address
  for (site of TEST_HOSTS) {
    address = await lookup(site).then((r) => r.address, () => undefined)
    if (address) break
  }
  if (!address) throw new UserError(`This machine's DNS doesn't answer for ${TEST_HOSTS.join(" or ")}, so the proxy wasn't tested`, 502)
  const socket = net.connect({ host, port })
  const timer = setTimeout(() => socket.destroy(new Error(`no answer in ${timeout / 1000} seconds`)), timeout)
  let pending = Buffer.alloc(0)
  const chunks = socket[Symbol.asyncIterator]()
  const read = async (n) => {
    while (pending.length < n) {
      const { value, done } = await chunks.next()
      if (done) throw new UserError(`${where} closed the connection. Is it a SOCKS5 proxy?`, 502)
      pending = Buffer.concat([pending, value])
    }
    const out = pending.subarray(0, n)
    pending = pending.subarray(n)
    return out
  }
  try {
    const method = username ? 2 : 0
    socket.write(Buffer.from([5, 1, method]))
    const choice = await read(2)
    if (choice[0] !== 5) throw new UserError(`${where} answered, but not as a SOCKS5 proxy`, 502)
    if (choice[1] !== method) throw new UserError(username ? "The proxy doesn't take a username and password" : "The proxy needs a username and password", 502)
    if (username) {
      const [u, p] = [Buffer.from(username), Buffer.from(password)]
      socket.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([p.length]), p]))
      if ((await read(2))[1] !== 0) throw new UserError("The proxy refused the username or password", 502)
    }
    socket.write(Buffer.from([5, 1, 0, 1, ...address.split(".").map(Number), 443 >> 8, 443 & 255]))
    const code = (await read(4))[1]
    if (code !== 0) throw new UserError(`The proxy answered but couldn't reach ${site}: ${REPLIES[code] ?? `code ${code}`}`, 502)
    return { ok: true, site, ms: Date.now() - started }
  } catch (e) {
    if (e instanceof UserError) throw e
    throw new UserError(`Could not reach ${where}: ${e.code ?? e.message}`, 502)
  } finally {
    clearTimeout(timer)
    socket.destroy()
  }
}
