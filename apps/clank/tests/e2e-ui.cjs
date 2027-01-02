// Milestones 3 and 5 in a browser, against the running test stack (dev/test-stack.sh up):
//   - an edit -> run tests -> fix loop, from the browser
//   - Allow once / Always allow / Deny map to opencode's once / always / reject
//   - a second tab shows the same session live
//   - the cost line: reported cost for a multi-step turn, tokens for a model with no cost data
// Usage: node apps/clank/tests/e2e-ui.cjs [screenshot dir]
const { chromium } = require("playwright")
const { execFileSync } = require("node:child_process")
const PORT = process.env.TEST_PORT ?? 8517
const URL = process.env.URL ?? `http://127.0.0.1:${PORT}`
// The browser opens clank by a name that isn't localhost, as from a LAN or tailnet address:
// opencode itself trusts only localhost origins, so this is the case that matters.
const PAGE = `http://clank.test:${PORT}`
const SHOTS = process.argv[2]
const SERVER = "caelen-clank_server_1"
let failures = 0
const pass = (m) => console.log(`  PASS  ${m}`)
const fail = (m) => (failures++, console.log(`  FAIL  ${m}`))
const check = (ok, m) => (ok ? pass(m) : fail(m))
const api = async (method, path, body) => {
  // x-clank: the gateway refuses writes without it (as from another site); the UI always sends it.
  const r = await fetch(URL + path, { method, headers: { "x-clank": "1", "content-type": "application/json" }, body: body && JSON.stringify(body) })
  const text = await r.text()
  return text ? JSON.parse(text) : {}
}
const sh = (cmd) => execFileSync("docker", ["exec", SERVER, "bash", "-c", cmd], { encoding: "utf8" })
const tool = (code) => `#tool execute ${JSON.stringify({ code })}`
const shell = (command) => tool(`return await tools.shell({command: ${JSON.stringify(command)}})`)

;(async () => {
  console.log("Setup: a repo with a failing test, the mock endpoint")
  await api("PUT", "/clank/api/endpoint", {
    name: "Mock",
    baseURL: "http://llm:11500/v1",
    // Said here, not left over from an earlier test: switching between self-hosted models asks first.
    hosting: "remote",
    models: [{ id: "mock-priced", name: "Mock priced" }, { id: "mock-free", name: "Mock free" }],
    defaultModel: "mock-priced",
    smallModel: "mock-free",
  })
  sh("rm -rf /workspace/local/fixme /workspace/.worktrees/local/fixme")
  // Forget rules an earlier run saved with "Always allow" for this folder.
  for (const project of await api("GET", "/api/project")) {
    if (project.canonical !== "/workspace/local/fixme") continue
    const rules = await api("GET", `/api/permission/saved?projectID=${project.id}`)
    for (const rule of rules.data ?? rules) await api("DELETE", `/api/permission/saved/${rule.id}`)
  }
  await api("POST", "/clank/api/workspace/init", { name: "fixme" })
  sh(`cd /workspace/local/fixme && printf 'exports.add = (a, b) => a - b\\n' > add.js && printf 'const assert = require("assert")\\nassert.strictEqual(require("./add").add(2, 3), 5)\\nconsole.log("tests pass")\\n' > test.js && git add . && git -c user.name=t -c user.email=t@t commit -qm init`)

  const browser = await chromium.launch({ args: ["--host-resolver-rules=MAP clank.test 127.0.0.1"] })
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } })
  const page = await ctx.newPage()
  const errors = []
  page.on("pageerror", (e) => errors.push(e.message))
  await page.goto(PAGE)
  await page.locator(".env-row", { hasText: "fixme" }).click({ timeout: 15000 })

  console.log("1. Edit -> run tests -> fix, from the browser")
  const loop = [
    "Make the tests pass",
    shell("node test.js"),
    tool(`return await tools.edit({path: "add.js", oldString: "a - b", newString: "a + b"})`),
    shell("node test.js"),
  ].join("\n")
  await page.locator("textarea").fill(loop)
  await page.keyboard.press("Enter")
  await page.waitForURL(/\/s\//)
  const sessionURL = page.url()
  const sid = decodeURIComponent(sessionURL.split("/s/")[1])
  const tab2 = await ctx.newPage()
  await tab2.goto(sessionURL)
  await page.waitForSelector(".cost-line", { timeout: 30000 })
  const rows = await page.locator(".tool-row").allTextContents()
  check(rows.length === 3 && /Bash.*node test\.js/.test(rows[0]) && /Edit.*add\.js.*\+1.*−1/.test(rows[1]), `tool rows: ${rows.join(" | ")}`)
  // A Code session in a repo works in its own git worktree (Settings → Git, on by default).
  const info = await api("GET", `/api/session/${sid}`)
  const DIR = (info.data ?? info).location?.directory ?? ""
  check(DIR.startsWith("/workspace/.worktrees/local/fixme/") && (info.data ?? info).metadata?.clankRepo === "/workspace/local/fixme", `the session has its own worktree (${DIR})`)
  check(await page.locator(".topbar .where", { hasText: "· worktree " }).waitFor({ timeout: 5000 }).then(() => true, () => false), "the header says so")
  check(sh(`cd ${DIR} && node test.js`).includes("tests pass"), "the fix is on disk in the worktree and the tests pass")
  check(sh("cd /workspace/local/fixme && grep -c 'a - b' add.js").trim() === "1", "the repo itself is untouched")
  check((await page.locator(".md").last().textContent()).includes("tests pass"), "final answer reports the passing run")
  await page.locator(".tool-row").nth(1).click()
  check(await page.locator(".diff .dl.add").count() > 0, "inline diff with added lines")
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/e2e-1-loop.png` })

  console.log("2. Cost line")
  const msgs = (await api("GET", `/api/session/${sid}/message?type=assistant&limit=100`)).data
  const sum = msgs.reduce((t, m) => t + (m.cost ?? 0), 0)
  const line = await page.locator(".cost-line").textContent()
  check(msgs.length === 4 && msgs.every((m) => m.costSource === "reported"), `4 model calls, all costSource=reported (${msgs.map((m) => m.costSource).join(",")})`)
  check(Math.abs(sum - 4 * 0.00123) < 0.0001, `stored cost ${sum.toFixed(5)} = 4 x $0.00123 reported by the endpoint`)
  check(line === "$0.0049 · last response", `line reads "${line}"`)
  await page.locator(".cost-line").hover()
  const pop = await page.locator(".cost-pop").textContent()
  check(/Model calls4/.test(pop) && /reported by endpoint/.test(pop), `popover: ${pop}`)
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/e2e-2-cost.png` })

  console.log("3. Permission answers")
  const ask = async (label) => {
    await page.locator("textarea").fill(`push it\n${shell("git push --dry-run origin HEAD 2>&1; echo pushed")}`)
    await page.keyboard.press("Enter")
    await page.waitForSelector(".perm", { timeout: 20000 })
    await page.locator(".cost-pop").waitFor({ state: "hidden", timeout: 3000 })
    check(await tab2.locator(".perm").isVisible().catch(() => false), `${label}: the second tab shows the card too`)
  }
  const replied = () => api("GET", `/api/session/${sid}/message?type=assistant&limit=200&order=asc`).then((r) => r.data.slice(-2))
  const settle = () => page.waitForFunction(() => !document.querySelector(".send.stop"), null, { timeout: 30000 })
  // Polls the session until its newest assistant message mentions `text`.
  const answered = async (text) => {
    for (let i = 0; i < 40; i++) {
      const got = JSON.stringify(await replied())
      if (typeof text === "string" ? got.includes(text) : text.test(got)) return true
      await new Promise((r) => setTimeout(r, 500))
    }
    return false
  }

  await ask("Deny")
  await page.keyboard.press("3")
  await page.locator(".perm-deny input").fill("not yet, review first")
  await page.locator(".perm-deny button[type=submit]").click()
  check(await answered("not yet, review first"), "Deny sends 'reject' with the reason to the agent")
  await settle()

  await ask("Allow once")
  await page.keyboard.press("1")
  check(await answered(/pushed(?!-again)/), "Allow once lets that one command run")
  await settle()
  // Re-creating the repo leaves several projects for one folder; opencode may file the rule under any of them.
  const savedRules = async () => {
    const all = []
    for (const p of await api("GET", "/api/project"))
      if (p.canonical === "/workspace/local/fixme" || p.canonical === DIR) all.push(...(await api("GET", `/api/permission/saved?projectID=${p.id}`)).data)
    return JSON.stringify(all.map((r) => `${r.action} ${r.resource}`).sort())
  }
  const saved0 = await savedRules()

  await ask("Always allow")
  const pattern = await page.locator(".perm button", { hasText: "Always allow" }).textContent()
  await page.locator(".perm button", { hasText: "Always allow" }).click()
  await answered(/pushed(?!-again)/)
  await settle()
  const saved = await savedRules()
  check(saved !== saved0 && saved.includes("git push"), `Always allow saved a rule (${pattern.replace(/\s+/g, " ").trim()})`)
  await page.locator("textarea").fill(`again\n${shell("git push --dry-run origin HEAD 2>&1; echo pushed-again")}`)
  await page.keyboard.press("Enter")
  const again = await answered("pushed-again")
  check(again && !(await page.locator(".perm").isVisible().catch(() => false)), "the saved rule answers the next request without a card")
  await settle()
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/e2e-3-session.png` })

  console.log("4. A model with no cost data shows tokens")
  await page.locator(".chip", { hasText: "Mock priced" }).click()
  await page.locator(".menu-item", { hasText: "Mock free" }).click()
  await page.waitForTimeout(500)
  await page.locator("textarea").fill("hello")
  await page.keyboard.press("Enter")
  await page.waitForFunction(() => /in · .* out · last response/.test(document.querySelector(".cost-line")?.textContent ?? ""), null, { timeout: 20000 }).catch(() => {})
  const tokensLine = await page.locator(".cost-line").textContent()
  check(/^[\d.]+k? in · [\d.]+k? out · last response$/.test(tokensLine), `line reads "${tokensLine}"`)

  console.log("5. Sharing a file")
  sh(`cd ${DIR} && printf '%s\\n' '\\documentclass{article}' '\\begin{document}' 'Report.' '\\end{document}' > report.tex`)
  await page.locator("textarea").fill(
    `make a report and give it to me\n${shell("latexmk -pdf -quiet report.tex >/dev/null 2>&1; ls report.pdf")}\n#tool clank_share_file ${JSON.stringify({ path: `${DIR}/report.pdf`, title: "Weekly report" })}`,
  )
  await page.keyboard.press("Enter")
  const card = page.locator(".file-card", { hasText: "Weekly report" }).last()
  check(await card.waitFor({ timeout: 30000 }).then(() => true, () => false), "the shared file shows as a card in the chat")
  const sharedName = (await card.textContent()).match(/report(-\d+)?\.pdf/)?.[0]
  await card.getByRole("button", { name: "Preview" }).click()
  check(await card.locator("iframe.file-frame").isVisible(), "the card previews the PDF inline")
  const href = await card.locator("a", { hasText: "Download" }).getAttribute("href")
  const pdf = await fetch(URL + href)
  check(pdf.ok && Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString() === "%PDF-", "Download serves the PDF")
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/e2e-5-shared.png` })
  await page.locator(".sb-item", { hasText: "Files" }).click()
  // Newest first: the copy just shared is the top row.
  const row = page.locator(".file-row").first()
  check(await row.waitFor({ timeout: 10000 }).then(() => true, () => false) && (await row.textContent()).includes(sharedName), `Files lists it first under Shared with you (${sharedName})`)
  await row.click()
  check(await page.locator(".files-preview iframe.file-frame").isVisible(), "Files previews it")
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/e2e-6-files.png` })
  await page.getByRole("tab", { name: /Made or changed/ }).click()
  check(await page.locator(".file-row").first().filter({ hasText: "report.pdf" }).waitFor({ timeout: 15000 }).then(() => true, () => false), "Files lists what the agent made, newest first")
  check(!(await page.locator(".file-row", { hasText: "report.aux" }).count()), "build noise (.aux, .log) left out")

  console.log("6. Sidebar, Settings, phone")
  await page.goto(PAGE)
  check(await page.locator(".sb-group-title", { hasText: "fixme" }).waitFor({ timeout: 10000 }).then(() => true, () => false), "Recents grouped under the repo")
  // Build/Plan/Auto is the last chip. With the side panel open the composer gets about half the
  // width, and the mode must still be on screen, not scrolled out of the row. (The new-session view
  // has no panel, so this goes to the session, and opens the panel if it is closed.)
  await page.goto(sessionURL)
  const panelBtn = page.locator(".topbar button[aria-pressed]:not(.incognito-btn)")
  if ((await panelBtn.getAttribute("aria-pressed")) !== "true") await panelBtn.click()
  check(await page.locator(".activity-panel").waitFor({ timeout: 10000 }).then(() => true, () => false), "panel open")
  const modeChip = page.locator(".chips .chip", { hasText: /^(Build|Plan|Auto)$/ })
  await modeChip.waitFor({ timeout: 10000 })
  const wide = await modeChip.boundingBox()
  const column = await page.locator(".session-col").boundingBox()
  check(wide && column && wide.x >= 0 && wide.x + wide.width <= column.x + column.width + 1, `panel open: Build/Plan/Auto stays in the composer's column (${wide ? Math.round(wide.x + wide.width) : "?"} of ${column ? Math.round(column.x + column.width) : "?"}px)`)
  await page.locator(".sb-footer .icon-btn[title=Settings]").click()
  check(await page.locator(".modal-body h3", { hasText: "Model endpoint" }).waitFor({ timeout: 10000 }).then(() => true, () => false), "Settings opens")
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/e2e-4-settings.png` })
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
  const p3 = await phone.newPage()
  await p3.goto(sessionURL)
  await p3.waitForSelector(".cost-line", { timeout: 15000 })
  const box = await p3.locator(".composer").boundingBox()
  check(box && box.y + box.height <= 844 && box.width <= 390, "phone: composer pinned at the bottom, within the screen")
  check(!(await p3.locator(".sidebar").isVisible()) || (await p3.locator(".sidebar").boundingBox()).x < 0, "phone: sidebar is a closed drawer")
  const phoneMode = await p3.locator(".chips .chip", { hasText: /^(Build|Plan|Auto)$/ }).boundingBox()
  check(phoneMode && phoneMode.x >= 0 && phoneMode.x + phoneMode.width <= 390, `phone: Build/Plan/Auto stays on screen (${phoneMode ? Math.round(phoneMode.x) : "?"}px)`)
  if (SHOTS) await p3.screenshot({ path: `${SHOTS}/e2e-7-phone.png` })

  // Someone new to this browser: the repos on the start page are offered, none is picked.
  {
    const fresh = await browser.newContext({ viewport: { width: 1200, height: 800 } })
    const first = await fresh.newPage()
    await first.goto(PAGE)
    await first.locator(".env-row", { hasText: "fixme" }).waitFor({ timeout: 15000 })
    if (!(await first.locator(".composer textarea").isVisible().catch(() => false))) await first.locator("[role=tab][title=Code]").click()
    await first.locator(".composer textarea").fill("where am I")
    await first.keyboard.press("Enter")
    const where = first.locator(".modal.small", { hasText: "Where should this session work?" })
    check(await where.waitFor({ timeout: 10000 }).then(() => true, () => false) && /fixme/.test(await where.innerText()), "without a repo picked, it asks where to work")
    await where.locator(".btn", { hasText: "Cancel" }).click()
    check((await first.locator(".composer textarea").inputValue()) === "where am I" && !/\/s\//.test(first.url()), "and closing that sends nothing")
    await fresh.close()
  }

  console.log("7. Chat")
  // Chat has its own default model; Code keeps opencode's (mock-priced, from the setup).
  await api("PUT", "/clank/api/endpoint", { chatModel: "mock-free" })
  await page.goto(PAGE)
  await page.locator(".surface-switch button[title=Code]").click()
  check(await page.locator(".chips", { hasText: "Mock priced" }).waitFor({ timeout: 5000 }).then(() => true, () => false), "a new Code session starts on the code default")
  await page.locator(".surface-switch button[title=Chat]").click()
  check(await page.locator(".chips", { hasText: "Mock free" }).waitFor({ timeout: 5000 }).then(() => true, () => false), "a new chat starts on the chat default")
  // A pick in the chip before the chat exists lasts for that one session, not past a surface switch.
  await page.locator(".chip", { hasText: "Mock free" }).click()
  await page.locator(".menu-item", { hasText: "Mock priced" }).click()
  await page.locator(".surface-switch button[title=Code]").click()
  await page.locator(".surface-switch button[title=Chat]").click()
  check(((await page.locator(".chips").textContent()) ?? "").includes("Mock free"), "the pick isn't remembered")
  check(await page.locator(".sb-group-title").count() === 0, "Chat's sidebar has no repo groups")
  await page.locator(".chat-start textarea").fill("hello chat")
  await page.keyboard.press("Enter")
  await page.waitForURL(/\/s\//)
  const chatID = decodeURIComponent(page.url().split("/s/")[1])
  await page.waitForSelector(".md", { timeout: 20000 })
  await page.waitForTimeout(1000)
  const replies = await page.locator(".stream .md").count()
  check(replies === 1, `one reply shown (${replies})`)
  const chatInfo = await api("GET", `/api/session/${chatID}`)
  const ci = chatInfo.data ?? chatInfo
  check(ci.agent === "chat" && ci.location.directory === "/workspace/.chats" && ci.metadata?.clankSurface === "chat", `chat session: agent ${ci.agent}, ${ci.location.directory}`)
  check(ci.model?.id === "mock-free", `the chat runs on the chat default (${ci.model?.id})`)
  const chipText = (await page.locator(".chips").textContent()) ?? ""
  check(!/Container|No repo|Build|Plan|Auto/.test(chipText), `chips show only model and effort (${chipText.trim()})`)
  check(!(await page.locator(".topbar button", { hasText: "View diff" }).count()), "no View diff or Push in a chat")
  check(await page.locator(".sb-session", { hasText: "hello chat" }).count() > 0 || await page.locator(".sb-session").count() > 0, "the chat is listed in the sidebar")
  await page.locator("textarea").fill(`#tool shell ${JSON.stringify({ command: "id > /workspace/chat-ran" })}`)
  await page.keyboard.press("Enter")
  await page.waitForFunction(() => /done:/.test(document.querySelector(".stream")?.textContent ?? ""), null, { timeout: 20000 }).catch(() => {})
  const ran = sh("test -e /workspace/chat-ran && echo yes || echo no").trim()
  const chatMsgs = JSON.stringify((await api("GET", `/api/session/${chatID}/message?type=assistant&limit=50`)).data)
  check(ran === "no" && /No tool named|denied/.test(chatMsgs), "a shell call from Chat is refused")
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/e2e-8-chat.png` })
  await page.locator(".surface-switch button[title=Code]").click()
  check(await page.locator(".sb-group-title", { hasText: "fixme" }).waitFor({ timeout: 5000 }).then(() => true, () => false), "Code lists the repo sessions again")
  check(!(await page.locator(".sb-session", { hasText: "hello chat" }).count()), "and not the chat")

  console.log("8. The agent asks for a host")
  await page.goto(sessionURL)
  await page.locator("textarea").fill(`#tool clank_egress_request ${JSON.stringify({ host: "docs.example.net", reason: "read the API docs" })}`)
  await page.keyboard.press("Enter")
  const askCard = page.locator(".perm", { hasText: "Allow docs.example.net?" })
  check(await askCard.waitFor({ timeout: 20000 }).then(() => true, () => false) && (await askCard.textContent()).includes("read the API docs"), "a card with the host and the agent's reason")
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/e2e-11-request.png` })
  await askCard.getByRole("button", { name: "Deny" }).click()
  check(await page.waitForFunction(() => /done: denied/.test(document.querySelector(".stream")?.textContent ?? ""), null, { timeout: 20000 }).then(() => true, () => false), "Deny reaches the agent")
  await settle()

  console.log("9. Memories")
  await api("PUT", "/clank/api/personalization", { useMemories: true, agentMemories: true, name: "Sam" })
  for (const m of (await api("GET", "/clank/api/memories")).memories) await api("DELETE", `/clank/api/memories/${m.id}`)
  await page.goto(sessionURL)
  await page.locator("textarea").fill(`#tool clank_remember ${JSON.stringify({ text: "Prefers uv over pip" })}`)
  await page.keyboard.press("Enter")
  const memRow = page.locator(".memory-row", { hasText: "Prefers uv over pip" })
  check(await memRow.waitFor({ timeout: 20000 }).then(() => true, () => false), "the agent saves a memory: a Memory saved row with the text")
  const stored = (await api("GET", "/clank/api/memories")).memories
  check(stored.length === 1 && stored[0].source === "clank" && stored[0].sessionID === sid, "stored as clank's, with the session it came from")
  await memRow.getByRole("button", { name: "Undo" }).click()
  await page.waitForTimeout(500)
  check((await api("GET", "/clank/api/memories")).memories.length === 0 && (await memRow.textContent()).includes("Memory removed"), "Undo deletes it")
  await settle()
  await api("POST", "/clank/api/memories", { text: "Writes Canadian English" })
  const fresh = async () => {
    const s = await api("POST", "/api/session", { location: { directory: "/workspace/local/fixme" }, agent: "build", model: { id: "mock-free", providerID: "clank" } })
    const id = (s.data ?? s).id
    await api("POST", `/api/session/${id}/prompt`, { text: "#has Canadian" })
    for (let i = 0; i < 40; i++) {
      const t = JSON.stringify((await api("GET", `/api/session/${id}/message?type=assistant&limit=10`)).data)
      const m = /has Canadian: (yes|no)/.exec(t)
      if (m) return m[1]
      await new Promise((r) => setTimeout(r, 500))
    }
  }
  await page.waitForTimeout(1500)
  check((await fresh()) === "yes", "a memory added in Settings is in the next session's system prompt")
  await api("PUT", "/clank/api/personalization", { useMemories: false })
  await page.waitForTimeout(2500)
  check((await fresh()) === "no", "Use memories off: it isn't")
  await api("PUT", "/clank/api/personalization", { useMemories: true })
  await page.locator(".sb-footer .icon-btn[title=Settings]").click()
  await page.locator(".modal-nav button", { hasText: "Personalization" }).click()
  check(await page.locator(".memory-list .mem", { hasText: "Writes Canadian English" }).waitFor({ timeout: 10000 }).then(() => true, () => false), "Settings → Personalization lists it")
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/e2e-12-memories.png` })
  await page.keyboard.press("Escape")
  await page.goto(PAGE)
  await page.locator(".surface-switch button[title=Chat]").click()
  check(await page.locator(".greeting", { hasText: "Sam" }).waitFor({ timeout: 10000 }).then(() => true, () => false), "the greeting uses the name")
  await page.locator(".surface-switch button[title=Code]").click()
  for (const m of (await api("GET", "/clank/api/memories")).memories) await api("DELETE", `/clank/api/memories/${m.id}`)
  await api("PUT", "/clank/api/personalization", { name: "" })

  console.log("10. Voice: read a reply aloud")
  await api("PUT", "/clank/api/tts", { provider: "off" })
  await page.goto(sessionURL)
  await page.waitForSelector(".md", { timeout: 15000 })
  await page.locator(".assistant").last().hover()
  check(!(await page.locator(".speak").count()), "no speaker icon while text-to-speech is off")
  await api("PUT", "/clank/api/tts", { provider: "builtin", voice: "af_heart", speed: 1 })
  const ttsCalls = []
  page.on("request", (r) => r.url().endsWith("/clank/api/tts") && r.method() === "POST" && ttsCalls.push(JSON.parse(r.postData()).text))
  await page.reload()
  await page.waitForSelector(".md", { timeout: 15000 })
  const reply = page.locator(".assistant", { has: page.locator(".md") }).last()
  await reply.hover()
  check(await reply.locator(".speak").isVisible(), "a speaker icon on the reply when it's on")
  await reply.locator(".speak").click()
  await page.waitForFunction(() => document.querySelector(".speak.on"), null, { timeout: 5000 }).catch(() => {})
  await page.waitForTimeout(1500)
  check(ttsCalls.length >= 1 && ttsCalls[0].length > 0 && !/```/.test(ttsCalls[0]), `clicking asks for speech, in chunks (${ttsCalls.length}: "${(ttsCalls[0] ?? "").slice(0, 40)}…")`)
  const ttsReply = await fetch(URL + "/clank/api/tts", { method: "POST", headers: { "x-clank": "1", "content-type": "application/json" }, body: JSON.stringify({ text: "Hello." }) })
  check(ttsReply.ok && (ttsReply.headers.get("content-type") ?? "").startsWith("audio/"), `the gateway returns audio (${ttsReply.status} ${ttsReply.headers.get("content-type")})`)
  if (await page.locator(".speak.on").count()) await page.locator(".speak.on").click()
  await page.waitForTimeout(300)
  check(!(await page.locator(".speak.on").count()), "a second click stops it")
  await page.locator(".sb-footer .icon-btn[title=Settings]").click()
  await page.locator(".modal-nav button", { hasText: "Voice" }).click()
  // Several models per kind now (int8 and full precision): wait for the first, then count them.
  const voiceCard =
    (await page.locator(".model-card", { hasText: "Kokoro" }).first().waitFor({ timeout: 10000 }).then(() => true, () => false)) &&
    (await page.locator(".model-card", { hasText: "Kokoro" }).count()) >= 2 &&
    (await page.locator(".model-card", { hasText: "full precision" }).count()) === 1
  await page.waitForFunction(() => document.querySelector(".modal-body select")?.options.length > 1, null, { timeout: 10000 }).catch(() => {})
  const voiceName = await page.locator(".modal-body select").evaluate((s) => s.options[s.selectedIndex]?.textContent)
  check(voiceCard && (await page.locator(".modal-body b", { hasText: "Speech to text" }).isVisible()) && voiceName === "Heart (American, female)", `Settings → Voice: both cards, the built-in model, the saved voice (${voiceName})`)
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/e2e-9-voice.png` })
  await page.locator(".modal-nav button", { hasText: "Packs" }).click()
  check(await page.locator(".pack-card", { hasText: "Hello (test pack)" }).waitFor({ timeout: 15000 }).then(() => true, () => false), "Settings → Packs lists the packs")
  await page.locator(".modal-nav button", { hasText: "Tools" }).click()
  check(await page.locator(".card", { hasText: "Playwright browser" }).waitFor({ timeout: 10000 }).then(() => true, () => false), "Settings → Tools shows the MCP catalog")
  await page.locator(".modal-nav button", { hasText: "Doctor" }).click()
  check(await page.locator(".doctor-row b", { hasText: /^Model endpoint$/ }).waitFor({ timeout: 20000 }).then(() => true, () => false), "Settings → Doctor shows its checks")
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/e2e-10-doctor.png` })
  await page.locator(".modal-nav button", { hasText: "Internet & sandbox" }).click()
  const storage = page.locator(".card", { hasText: "Caches and downloads come back when needed" })
  const storageShown = await storage.first().waitFor({ timeout: 20000 }).then(() => true, () => false)
  // The card says "Measuring…" the moment it opens and fills in when /clank/api/storage answers
  // (it walks the caches and asks the speech service), so wait for a row instead of counting at once.
  if (storageShown) await storage.locator("table.tbl tbody tr").first().waitFor({ timeout: 30000 }).catch(() => {})
  const storageRows = storageShown ? await storage.locator("table.tbl tbody tr").count() : 0
  check(storageShown && storageRows > 0, `Settings → Internet & sandbox → Storage lists ${storageRows} object(s)`)
  check(storageShown && (await storage.locator("button.danger", { hasText: "Delete all" }).count()) === 1, "Storage has the red Delete all button")
  const firstStorageRow = storageRows ? (await storage.locator("table.tbl tbody tr").first().innerText()).replace(/\s+/g, " ") : ""
  check(/cache|library|pack|speech model|git repo|files/.test(firstStorageRow), `the biggest object says what it is (${firstStorageRow.slice(0, 90)})`)
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/e2e-11-storage.png` })
  await page.keyboard.press("Escape")
  await api("PUT", "/clank/api/tts", { provider: "off" })

  console.log("11. Installable as an app (PWA)")
  const manifestReply = await fetch(URL + "/manifest.webmanifest")
  const manifest = await manifestReply.json().catch(() => ({}))
  check(manifestReply.ok && (manifestReply.headers.get("content-type") ?? "").includes("manifest+json"), "the manifest is served as application/manifest+json")
  check(manifest.display === "standalone" && manifest.start_url === "/" && manifest.id === "/", "the manifest asks for its own window, at /")
  const icons = manifest.icons ?? []
  const sizes = icons.map((i) => i.sizes)
  check(sizes.includes("192x192") && sizes.includes("512x512"), `it has the 192 and 512 icons Android wants (${sizes.join(", ")})`)
  check(icons.some((i) => (i.purpose ?? "").includes("maskable")), "one is maskable, so Android doesn't crop the glyph")
  for (const icon of icons.filter((i) => i.type === "image/png")) {
    const r = await fetch(URL + icon.src)
    check(r.ok && (r.headers.get("content-type") ?? "") === "image/png", `${icon.src} is there as a PNG (${icon.sizes})`)
  }
  const apple = await fetch(URL + "/apple-touch-icon.png")
  const html = await (await fetch(URL + "/")).text()
  check(apple.ok && html.includes('rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png"'), "iOS gets a 180px PNG icon, not the SVG it ignores")
  const sw = await fetch(URL + "/sw.js")
  check(sw.ok && (sw.headers.get("content-type") ?? "").startsWith("text/javascript") && (sw.headers.get("cache-control") ?? "").includes("no-cache"), "the service worker is served as script, never cached")
  // A service worker needs a secure context: http://localhost is one, http://clank.test (PAGE) is
  // not, which is what an installed app would see on a plain http:// LAN address.
  const app = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
  const p5 = await app.newPage()
  await p5.goto(URL)
  check(await p5.evaluate(() => navigator.serviceWorker.ready.then(() => true, () => false)), "the service worker registers over a secure address")
  await app.setOffline(true)
  const offlinePage = await (async () => {
    try {
      await p5.reload({ waitUntil: "domcontentloaded" })
      return await p5.getByText("can't reach its server").waitFor({ timeout: 15000 }).then(() => true, () => false)
    } catch {
      return false
    }
  })()
  check(offlinePage, "opened with the server unreachable, it says so instead of a browser error")
  if (SHOTS && offlinePage) await p5.screenshot({ path: `${SHOTS}/e2e-12-offline.png` })
  await app.setOffline(false)
  await app.close()

  console.log("11. A credential never reaches the screen")
  const secret = "hunter2secret"
  await page.goto(sessionURL)
  await page.locator("textarea").fill("#tool bash " + JSON.stringify({ command: `echo PASSWORD=${secret} && echo done` }))
  await page.keyboard.press("Enter")
  const secretRow = page.locator(".tool-row", { hasText: "PASSWORD=" }).last()
  const rowShown = await secretRow.waitFor({ timeout: 20000 }).then(() => true, () => false)
  if (rowShown) await secretRow.click()
  await page.waitForTimeout(500)
  const screen = await page.locator(".stream").innerText().catch(() => "")
  check(rowShown && screen.includes("[redacted]"), "the command and its output say [redacted]")
  check(!screen.includes(secret), "the password typed into the composer is nowhere on the screen")
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/e2e-12-secret.png` })

  const ED = "/workspace/local/fixme"
  console.log("12. The editor")
  {
  sh(`cd ${ED} && mkdir -p src/lib && printf 'export interface User { name: string; age: number }\\nexport const load = (id: number): User => ({ name: "n", age: id })\\n' > src/lib/user.ts && printf 'import { load } from "./lib/user"\\nconst user = load(1)\\n' > src/main.ts && printf 'DB=${secret}\\n' > .env.test`)
  const made = await api("POST", "/api/session", { location: { directory: ED }, agent: "build", metadata: { clankSurface: "code" } })
  await page.goto(`${PAGE}/s/${(made.data ?? made).id}`)
  const openPanel = page.locator(".topbar button[aria-pressed]:not(.incognito-btn)")
  if ((await openPanel.getAttribute("aria-pressed")) !== "true") await openPanel.click()
  await page.locator(".ap-head [role=tab][title=Files]").click()
  // What the agent changed first: a comment on a line of its diff, and Edit to open the file.
  await api("POST", `/api/session/${(made.data ?? made).id}/prompt`, { text: `#tool edit ${JSON.stringify({ path: "add.js", oldString: "a - b", newString: "a * b" })}` })
  const added = page.locator(".ap-file-view .dl.add", { hasText: "a * b" })
  await added.waitFor({ timeout: 30000 }).catch(() => {})
  await added.hover()
  await added.locator(".dl-add").click()
  await page.locator(".cm-comment-box textarea").fill("Should be a plus")
  // The agent goes on to another file meanwhile: the note stays, and so does what is in it.
  await api("POST", `/api/session/${(made.data ?? made).id}/prompt`, { text: `#tool write ${JSON.stringify({ path: "later.js", content: "exports.later = 1\n" })}` })
  await page.locator(".ap-file", { hasText: "later.js" }).waitFor({ timeout: 30000 }).catch(() => {})
  check((await page.locator(".cm-comment-box textarea").inputValue({ timeout: 5000 }).catch(() => "gone")) === "Should be a plus", "a comment being written stays while the agent works on")
  await page.locator(".cm-comment-box .btn.primary").click()
  const box = page.locator(".composer textarea")
  await page.locator(".ap-file", { hasText: "add.js" }).click()
  check(/^`add\.js` line 1:[^]*a \* b[^]*Should be a plus$/.test(await box.inputValue()), "a comment on a line of a diff goes into the message box")
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/e2e-13-diff.png` })
  await box.fill("")
  await page.locator(".ap-file-head .btn", { hasText: "Edit" }).click()
  check(await page.locator(".ed-tab.on", { hasText: "add.js" }).waitFor({ timeout: 20000 }).then(() => true, () => false), "and Edit opens the file in the editor")
  if (await page.locator(".ed-back").isVisible()) await page.locator(".ed-back").click()
  const row = (p) => page.locator(`.ed-row[data-path="${p}"]`)
  const code = page.locator(".ed-code .cm-content")
  const back = async () => { if (await page.locator(".ed-back").isVisible()) await page.locator(".ed-back").click() }
  await row("src").click()
  await row("src/main.ts").click()
  await code.waitFor({ timeout: 20000 })
  await code.click()
  await page.keyboard.press("Control+End")
  // TypeScript starts with the first file, and says nothing until it is up.
  await page.waitForTimeout(3000)
  await page.keyboard.type("user.")
  const offered = page.locator(".cm-tooltip-autocomplete li")
  await offered.first().waitFor({ timeout: 20000 }).catch(() => {})
  check((await offered.allInnerTexts()).join().replace(/\W+/g, ",").includes("age,name"), "TypeScript offers an imported type's members")
  await page.keyboard.type("age")
  await page.keyboard.press("Escape")
  await page.keyboard.press("Control+s")
  const saved = await page.locator(".ed-close.dirty").waitFor({ state: "detached", timeout: 10000 }).then(() => true, () => false)
  check(saved && sh(`cat ${ED}/src/main.ts`).endsWith("user.age"), "Ctrl+S saves it")
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/e2e-13-editor.png` })

  await page.keyboard.press("Control+Alt+c")
  await page.locator(".cm-comment-box textarea").fill("Why this line?")
  await page.locator(".cm-comment-box .btn.primary").click()
  check(/`src\/main\.ts` line 3:[^]*user\.age[^]*Why this line\?/.test(await page.locator(".composer textarea").inputValue()), "a comment on a line goes into the message box")

  sh(`echo '// the agent was here' >> ${ED}/src/main.ts`)
  check(await code.getByText("the agent was here").waitFor({ timeout: 15000 }).then(() => true, () => false), "a file you haven't touched follows the disk")
  await code.click()
  await page.keyboard.press("Control+Home")
  await page.keyboard.type("// mine\n")
  sh(`echo '// and again' >> ${ED}/src/main.ts`)
  await page.keyboard.press("Control+s")
  check(await page.locator(".ed-compare").waitFor({ timeout: 10000 }).then(() => true, () => false) && !sh(`cat ${ED}/src/main.ts`).includes("mine"), "one that changed under your edits isn't overwritten: both versions show")
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/e2e-14-compare.png` })
  await page.locator(".ed-compare .btn.primary").click()
  await page.locator(".ed-compare").waitFor({ state: "detached", timeout: 10000 }).catch(() => {})
  await page.waitForTimeout(1000)
  const final = sh(`cat ${ED}/src/main.ts`)
  check(final.startsWith("// mine") && !final.includes("and again"), "and Save mine writes yours")

  sh(`printf 'one\\r\\ntwo\\r\\n' > ${ED}/win.txt`)
  await back()
  await page.locator(".ed-find [title=Refresh]").click()
  await row("win.txt").click()
  await code.getByText("two").waitFor({ timeout: 10000 }).catch(() => {})
  await code.click()
  await page.keyboard.press("Control+End")
  await code.evaluate((el) => { const data = new DataTransfer(); data.setData("text/plain", "three\nfour"); el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true })) })
  await page.keyboard.press("Control+s")
  await page.locator(".ed-tab.on .dirty").waitFor({ state: "detached", timeout: 10000 }).catch(() => {})
  check(sh(`cat ${ED}/win.txt`) === "one\r\ntwo\r\nthree\r\nfour", "Windows line endings stay, in pasted lines too")

  await back()
  await row(".env.test").click()
  await page.locator(".ed-note", { hasText: "secrets" }).waitFor({ timeout: 10000 }).catch(() => {})
  check((await code.innerText()).includes("DB=[redacted]") && !(await code.isEditable()), "a file with secrets opens masked and read-only")
  await page.locator(".ed-note .btn").click()
  await page.waitForTimeout(1000)
  check((await code.innerText()).includes(secret), "until you ask to see it")
  await back()
  await page.locator(".ed-find [title='New file']").click()
  await page.locator(".ed-name").fill("notes/todo.md")
  await page.keyboard.press("Enter")
  check(await page.locator(".ed-tab.on", { hasText: "todo.md" }).waitFor({ timeout: 10000 }).then(() => true, () => false) && sh(`ls ${ED}/notes`).trim() === "todo.md", "a new file, in a new folder")
  await p3.goto(`${PAGE.replace("clank.test", "127.0.0.1")}/s/${(made.data ?? made).id}`)
  await p3.locator(".topbar button[aria-pressed]:not(.incognito-btn)").click()
  await p3.locator(".ap-head [role=tab][title=Files]").click()
  await p3.locator(".ap-files-mode button", { hasText: "All files" }).click()
  await p3.locator('.ed-row[data-path="add.js"]').click()
  const small = await p3.locator(".ed-code .cm-editor").boundingBox({ timeout: 15000 }).catch(() => null)
  check(small && small.width > 340 && small.x + small.width <= 391, `phone: the editor fills the screen (${small ? Math.round(small.width) : "?"}px wide)`)
  if (SHOTS) await p3.screenshot({ path: `${SHOTS}/e2e-15-editor-phone.png` })
  }

  console.log("13. Automations")
  {
    for (const x of (await api("GET", "/clank/api/automations")).automations) await api("DELETE", `/clank/api/automations/${x.id}`)
    await page.goto(PAGE)
    await page.locator(".sb-item", { hasText: "Automations" }).click()
    await page.locator(".topbar .btn", { hasText: "New" }).click()
    const form = page.locator(".au-form")
    await form.locator("#au-name").fill("Morning check")
    await form.locator("#au-prompt").fill(`#tool shell {"command":"echo ${secret.slice(0, 7)}"}`)
    await form.locator("#au-dir").selectOption({ label: "local/fixme" }).catch(() => form.locator("#au-dir").selectOption("/workspace/local/fixme"))
    await form.locator("#au-model").selectOption("clank/mock-priced")
    await form.locator(".btn.primary").click()
    const asks = await form.locator(".notice.err").innerText().catch(() => "")
    check(asks === "Set a spending limit", `a paid model needs a limit (${asks})`)
    await form.locator("#au-limit").fill("0.5")
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/e2e-16-automation-form.png` })
    await form.locator(".btn.primary").click()
    const card = page.locator(".au-card", { hasText: "Morning check" })
    check(await card.waitFor({ timeout: 20000 }).then(() => true, () => false) && /Weekdays at 09:00 · next/.test(await card.innerText()), "it is listed with its next time")
    await card.locator(".btn", { hasText: "Run now" }).click()
    await card.getByText("$0.0025 of $0.50").waitFor({ timeout: 30000 }).catch(() => {})
    check((await card.innerText()).includes("$0.0025 of $0.50"), "a run's cost counts against its limit")
    await card.locator(".linkish", { hasText: "1 run" }).click()
    await card.locator(".au-run").first().click()
    await page.locator(".msg-auto").waitFor({ timeout: 15000 }).catch(() => {})
    check(/\/s\/ses_aut_/.test(page.url()) && (await page.locator(".stream").innerText()).includes("echo hunter2"), "its run is a chat that starts with the prompt")
    check(!(await page.locator(".sb-session", { hasText: "Morning check" }).count()), "and isn't in Recents")

    const chatID = (await api("POST", "/api/session", { location: { directory: ED }, agent: "build", model: { id: "mock-priced", providerID: "clank" }, metadata: { clankSurface: "code" } })).data.id
    const make = 'return await tools.automation.create({name:"By the agent",trigger:{type:"every",every:"2 hours"},action:{type:"prompt",prompt:"Look for new issues"}})'
    await api("POST", `/api/session/${chatID}/prompt`, { text: tool(make) })
    await page.goto(`${PAGE}/automations`)
    const mine = page.locator(".au-card.waiting", { hasText: "By the agent" })
    check(await mine.waitFor({ timeout: 30000 }).then(() => true, () => false) && (await mine.innerText()).includes("Look for new issues"), "one the agent made waits, with its prompt to read")
    check((await page.locator(".sb-count").innerText({ timeout: 40000 }).catch(() => "")) === "1", "and the sidebar says one needs you")
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/e2e-17-automations.png` })
    await mine.locator(".btn", { hasText: "Review" }).click()
    await form.locator("#au-limit").fill("1")
    await form.locator(".btn.primary", { hasText: "Approve" }).click()
    check(await page.locator(".au-card.active", { hasText: "By the agent" }).waitFor({ timeout: 20000 }).then(() => true, () => false), "approving starts it")
    await p3.goto(`${PAGE.replace("clank.test", "127.0.0.1")}/automations`)
    await p3.locator(".au-card").first().waitFor({ timeout: 15000 }).catch(() => {})
    check(await p3.evaluate(() => document.querySelector(".au-page").scrollWidth <= innerWidth), "phone: the page fits")
    await p3.locator(".au-card", { hasText: "Morning check" }).getByTitle(/^More for/).click()
    await p3.locator(".menu-item", { hasText: "Edit" }).click()
    check(await p3.locator(".au-form").evaluate((el) => el.scrollWidth <= el.clientWidth + 1), "phone: and so does the form")
    if (SHOTS) await p3.screenshot({ path: `${SHOTS}/e2e-18-automation-phone.png` })
    for (const x of (await api("GET", "/clank/api/automations")).automations) await api("DELETE", `/clank/api/automations/${x.id}`)
  }

  console.log("14. Images")
  {
    await api("PUT", "/clank/api/image-endpoint", { baseURL: "" })
    sh("rm -rf /workspace/images")
    await page.goto(PAGE)
    await page.locator(".sb-item", { hasText: "Images" }).first().click()
    await page.locator(".im-page .btn", { hasText: "Set one up" }).click()
    await page.locator("#im-url").fill("http://llm:11500/v1")
    await page.locator("#im-key").fill(secret)
    await page.locator(".modal .btn", { hasText: "List models" }).click()
    await page.locator(".modal .notice.ok").waitFor({ timeout: 15000 }).catch(() => {})
    check((await page.locator("#im-models option").first().getAttribute("value")) === "mock-image", "the endpoint's models are listed, picture makers first")
    await page.locator("#im-model").fill("mock-image")
    await page.locator("#im-hosting").selectOption("remote")
    await page.locator(".modal .btn.primary", { hasText: "Save" }).click()
    await page.getByText("Saved", { exact: true }).waitFor({ timeout: 10000 }).catch(() => {})
    const kept = await api("GET", "/clank/api/settings")
    check(kept.images.hasKey && !JSON.stringify(kept).includes(secret) && !kept.endpoints.some((e) => e.models.some((m) => m.id === "mock-image")), "it is saved apart from the chat endpoints, and its key isn't shown")
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/e2e-19-image-settings.png` })
    await page.locator(".modal [title=Close]").click()

    await page.locator(".im-form textarea").fill("A red fox at dawn")
    await page.locator("[aria-label='How many']").selectOption("2")
    await page.keyboard.press("Tab")
    await page.locator(".im-form .btn.primary").click()
    const cards = page.locator("button.im-card")
    await cards.nth(1).waitFor({ timeout: 20000 }).catch(() => {})
    const shown = await cards.first().locator("img").evaluate((i) => i.decode().then(() => i.naturalWidth)).catch(() => 0)
    check((await cards.count()) === 2 && shown === 32, "two pictures are made and shown")
    check(sh("ls /workspace/images").trim().split("\n").every((f) => /^\d{8}-\d{6}-a-red-fox-at-dawn-\w{6}\.png$/.test(f)), "and saved in the workspace")
    check(/This month: 2 pictures, \$0\.08/.test(await page.locator(".im-paid").innerText()), "with what they cost")
    const usage = await api("GET", "/clank/api/usage")
    check(usage.sessions.some((s) => s.title === "Images: 2 pictures" && Math.abs(s.cost - 0.08) < 1e-9), "which Usage counts too")

    await cards.first().click()
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/e2e-20-image.png` })
    await page.locator(".im-actions .btn", { hasText: "Start from this" }).click()
    await page.locator(".im-form textarea").fill("Make it #slow blue")
    await page.keyboard.press("Control+Enter")
    await page.locator(".im-job.running").waitFor({ timeout: 10000 }).catch(() => {})
    await page.goto(PAGE)
    await page.waitForTimeout(8000)
    await page.goto(`${PAGE}/images`)
    await page.locator("button.im-card[title='Make it #slow blue']").first().waitFor({ timeout: 15000 }).catch(() => {})
    check((await cards.count()) >= 3, "one that takes a while is made though you left the page")
    await page.locator(".im-form textarea").fill("Something to #fail")
    await page.keyboard.press("Control+Enter")
    await page.locator(".im-job.failed").waitFor({ timeout: 10000 }).catch(() => {})
    check((await page.locator(".im-job.failed").innerText().catch(() => "")).includes("refused by the safety system"), "a refusal says why")
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/e2e-21-images.png` })

    const before = await cards.count()
    await cards.first().click()
    await page.locator(".im-actions .btn", { hasText: "Use in a chat" }).click()
    check(await page.locator(".composer-attach .att img").first().waitFor({ timeout: 10000 }).then(() => true, () => false), "a picture can go into a new chat")
    await page.goto(`${PAGE}/images`)
    await cards.first().click()
    await page.locator(".im-actions .btn", { hasText: "Delete" }).click()
    await page.locator(".modal.small .btn.danger").click()
    await page.waitForFunction((n) => document.querySelectorAll("button.im-card").length === n - 1, before, { timeout: 10000 }).catch(() => {})
    check((await cards.count()) === before - 1 && sh("ls /workspace/images").trim().split("\n").length === before - 1, "deleting one deletes its file")
    await p3.goto(`${PAGE.replace("clank.test", "127.0.0.1")}/images`)
    await p3.locator(".im-form").waitFor({ timeout: 15000 }).catch(() => {})
    check(await p3.evaluate(() => document.querySelector(".im-page").scrollWidth <= innerWidth), "phone: the page fits")
    check(await p3.locator(".im-job.failed").evaluate((el) => el.scrollHeight <= el.clientHeight + 1).catch(() => false), "phone: a refusal can be read whole")
    if (SHOTS) await p3.screenshot({ path: `${SHOTS}/e2e-22-images-phone.png` })
    await api("PUT", "/clank/api/image-endpoint", { baseURL: "" })
    sh("rm -rf /workspace/images")
  }

  // Last: nothing of the sections above is left after it.
  console.log("15. Delete all chats")
  {
    const left = async () => (await api("GET", "/api/session?limit=200&parentID=null")).data.map((s) => s.id).filter((id) => !id.startsWith("ses_aut_"))
    const make = async (surface, directory) => (await api("POST", "/api/session", { location: { directory }, metadata: { clankSurface: surface } })).data.id
    await make("chat", "/workspace/.chats")
    const work = await api("POST", "/clank/api/git/worktree", { dir: "/workspace/local/fixme", name: "has-work" })
    const clean = await api("POST", "/clank/api/git/worktree", { dir: "/workspace/local/fixme", name: "no-work" })
    sh(`echo mine > ${work.dir}/mine.txt`)
    const open = await make("code", work.dir)
    await make("code", clean.dir)
    const n = (await left()).length
    await page.goto(`${PAGE}/s/${open}`)
    await page.locator(".sb-footer .icon-btn[title=Settings]").click()
    await page.locator(".modal-nav button", { hasText: "Internet & sandbox" }).click()
    const chats = page.locator(".card", { hasText: "To delete just one" })
    await chats.locator("button", { hasText: "Delete all chats" }).click({ timeout: 15000 })
    const ask = page.locator(".modal.small")
    check(/can't be brought back/.test(await ask.innerText()), "it says what goes before it does anything")
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/e2e-23-delete-chats.png` })
    await ask.locator(".btn", { hasText: "Cancel" }).click()
    check((await left()).length === n && n >= 3, `Cancel deletes nothing (${n} there)`)
    await chats.locator("button", { hasText: "Delete chats" }).click()
    await ask.locator(".btn.danger").click()
    await page.getByText(/^Deleted \d+/).first().waitFor({ timeout: 60000 }).catch(() => {})
    check((await api("GET", "/clank/api/chats")).chat === 0 && (await left()).includes(open), "Delete chats leaves the Code sessions")
    await chats.locator("button", { hasText: "Delete all chats" }).click()
    await ask.locator(".btn.danger").click()
    await chats.getByText("You have no chats.").waitFor({ timeout: 60000 }).catch(() => {})
    check((await left()).length === 0 && (await page.locator(".session-row").count()) === 0, "Delete all chats empties the sidebar")
    check(!page.url().includes(open), "and leaves the chat that was open")
    check(sh(`cat ${work.dir}/mine.txt; [ -e ${clean.dir} ] || echo gone`).trim() === "mine\ngone", "a worktree with unsaved work stays; a clean one goes")
  }

  check(errors.length === 0, `no page errors${errors.length ? ": " + errors.join("; ") : ""}`)
  await browser.close()
  console.log(failures ? `\n${failures} check(s) failed.` : "\nAll UI checks passed.")
  process.exit(failures ? 1 : 0)
})().catch((e) => {
  console.error(e)
  process.exit(1)
})
