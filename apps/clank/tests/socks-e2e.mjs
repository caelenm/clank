// The parts of tests/test-socks.sh that run in containers: node tests/socks-e2e.mjs <role>
//   web      "the internet" and a configured host: answers with the address that connected
//   socks    a SOCKS5 proxy (me / pw) that connects where it is told
//   rules    writes the egress rules with the gateway's own code: rules '<settings as JSON>'
//   get      GET through the egress proxy: prints "<status> <body>", or the proxy's own error code
//   connect  the same through a CONNECT tunnel
import http from "node:http"
import net from "node:net"

const [role, arg] = process.argv.slice(2)
const plain = (address) => String(address).replace(/^::ffff:/, "")

if (role === "web") {
  for (const port of [80, 443, 8080])
    http.createServer((req, res) => {
      console.log(`hit ${req.headers.host} from ${plain(req.socket.remoteAddress)}`)
      res.end(plain(req.socket.remoteAddress))
    }).listen(port)
}

if (role === "socks") {
  net.createServer(async (c) => {
    c.on("error", () => {})
    const next = () => new Promise((resolve) => c.once("data", resolve))
    const hello = await next()
    if (hello[2] !== 2) return c.end(Buffer.from([5, 255]))
    c.write(Buffer.from([5, 2]))
    if ((await next()).toString("latin1") !== "\x01\x02me\x02pw") return c.end(Buffer.from([1, 1]))
    c.write(Buffer.from([1, 0]))
    const ask = await next()
    if (ask[3] !== 1) return c.end(Buffer.from([5, 8, 0, 1, 0, 0, 0, 0, 0, 0]))
    const up = net.connect({ host: [...ask.subarray(4, 8)].join("."), port: ask.readUInt16BE(8) }, () => {
      c.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]))
      c.pipe(up).pipe(c)
    })
    up.on("error", () => c.destroy())
  }).listen(1080)
}

if (role === "rules") {
  const { createSettings } = await import("../gateway/settings.mjs")
  const { mode, clients, socks } = JSON.parse(arg)
  const s = createSettings({ stateDir: "/tmp/state", configDir: "/tmp/config", egressDir: "/egress", log: {} })
  s.setClients([clients])
  s.setSearch({ provider: "searxng", searxngURL: "http://searxng-web:8080" })
  s.setEgress(mode)
  s.setSocks(socks)
}

const proxy = { host: "clank-egress", port: 3128, timeout: 15_000 }
const show = (res) => {
  let body = ""
  res.on("data", (d) => (body += d)).on("end", () => (console.log(res.statusCode, res.statusCode === 200 ? body : (res.headers["x-squid-error"] ?? "").split(" ")[0]), process.exit(0)))
}
const failed = (e) => (console.log("error", e.message), process.exit(0))
if (role === "get") http.get({ ...proxy, path: arg, headers: { host: new URL(arg).host } }, show).on("error", failed)
if (role === "connect")
  http.request({ ...proxy, method: "CONNECT", path: arg })
    .on("connect", (res, socket) => {
      if (res.statusCode !== 200) return console.log(res.statusCode), process.exit(0)
      http.get({ createConnection: () => socket, path: "/", headers: { host: arg } }, show).on("error", failed)
    })
    .on("error", failed)
    .end()
