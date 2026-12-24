// Run with Playwright installed and a production web build. No live gateway required.
const { chromium } = require("playwright")
const assert = require("node:assert/strict")
const path = require("node:path")
const dist = path.resolve(process.argv[2] ?? "apps/clank/web/dist")
async function run(browser) {
  const page = await browser.newPage()
  page.setDefaultTimeout(8000)
  const errors = []
  page.on("pageerror", e => errors.push(e.message))
  await page.addInitScript(() => {
    localStorage.setItem("clank.prefs.v1", JSON.stringify({ surface: "chat" }))
    window.createdRows = 0
    const fetch = window.fetch
    window.fetch = (...args) => {
      const url = args[0].url ?? String(args[0])
      if (url.includes("/api/session?")) window.started ??= performance.now()
      return fetch(...args)
    }
    new MutationObserver(records => {
      for (const record of records) for (const node of record.addedNodes) {
        if (node.matches?.(".sb-session")) window.createdRows++
        else window.createdRows += node.querySelectorAll?.(".sb-session").length ?? 0
      }
      if (!window.ready && document.querySelectorAll(".sb-session").length === 500) {
        // Include layout and the wait for the next frame.
        window.ready = true
        requestAnimationFrame(() => {
          document.querySelector(".sb-list").scrollHeight
          window.elapsed = performance.now() - window.started
        })
      }
    }).observe(document, { childList: true, subtree: true })
  })
  const models = Array.from({length: 12}, (_, i) => ({ id: "m" + i, name: "Model " + i, providerID: "clank" }))
  const endpoint = { id: "primary", name: "Example", baseURL: "http://localhost", providerID: "clank", models, headers: {} }
  let release
  const delayed = new Promise(resolve => { release = resolve })
  await page.route("**/*", async route => {
    const url = new URL(route.request().url())
    const p = url.pathname
    if (p === "/" || p.startsWith("/assets/")) return route.fulfill({ path: path.join(dist, p === "/" ? "index.html" : p) })
    let json = { data: [], cursor: {}, repos: [], skills: [] }
    if (p.endsWith("/settings")) json = { workspace: "/workspace", endpoints: [endpoint], stt: {provider:"off"}, resources: {}, personalization: {name:"Test"}, allowlist: [], sandbox: [], allowedHosts: [], remotes: [], ui:{sidePanel:false} }
    if (p === "/api/model") json = { location: { directory: "/workspace" }, data: models }
    if (p.endsWith("/session")) {
      const offset = Number(url.searchParams.get("cursor"))
      json = { data: Array.from({length: 100}, (_, i) => ({
        id: "ses_" + (100000 + offset + i), title: "Chat " + (offset + i),
        time: { updated: 1700000000000 - offset - i }, location: { directory: "/workspace/.chats" }
      })), cursor: { next: String(offset + 100) } }
    }
    if (p.endsWith("/search")) {
      const q = url.searchParams.get("q")
      if (q === "slow") await delayed
      if (q === "fail") return route.fulfill({status: 503, json: {error: "Search unavailable"}})
      json = { results: q === "none" ? [] : [{ title: q === "slow" ? "Stale" : "Found", role: "user", snippet: q, updated: Date.now() }] }
    }
    return route.fulfill({ json })
  })
  await page.goto("http://clank.test/")
  const rows = page.locator(".sb-session")
  await rows.nth(499).waitFor({ state: "attached" })
  await page.waitForFunction(() => window.elapsed !== undefined)
  console.log(await page.evaluate(() => ({ rows: window.createdRows, ms: Math.round(window.elapsed) })))
  assert.equal(await rows.count(), 500)
  assert.equal(await rows.first().getAttribute("title"), "Chat 0")
  if (process.argv.includes("--bench")) return page.close()
  assert.equal(await page.evaluate(() => window.createdRows), 500)
  const modelChip = page.locator(".chips-end .chip").first()
  await modelChip.click()
  const filter = page.getByLabel("Filter models")
  await filter.fill("Model 11")
  assert.equal(await page.locator(".menu .hosting-dot").count(), 1)
  await page.keyboard.press("ArrowDown")
  await page.keyboard.press("Enter")
  assert.equal((await modelChip.innerText()).trim(), "Model 11")
  await modelChip.click()
  assert.equal(await filter.inputValue(), "")
  await modelChip.click()
  const plugins = page.getByRole("button", { name: "Plugins", exact: true })
  await plugins.click()
  await page.locator(".menu").waitFor()
  await page.keyboard.press("Escape")
  assert(await plugins.evaluate(el => el === document.activeElement))
  await plugins.click()
  await plugins.click()
  assert.equal(await page.locator(".menu").count(), 0)
  await rows.first().click({button:"right"})
  await page.keyboard.press("ArrowUp")
  assert.equal(await page.locator(".menu :focus").innerText(), "Delete")
  await page.keyboard.press("Enter")
  assert.equal(await page.locator(".modal :focus").innerText(), "Cancel")
  await page.keyboard.press("Escape")
  await page.locator(".sb-nav").getByText("Search").click()
  const input = page.getByPlaceholder("Search exact text in messages")
  assert(await input.evaluate(el => document.activeElement === el))
  await input.fill("none")
  await page.getByText("No matches").waitFor()
  await input.fill("fail")
  await page.getByText("Search unavailable").waitFor()
  assert.equal(await page.getByText("No matches").count(), 0)
  const pending = page.waitForRequest(req => req.url().includes("/search?q=slow"))
  await input.fill("slow")
  await pending
  await input.fill("hello")
  await page.getByText("Found").waitFor()
  release()
  assert.equal(await page.getByText("Stale").count(), 0)
  await page.keyboard.press("ArrowDown")
  assert(await page.locator(".modal .menu-item").evaluate(el => document.activeElement === el))
  await input.fill("")
  assert.equal(await page.getByText("Found").count(), 0)
  await page.keyboard.press("Escape")
  assert.deepEqual(await page.locator(".toast.err").allTextContents(), [])
  await page.getByTitle("Settings", { exact: true }).click()
  const limit = page.locator("#ctx-limit-primary")
  await limit.fill("32000")
  await page.keyboard.press("Escape")
  const discard = page.getByRole("dialog", {name: "Leave without saving?"})
  await discard.waitFor()
  await page.keyboard.press("Escape")
  await discard.waitFor({state: "hidden"})
  assert.equal(await limit.inputValue(), "32000")
  await page.locator(".modal-nav").getByText("Permissions").click()
  await discard.getByRole("button", {name:"Leave", exact:true}).click()
  assert.equal(await page.locator(".modal-body").evaluate(el => el.scrollTop), 0)
  await page.keyboard.press("Escape")
  await page.getByTitle("Code", { exact: true }).click()
  assert.equal(await rows.count(), 0)
  await page.getByTitle("Chat", { exact: true }).click()
  assert.equal(await rows.count(), 500)
  await page.setViewportSize({width:390,height:780})
  await page.emulateMedia({ reducedMotion: "reduce" })
  await page.getByRole("button", {name: "Actions for Chat 0", exact: true}).click()
  assert.equal(await page.locator(".menu").evaluate(el => getComputedStyle(el).animationName), "none")
  await page.keyboard.press("Escape")
  await page.getByTitle("Settings", {exact:true}).click()
  await limit.fill("48000")
  const picker = page.locator(".settings-picker")
  await picker.selectOption("permissions")
  await discard.getByText("Keep editing").click()
  assert.equal(await picker.inputValue(), "endpoint")
  assert.equal(await limit.inputValue(), "48000")
  await picker.selectOption("permissions")
  await discard.getByRole("button", {name:"Leave", exact:true}).click()
  assert.equal(await picker.inputValue(), "permissions")
  assert.equal((await page.locator(".modal-nav [aria-current]").innerText()).trim(), "Permissions")
  await page.keyboard.press("Escape")
  assert.equal(await page.locator(".sidebar").evaluate(el => el.inert), false)
  await page.keyboard.press("Escape")
  assert.equal(await page.locator(".sidebar").evaluate(el => el.inert), true)
  await page.getByTitle("Open sidebar").click()
  await page.locator(".sb-nav").getByText("New").click()
  await page.getByTitle("Open sidebar").waitFor()
  assert.deepEqual(errors, [])
}
chromium.launch({executablePath: process.env.CHROMIUM_PATH}).then(async browser => {
  try {
    const runs = process.argv.includes("--bench") ? 9 : 1
    for (let i = 0; i < runs; i++) await run(browser)
  } finally { await browser.close() }
})
