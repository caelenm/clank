// Stands in for "the internet" in the sandbox test: answers HTTP on :80 and accepts TCP on :443
// and :22, so tests can tell "the proxy refused" from "the connection got through". Files under
// fixtures/web/<host>/ are served as they are (the packs test downloads a tarball from here).
import http from "node:http"
import net from "node:net"
import fs from "node:fs"
import path from "node:path"
import { startOAuthMcp } from "./fixtures/mcp/oauth-mcp.mjs"
const ROOT = new URL("./fixtures/web/", import.meta.url).pathname
http
  .createServer((req, res) => {
    const host = String(req.headers.host ?? "").replace(/:\d+$/, "")
    const file = path.join(ROOT, host, decodeURIComponent(new URL(req.url, "http://x").pathname))
    if (file.startsWith(ROOT) && fs.existsSync(file) && fs.statSync(file).isFile()) {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": fs.statSync(file).size })
      return fs.createReadStream(file).pipe(res)
    }
    res.writeHead(200, { "content-type": "text/plain" })
    res.end(`fake web: ${req.headers.host}${req.url}\n`)
  })
  .listen(80)
for (const port of [443, 22]) net.createServer((s) => s.end(`fake ${port}\n`)).listen(port)
// A remote MCP server that needs OAuth sign-in (test-mcp.sh).
startOAuthMcp(8700)
console.log("fake web on :80, :443, :22; OAuth MCP on :8700")
