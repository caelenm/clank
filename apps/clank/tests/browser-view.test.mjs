// The side panel's Preview tab against a real headless Chromium (skipped when none is installed).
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
    // DevTools can publish the target before the document has set its title.
    for (let i = 0; i < 40 && status?.page?.title !== "Hello clank"; i++) {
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
    assert.match(body, /event: page\ndata: \{"id":"\w+","url":"data:text\/html/)
    const frame = /event: frame\ndata: (.*)\n/.exec(body)
    assert.ok(frame, "a frame arrived")
    assert.ok(JSON.parse(frame[1]).data.startsWith("/9j/"), "as a JPEG")
    // Using the page: a click, keys, a <select>, and a dialog that holds everything until it's answered.
    const form = `<title>start</title><body style="margin:0"><input id=i style="position:absolute;left:0;top:0;width:100px;height:20px" oninput="document.title='typed '+value"><button style="position:absolute;left:0;top:30px;width:100px;height:20px" onclick="document.title='asked '+confirm('Sure?')">b</button><select style="position:absolute;left:0;top:60px;width:100px;height:20px" onchange="document.title='picked '+value"><option>a<option>b</select><script>console.error("oops")</script>`
    const target = (await (await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent("data:text/html," + encodeURIComponent(form))}`, { method: "PUT" })).json()).id
    const req2 = new EventEmitter()
    let out = ""
    view.stream(req2, { writeHead: () => {}, write: (t) => (out += t) }, { target })
    const until = async (re) => {
      for (let i = 0; i < 60 && !re.test(out); i++) await new Promise((r) => setTimeout(r, 100))
      assert.match(out.replace(/"data":"[^"]+"/g, ""), re)
    }
    await until(/event: frame/)
    await until(/event: console\ndata: \{"level":"error","text":"oops"/)
    const id = /event: view\ndata: \{"id":"([^"]+)"/.exec(out)[1]
    const click = (x, y) => view.input({ view: id, events: [{ t: "mouse", type: "down", x, y, button: "left", buttons: 1, clicks: 1 }, { t: "mouse", type: "up", x, y, button: "left", clicks: 1 }] })
    await click(50, 10)
    await view.input({ view: id, events: [{ t: "key", type: "down", key: "h", code: "KeyH", keyCode: 72, text: "h" }, { t: "key", type: "up", key: "h", code: "KeyH", keyCode: 72 }, { t: "text", text: "i é" }] })
    await until(/"title":"typed hi é"/)
    await click(50, 70)
    await until(/event: select\ndata: \{[^\n]*"index":0,"options":\[\{"label":"a"/)
    await view.input({ view: id, events: [{ t: "pick", index: 1 }] })
    await until(/"title":"picked b"/)
    await click(50, 40)
    await until(/event: dialog\ndata: \{"type":"confirm","message":"Sure\?"/)
    const asked = Date.now()
    await view.input({ view: id, events: [{ t: "viewport", width: 400, height: 300, dpr: 1 }, { t: "mouse", type: "move", x: 1, y: 1 }] })
    await view.input({ view: id, events: [{ t: "dialog", accept: true }] })
    assert.ok(Date.now() - asked < 1500, "a waiting dialog doesn't block its own answer")
    await until(/"title":"asked true"/)
    await until(/"width":400,"height":300/)
    await assert.rejects(view.input({ view: id, events: [{ t: "goto", url: "file:///etc/passwd" }] }), /Only http and https/)
    req2.emit("close")
    await assert.rejects(view.input({ view: id, events: [] }), /closed/)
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
