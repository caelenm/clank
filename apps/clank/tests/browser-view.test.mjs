// The side panel's Browser tab against a real headless Chromium (skipped when none is installed).
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { EventEmitter } from "node:events"
import { cleanFrame, createBrowserView, pickTarget } from "../gateway/browser.mjs"

const CHROME = process.env.CLANK_TEST_CHROME ?? ["/opt/pw-browsers/chromium_headless_shell-1243/chrome-headless-shell-linux64/chrome-headless-shell", "/opt/pw-browsers/chromium-1243/chrome-linux64/chrome"].find((p) => fs.existsSync(p))

test("browser view helpers", () => {
  assert.equal(pickTarget([{ type: "service_worker", webSocketDebuggerUrl: "ws://x" }, { type: "page", url: "devtools://x", webSocketDebuggerUrl: "ws://y" }, { type: "page", id: "p", url: "https://a", webSocketDebuggerUrl: "ws://z" }]).id, "p")
  assert.equal(pickTarget(undefined), undefined)
  assert.equal(cleanFrame("/9j/4AAQSkZJRg=="), "/9j/4AAQSkZJRg==")
  assert.equal(cleanFrame("<script>"), undefined)
  assert.equal(cleanFrame("iVBORw0KGgo="), undefined, "PNG is not what was asked for")
})

test("browser view: streams frames and the page of a running Chromium", { skip: !CHROME && "no Chromium here" }, async () => {
  const port = 9300 + Math.floor(Math.random() * 500)
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "clank-chrome-"))
  const page = "data:text/html,<title>Hello clank</title><h1 style='font-size:80px'>Hello</h1>"
  const chrome = spawn(CHROME, ["--headless", "--no-sandbox", "--disable-gpu", `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, "--remote-allow-origins=*", page], { stdio: "ignore" })
  try {
    const view = createBrowserView({ host: "127.0.0.1", port, log: {} })
    let status
    for (let i = 0; i < 40 && !status?.running; i++) {
      await new Promise((r) => setTimeout(r, 250))
      status = await view.status()
    }
    assert.equal(status.running, true)
    assert.equal(status.page.title, "Hello clank")
    const req = new EventEmitter()
    let body = ""
    const res = { writeHead: () => {}, write: (t) => (body += t) }
    view.stream(req, res)
    for (let i = 0; i < 40 && !body.includes("event: frame"); i++) await new Promise((r) => setTimeout(r, 250))
    req.emit("close")
    assert.match(body, /event: page\ndata: \{"url":"data:text\/html/)
    const frame = /event: frame\ndata: (.*)\n/.exec(body)
    assert.ok(frame, "a frame arrived")
    assert.ok(JSON.parse(frame[1]).data.startsWith("/9j/"), "as a JPEG")
  } finally {
    chrome.kill()
  }
})

test("browser view: idle when nothing listens", async () => {
  const view = createBrowserView({ host: "127.0.0.1", port: 1, log: {} })
  assert.deepEqual(await view.status(), { running: false })
  const req = new EventEmitter()
  let body = ""
  view.stream(req, { writeHead: () => {}, write: (t) => (body += t) })
  for (let i = 0; i < 20 && !body.includes("idle"); i++) await new Promise((r) => setTimeout(r, 100))
  req.emit("close")
  assert.match(body, /event: idle\ndata: \{"reason":"no browser running"\}/)
})
