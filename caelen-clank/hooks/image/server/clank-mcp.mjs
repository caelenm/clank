#!/usr/bin/env node
// clank's own MCP server (stdio, JSON-RPC 2.0, no dependencies), started by opencode from
// /etc/opencode/opencode.json. Its tools appear to the model as clank_<name>:
//
//   share_file       hand the user a file (copied to /workspace/shared, shown as a card and in Files)
//   render_preview   render a document/slides/sheet to page images so the model can look at it
//   env_status       internet mode, reachable hosts, installed packs, free disk
//   pack_list        packs that can be installed, and which are
//   pack_request     ask the user to install a pack        } written to /config/state/requests;
//   egress_request   ask the user to allow a host          } the gateway shows a card, the user decides
//   doctor           the packs' own checks, plus env_status
//   remember         save a short, durable fact about the user (Settings → Personalization)
//   web_search       search the user's SearXNG (Settings → Search; denied unless that is set up)
//   kiwix_search     look up facts in offline Wikipedia (Kiwix); kiwix.mjs SOURCES can add others
//   kiwix_list       the offline sources, and the book each reads
//   watch_ci         after a push to Gitea, get told when CI finishes and about PR comments/reviews
//   file_outline     a file's functions, classes and headings with line ranges, to read big files in parts
//
// The server can't reach the gateway (that's the point of the sandbox), so requests go through
// files. Nothing is installed or opened unless the user clicks Allow.
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import readline from "node:readline"
import { execFileSync } from "node:child_process"
import { proxiedGet } from "./proxied.mjs"
import { bundleHtml } from "../gateway/htmlbundle.mjs"
import { DEFAULT_SOURCE, SOURCES, kiwixList, kiwixSearch } from "./kiwix.mjs"
import { outline } from "./outline.mjs"

const WORKSPACE = process.env.CLANK_WORKSPACE ?? "/workspace"
const SHARED = path.join(WORKSPACE, "shared")
const INDEX = path.join(SHARED, ".index.jsonl")
const MAX_BYTES = 512 * 1024 * 1024
const STATE = process.env.CLANK_STATE ?? "/config/state"
const REQUESTS = path.join(STATE, "requests")
const STATUS = process.env.CLANK_STATUS_FILE ?? "/config/clank/status.json"
const WAIT_MS = Number(process.env.CLANK_REQUEST_WAIT_MS ?? 90_000)
const MEMORY = path.join(STATE, "memory")
const WATCH = path.join(STATE, "watch")

const obj = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false })
const TOOLS = [
  {
    name: "share_file",
    description:
      "Give the user a file you made (they can't browse your container): it appears as a card in the chat. Copied as it " +
      "is now, so share it again after you change it. In your reply just say what it is.",
    inputSchema: obj(
      {
        path: { type: "string", description: "Absolute path of the file (e.g. /workspace/owner/repo/build/report.pdf)." },
        title: { type: "string", description: "Optional short title shown on the card." },
        note: { type: "string", description: "Optional one-line description." },
      },
      ["path"],
    ),
  },
  {
    name: "render_preview",
    description:
      "See what a document, presentation or spreadsheet you made actually looks like: renders it (.odt, .odp, .ods, .pdf, .typ, " +
      ".md, .svg, or an imported .docx/.pptx/.xlsx) with headless LibreOffice and returns each page or slide as an image. " +
      "Call it after every change and fix what you see (text overflowing a slide, overlapping boxes, cut-off tables, #REF! or " +
      "#NAME? cells, empty pages) before you share_file. Needs the office pack.",
    inputSchema: obj(
      {
        path: { type: "string", description: "Absolute path of the file under /workspace." },
        pages: { type: "string", description: "Optional page range like \"1-3\" or \"5\" (default: the first 6)." },
        dpi: { type: "integer", description: "Optional resolution, 40-150 (default 80)." },
      },
      ["path"],
    ),
  },
  {
    name: "env_status",
    description:
      "What this sandbox can reach and has installed (internet setting, allowed hosts, toolchains, packs, disk). Call it " +
      "first when a command fails with 'command not found', a missing SDK, or a 403 from the proxy.",
    inputSchema: obj({}),
  },
  {
    name: "pack_list",
    description: "Packs (toolchains like Java, the Android SDK, Chromium) that can be installed here, with sizes, and which are installed.",
    inputSchema: obj({}),
  },
  {
    name: "pack_request",
    description:
      "Ask the user to install a pack (a toolchain such as Java, the Android SDK or Chromium); they answer on a card, and " +
      "this waits up to 90 seconds. Don't install toolchains yourself: there's no root and the downloads are blocked.",
    inputSchema: obj({ id: { type: "string", description: "Pack id from pack_list." }, reason: { type: "string", description: "One sentence: why the task needs it." } }, ["id", "reason"]),
  },
  {
    name: "egress_request",
    description:
      "Ask the user to allow one more host (ports 80 and 443) after a 403 from the proxy, when the task really needs it. " +
      "They answer on a card; this waits up to 90 seconds.",
    inputSchema: obj({ host: { type: "string", description: "Host name only, e.g. api.example.com." }, reason: { type: "string", description: "One sentence: why." } }, ["host", "reason"]),
  },
  {
    name: "doctor",
    description: "Run every installed pack's checks and report what works, plus env_status.",
    inputSchema: obj({}),
  },
  {
    name: "web_search",
    description:
      "Search the web with the user's own SearXNG. Returns titles, URLs and snippets. Use it for current facts, documentation " +
      "and error messages you don't know; cite the URLs you rely on. Read a result page with a fetch tool if one is available.",
    inputSchema: obj(
      {
        query: { type: "string", description: "What to search for." },
        count: { type: "number", description: "How many results, 1 to 20 (default 8)." },
        language: { type: "string", description: "Optional language code, e.g. en or fr." },
        time_range: { type: "string", enum: ["day", "month", "year"], description: "Optional: only recent results." },
      },
      ["query"],
    ),
  },
  {
    name: "kiwix_search",
    description:
      "Look up facts in the offline English Wikipedia on this machine (Kiwix), for people, places, organisations, history, " +
      "science, animals and definitions. It finds the article, reads it, and returns the intro and the sections that answer " +
      "the question; if the first match is weak it returns the top 3 matches. Use it for facts instead of guessing, especially " +
      "in fully offline mode. query is ONLY the subject's name, like a Wikipedia article title: 'Canada', 'Nova Scotia', " +
      "'Killer whale'. For an acronym, use the full name if you know it. Never add topic words such as history or facts to " +
      "query; put those in question. Call it ONCE per subject, then answer from the result. Only call again if nothing was " +
      "found or the result explicitly offers one follow-up lookup.",
    inputSchema: obj(
      {
        query: { type: "string", description: "The subject's name as a Wikipedia article title, e.g. 'Nova Scotia'. No extra keywords." },
        question: { type: "string", description: "What the user wants to know, e.g. 'What is the climate like?'. Used to pick the relevant sections." },
        source: { type: "string", enum: Object.keys(SOURCES), description: "Which offline source to read. Only 'wikipedia' for now (the default)." },
      },
      ["query"],
    ),
  },
  {
    name: "kiwix_list",
    description: "Which offline sources kiwix_search can read (only Wikipedia for now) and whether each is in the library. Rarely needed.",
    inputSchema: obj({}),
  },
  {
    name: "watch_ci",
    description:
      "After you push a branch, call this with the repository folder: a message arrives here when its CI finishes and when " +
      "its pull request gets comments or is merged or closed. Don't poll CI yourself.",
    inputSchema: obj({ dir: { type: "string", description: "Absolute path of the repository (e.g. /workspace/owner/repo)." } }, ["dir"]),
  },
  {
    name: "file_outline",
    description:
      "A file's functions, classes, types and headings with their line ranges, its line count and fingerprint. Use it " +
      "before reading a big file, then read only the ranges you need (read's offset and limit).",
    inputSchema: obj({ path: { type: "string", description: "Absolute path of the file under /workspace." } }, ["path"]),
  },
  {
    name: "remember",
    description:
      "Save one short, durable fact the user told you about themselves or their projects, for future sessions (e.g. " +
      "'Prefers uv over pip'). Never task progress, secrets, health, finances or other people's private details. At most " +
      "one or two per session; say that you saved it. To forget one, the user deletes it in Settings → Personalization.",
    inputSchema: obj(
      {
        text: { type: "string", description: "One line, at most 200 characters, about the user (third person is fine)." },
        repo: { type: "string", description: "Optional owner/name: only sessions in that repository get this memory." },
      },
      ["text"],
    ),
  },
]

// ---------------------------------------------------------------------------------------------

function workspaceFile(input) {
  if (typeof input !== "string" || !input.trim()) throw new Error("path is required")
  const given = path.isAbsolute(input) ? input : path.join(WORKSPACE, input)
  let real
  try {
    real = fs.realpathSync(given)
  } catch {
    throw new Error(`No such file: ${given}. Pass the absolute path (run pwd if unsure).`)
  }
  const root = fs.realpathSync(WORKSPACE)
  if (!real.startsWith(root + path.sep)) throw new Error(`Only files under ${WORKSPACE} can be previewed`)
  if (!fs.statSync(real).isFile()) throw new Error(`${given} is not a file`)
  return real
}

const MAX_PREVIEW_PAGES = 6

// Render a file to PNG pages: source formats compile to PDF first (typst, pandoc), office formats go
// through soffice, then pdftoppm rasterizes. Returns MCP image blocks so a vision model sees them.
function renderPreview({ path: input, pages, dpi }) {
  const real = workspaceFile(input)
  const ext = path.extname(real).toLowerCase()
  const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe"], ...opts })
  const tmp = fs.mkdtempSync(path.join(WORKSPACE, ".preview-"))
  try {
    let pdf = path.join(tmp, "out.pdf")
    try {
      if (ext === ".pdf") pdf = real
      else if (ext === ".typ") run("typst", ["compile", real, pdf])
      else if (ext === ".md") run("pandoc", [real, "-o", path.join(tmp, "out.odt")]), run("soffice", ["--headless", "--norestore", `-env:UserInstallation=file://${tmp}/lo`, "--convert-to", "pdf", "--outdir", tmp, path.join(tmp, "out.odt")])
      else {
        run("soffice", ["--headless", "--norestore", `-env:UserInstallation=file://${tmp}/lo`, "--convert-to", "pdf", "--outdir", tmp, real])
        pdf = path.join(tmp, path.basename(real, path.extname(real)) + ".pdf")
      }
    } catch (e) {
      if (e.code === "ENOENT") throw new Error("The office pack isn't installed: call pack_request with id \"office\".")
      throw new Error(`Could not render ${path.basename(real)}: ${(e.stderr || e.message).toString().slice(0, 800)}`)
    }
    if (!fs.existsSync(pdf)) throw new Error(`Rendering ${path.basename(real)} produced no output; the file may be corrupt.`)

    const info = run("pdfinfo", [pdf])
    const total = Number(/Pages:\s+(\d+)/.exec(info)?.[1] ?? 0)
    let first = 1
    let last = Math.min(total, MAX_PREVIEW_PAGES)
    const m = typeof pages === "string" ? /^\s*(\d+)\s*(?:-\s*(\d+))?\s*$/.exec(pages) : null
    if (m) {
      first = Math.max(1, Number(m[1]))
      last = Math.min(total, m[2] ? Number(m[2]) : first, first + MAX_PREVIEW_PAGES - 1)
    }
    const res = Math.min(150, Math.max(40, Number.isInteger(dpi) ? dpi : 80))
    run("pdftoppm", ["-png", "-r", String(res), "-f", String(first), "-l", String(last), pdf, path.join(tmp, "page")])
    const images = fs
      .readdirSync(tmp)
      .filter((f) => /^page-\d+\.png$/.test(f))
      .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]))
      .map((f) => ({ type: "image", mimeType: "image/png", data: fs.readFileSync(path.join(tmp, f)).toString("base64") }))
    let pageText = ""
    try {
      pageText = run("pdftotext", ["-layout", "-f", String(first), "-l", String(last), pdf, "-"]).slice(0, 6000)
    } catch {}
    const summary =
      `${path.basename(real)}: ${total} page(s), showing ${first}-${last}${total > last ? ` (pass pages for the rest)` : ""}. ` +
      `Look at each image for overflow, overlap, clipping and error values, fix them, and render again. ` +
      `If the images come back as a note that this model can't read them, that is expected: check the extracted ` +
      `text below instead (missing or cut-off text, #REF!/#NAME? cells, empty pages) and carry on.\n\n${pageText}`
    return { content: [{ type: "text", text: summary }, ...images], structuredContent: { total, first, last }, isError: false }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

/** A web page with everything it loads put in it: alone in another folder, it would open without them. */
async function selfContained(real) {
  const until = Date.now() + 60_000
  // Through the proxy, so only what the sandbox may reach.
  const fetchRemote = async (url, hops = 0) => {
    if (Date.now() > until) return undefined
    // Font services answer by browser: an unknown one gets older, bigger files.
    const r = await proxiedGet(url, { raw: true, timeout: 10_000, max: 15 * 1024 * 1024, headers: { accept: "*/*", "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36" } })
    if (r.status >= 300 && r.status < 400 && r.headers.location && hops < 4) return fetchRemote(new URL(r.headers.location, url).href, hops + 1)
    return r.status === 200 ? { body: r.body, type: r.headers["content-type"] } : undefined
  }
  return bundleHtml(fs.readFileSync(real, "utf8"), {
    file: real,
    readLocal: async (p) => {
      const file = fs.realpathSync(p)
      return file.startsWith(fs.realpathSync(WORKSPACE) + path.sep) && fs.statSync(file).isFile() ? fs.readFileSync(file) : undefined
    },
    fetchRemote,
  })
}

async function share({ path: input, title, note }, sessionID) {
  if (typeof input !== "string" || !input.trim()) throw new Error("path is required")
  const given = path.isAbsolute(input) ? input : path.join(WORKSPACE, input)
  let real
  try {
    real = fs.realpathSync(given)
  } catch {
    throw new Error(`No such file: ${given}. Pass the absolute path (run pwd if unsure).`)
  }
  const root = fs.realpathSync(WORKSPACE)
  if (!real.startsWith(root + path.sep)) throw new Error(`Only files under ${WORKSPACE} can be shared`)
  const stat = fs.statSync(real)
  if (!stat.isFile()) throw new Error(`${given} is not a file`)
  if (stat.size > MAX_BYTES) throw new Error(`${given} is larger than 512 MB`)

  fs.mkdirSync(SHARED, { recursive: true })
  const ext = path.extname(real)
  const base = path.basename(real, ext).replace(/[^\w.\- ()]+/g, "_").slice(0, 120) || "file"
  let name = `${base}${ext}`
  for (let i = 2; fs.existsSync(path.join(SHARED, name)); i++) name = `${base}-${i}${ext}`
  const target = path.join(SHARED, name)
  let missing = []
  if (/^\.html?$/i.test(ext) && stat.size < 20 * 1024 * 1024) {
    const page = await selfContained(real)
    missing = page.missing
    fs.writeFileSync(target, page.html)
  } else if (real !== target) fs.copyFileSync(real, target)
  const entry = {
    name,
    path: target,
    source: real,
    size: fs.statSync(target).size,
    title: typeof title === "string" && title.trim() ? title.trim().slice(0, 200) : undefined,
    note: typeof note === "string" && note.trim() ? note.trim().slice(0, 500) : undefined,
    sessionID,
    time: Date.now(),
  }
  fs.appendFileSync(INDEX, JSON.stringify(entry) + "\n")
  return { text: `Shared ${entry.name} (${entry.size} bytes) with the user. It is in the chat and in clank's Files list.${missing.length ? ` But opened there it can't load ${missing.slice(0, 10).join(", ")}: put that inside the file (for example as data: URIs) and share it again.` : ""}`, structured: entry }
}

function packs() {
  try {
    return JSON.parse(execFileSync("clank-pack", ["list", "--json"], { encoding: "utf8", timeout: 20_000 }).trim().split("\n").at(-1))
  } catch (e) {
    return { packs: [], error: e.message }
  }
}

function freeGB(dir) {
  try {
    const s = fs.statfsSync(dir)
    return Math.round(((s.bavail * s.bsize) / 1024 ** 3) * 10) / 10
  } catch {
    return undefined
  }
}

function gpus() {
  const found = []
  try {
    const out = execFileSync("nvidia-smi", ["--query-gpu=name,memory.total", "--format=csv,noheader"], { encoding: "utf8", timeout: 10_000 })
    found.push(...out.trim().split("\n").filter(Boolean).map((g) => `NVIDIA ${g} (CUDA)`))
  } catch {}
  try {
    if (fs.readdirSync("/dev/dri").some((n) => n.startsWith("renderD"))) found.push("/dev/dri render node (VA-API, Vulkan, OpenCL)")
  } catch {}
  return found.length ? found : "none"
}

// Built into the image (Dockerfile, server target): not packs, so pack_list doesn't show them.
const BUILT_IN = ["node + npm", "bun", "python3 + pip (pip install --user)", "uv", "ruff", "go", "rust (cargo, rustfmt, clippy)", "micromamba", "mise", "typescript", "prettier", "git", "git-lfs", "ripgrep", "fd", "jq", "sqlite3", "build-essential (gcc, make)", "latexmk + TeX Live (base)", "ss", "lsof"]
const PLATFORM = { windows: "Windows (Docker Desktop, WSL 2)", mac: "macOS (Docker Desktop)", linux: "Linux (Docker Engine)" }[process.env.CLANK_PLATFORM] ?? "Umbrel"

function envStatus() {
  let status = {}
  try {
    status = JSON.parse(fs.readFileSync(STATUS, "utf8"))
  } catch {}
  const list = packs()
  return {
    platform: PLATFORM,
    internet: status.internet ?? "unknown",
    meaning:
      { off: "Only the model endpoint, git hosts and the hosts below are reachable.", registries: "Package registries (listed) and the hosts below are reachable; the rest of the web isn't.", on: "Any public host on ports 80 and 443." }[status.internet] ??
      "Unknown (the gateway hasn't written its status yet).",
    alwaysReachable: status.alwaysReachable ?? [],
    registries: status.registries ?? [],
    builtIn: BUILT_IN,
    packs: {
      installed: list.packs.filter((p) => p.installed).map((p) => ({ id: p.id, version: p.installed.version, commands: p.installed.bin })),
      available: list.packs.filter((p) => !p.installed).map((p) => p.id),
    },
    freeDiskGB: { "/opt/packages": freeGB("/opt/packages"), "/workspace": freeGB(WORKSPACE) },
    gpu: gpus(),
    sandbox:
      "No DNS: every connection goes through the HTTP proxy in HTTPS_PROXY (git over SSH, raw sockets and tools that ignore the proxy can't connect; use HTTPS remotes). " +
      "Read-only system: write only under /workspace, /tmp, /home/oc, /config and /opt/packages. No root, no capabilities (no strace, ptrace or low ports).",
    ...(status.socks ? { socksProxy: "On: public web traffic goes through the user's SOCKS5 proxy. If every site fails with 502 or 503, that proxy may be down: tell the user." } : {}),
    howTo: "Missing toolchain: pack_request. Host refused with 403: egress_request, or ask the user to change Internet in Settings. Language versions pinned by the repo: mise is installed (mise install).",
  }
}

async function request(kind, args, sessionID) {
  const reason = String(args.reason ?? "").trim()
  if (!reason) throw new Error("Say why in `reason`.")
  let body
  if (kind === "pack") {
    const id = String(args.id ?? "").trim()
    const known = packs().packs.find((p) => p.id === id)
    if (!known) throw new Error(`No pack called ${id}. Call pack_list.`)
    if (known.installed) return `${id} is already installed (${known.installed.version}).`
    body = { type: "pack", pack: id }
  } else {
    const host = String(args.host ?? "").trim().toLowerCase()
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(host)) throw new Error("host must be a host name like api.example.com (no scheme, port or path)")
    body = { type: "egress", host }
  }
  const id = crypto.randomUUID()
  fs.mkdirSync(REQUESTS, { recursive: true })
  fs.writeFileSync(path.join(REQUESTS, `${id}.json.tmp`), JSON.stringify({ id, ...body, reason: reason.slice(0, 300), sessionID, time: Date.now() }))
  fs.renameSync(path.join(REQUESTS, `${id}.json.tmp`), path.join(REQUESTS, `${id}.json`))
  const answerFile = path.join(REQUESTS, `${id}.answer.json`)
  const deadline = Date.now() + WAIT_MS
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500))
    if (!fs.existsSync(answerFile)) continue
    const answer = JSON.parse(fs.readFileSync(answerFile, "utf8"))
    fs.rmSync(answerFile, { force: true })
    return `${answer.decision}: ${answer.message}`
  }
  return "The user hasn't answered yet; the card stays in the chat. Carry on with what you can, and mention that you're waiting for it."
}

async function remember(args, sessionID) {
  const text = String(args.text ?? "").trim()
  if (!text) throw new Error("text is required")
  const id = crypto.randomUUID()
  fs.mkdirSync(MEMORY, { recursive: true })
  const body = { id, text: text.slice(0, 1000), repo: typeof args.repo === "string" ? args.repo.trim() : undefined, sessionID, time: Date.now() }
  fs.writeFileSync(path.join(MEMORY, `${id}.json.tmp`), JSON.stringify(body))
  fs.renameSync(path.join(MEMORY, `${id}.json.tmp`), path.join(MEMORY, `${id}.json`))
  const answerFile = path.join(MEMORY, `${id}.answer.json`)
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250))
    if (!fs.existsSync(answerFile)) continue
    const answer = JSON.parse(fs.readFileSync(answerFile, "utf8"))
    fs.rmSync(answerFile, { force: true })
    return answer
  }
  fs.rmSync(path.join(MEMORY, `${id}.json`), { force: true })
  return { saved: false, reason: "clank didn't answer (is the gateway running?)" }
}

function readStatus() {
  try {
    return JSON.parse(fs.readFileSync(STATUS, "utf8"))
  } catch {
    return {}
  }
}

async function webSearch(args) {
  const status = readStatus()
  const base = status.search?.provider === "searxng" ? status.search.url : undefined
  if (!base) throw new Error("No SearXNG is set up (Settings → Search).")
  const query = String(args.query ?? "").trim()
  if (!query) throw new Error("query is required")
  const count = Math.min(20, Math.max(1, Number(args.count) || 8))
  const params = new URLSearchParams({ q: query.slice(0, 400), format: "json" })
  if (typeof args.language === "string" && /^[a-z]{2}(-[A-Z]{2})?$/.test(args.language)) params.set("language", args.language)
  if (["day", "month", "year"].includes(args.time_range)) params.set("time_range", args.time_range)
  const res = await proxiedGet(`${base}/search?${params}`)
  if (res.status === 403) throw new Error("SearXNG refused JSON results (403): json must be in search.formats in its settings.yml.")
  if (res.status !== 200) throw new Error(`SearXNG answered ${res.status}`)
  let json
  try {
    json = JSON.parse(res.body)
  } catch {
    throw new Error("SearXNG didn't answer with JSON")
  }
  const results = (json.results ?? []).slice(0, count).map((r) => ({
    title: String(r.title ?? "").slice(0, 200),
    url: String(r.url ?? ""),
    snippet: String(r.content ?? "").replace(/\s+/g, " ").trim().slice(0, 400),
    ...(r.publishedDate ? { published: String(r.publishedDate) } : {}),
  }))
  return { query, results, ...(json.answers?.length ? { answers: json.answers.slice(0, 3).map(String) } : {}) }
}

async function watchCi(args, sessionID) {
  const dir = String(args.dir ?? "").trim()
  if (!dir.startsWith(WORKSPACE + "/")) throw new Error(`dir must be a repository under ${WORKSPACE}`)
  if (!sessionID) throw new Error("No session to report to")
  const id = crypto.randomUUID()
  fs.mkdirSync(WATCH, { recursive: true })
  fs.writeFileSync(path.join(WATCH, `${id}.json.tmp`), JSON.stringify({ id, dir, sessionID, time: Date.now() }))
  fs.renameSync(path.join(WATCH, `${id}.json.tmp`), path.join(WATCH, `${id}.json`))
  const answerFile = path.join(WATCH, `${id}.answer.json`)
  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 250))
    if (!fs.existsSync(answerFile)) continue
    const answer = JSON.parse(fs.readFileSync(answerFile, "utf8"))
    fs.rmSync(answerFile, { force: true })
    return answer
  }
  fs.rmSync(path.join(WATCH, `${id}.json`), { force: true })
  return { watching: false, reason: "clank didn't answer (is the gateway running?)" }
}

function doctor() {
  let checks = []
  try {
    checks = JSON.parse(execFileSync("clank-pack", ["doctor", "--json"], { encoding: "utf8", timeout: 120_000 }).trim().split("\n").at(-1)).packs
  } catch (e) {
    checks = [{ error: e.message }]
  }
  return { status: envStatus(), packs: checks }
}

// ---------------------------------------------------------------------------------------------

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n")
const text = (t, structured, isError = false) => ({ content: [{ type: "text", text: t }], ...(structured ? { structuredContent: structured } : {}), isError })

async function call(name, args, sessionID) {
  switch (name) {
    case "share_file": {
      const r = await share(args, sessionID)
      return text(r.text, r.structured)
    }
    case "render_preview":
      return renderPreview(args)
    case "env_status": {
      const s = envStatus()
      return text(JSON.stringify(s, null, 2), s)
    }
    case "pack_list": {
      const list = packs().packs.map((p) => ({ id: p.id, title: p.title, version: p.version, size: p.size, installed: p.installed?.version ?? null, description: p.description }))
      return text(JSON.stringify(list, null, 2), { packs: list })
    }
    case "pack_request":
      return text(await request("pack", args, sessionID))
    case "egress_request":
      return text(await request("egress", args, sessionID))
    case "doctor": {
      const d = doctor()
      return text(JSON.stringify(d, null, 2), d)
    }
    case "web_search": {
      const r = await webSearch(args)
      const lines = r.results.map((x, i) => `${i + 1}. ${x.title}\n   ${x.url}${x.snippet ? `\n   ${x.snippet}` : ""}`)
      return text(r.results.length ? `${r.answers ? `Answer: ${r.answers.join(" ")}\n\n` : ""}${lines.join("\n")}` : `No results for "${r.query}".`, r)
    }
    case "kiwix_search": {
      const status = readStatus()
      const base = status.kiwix?.url
      if (!base) throw new Error("No offline library is set up (Settings → Internet & sandbox → Offline library).")
      const r = await kiwixSearch({
        base,
        publicUrl: status.kiwix?.publicUrl ?? "",
        query: String(args.query ?? ""),
        question: String(args.question ?? ""),
        source: String(args.source || DEFAULT_SOURCE),
      })
      return text(r.text, r, /^(No \w+ article found|The offline library|Unknown source)/.test(r.text))
    }
    case "kiwix_list": {
      const status = readStatus()
      const list = await kiwixList({ base: status.kiwix?.url })
      return text(list, { sources: list }, /^(No offline library|The offline library)/.test(list))
    }
    case "file_outline": {
      const r = outline(workspaceFile(args.path))
      return text(r.text, { entries: r.entries, lines: r.lines, fingerprint: r.fingerprint })
    }
    case "watch_ci": {
      const r = await watchCi(args, sessionID)
      return r.watching
        ? text(`Watching ${r.repo}@${r.branch}: you'll get a message here when CI finishes and when its pull request has news. Carry on, or end your turn.`, r)
        : text(`Not watching: ${r.reason}`, r, true)
    }
    case "remember": {
      const r = await remember(args, sessionID)
      return r.saved
        ? text(`Saved to memory (${r.id}${r.duplicate ? ", already there, updated" : ""}): ${r.text}`, r)
        : text(`Not saved: ${r.reason}`, r, true)
    }
  }
  return undefined
}

const rl = readline.createInterface({ input: process.stdin })
rl.on("line", async (line) => {
  let req
  try {
    req = JSON.parse(line)
  } catch {
    return
  }
  const { id, method, params } = req
  if (id === undefined) return // notifications (initialized, cancelled)
  try {
    if (method === "initialize")
      return send({
        id,
        result: {
          protocolVersion: params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "clank", version: "2.0.0" },
        },
      })
    if (method === "ping") return send({ id, result: {} })
    if (method === "tools/list") return send({ id, result: { tools: TOOLS } })
    if (method === "tools/call") {
      const sessionID = params?._meta?.["ai.opencode/sessionID"]
      try {
        const result = await call(params?.name, params?.arguments ?? {}, typeof sessionID === "string" ? sessionID : undefined)
        if (!result) return send({ id, error: { code: -32602, message: `Unknown tool ${params?.name}` } })
        return send({ id, result })
      } catch (error) {
        return send({ id, result: text(error.message, undefined, true) })
      }
    }
    send({ id, error: { code: -32601, message: `Method not found: ${method}` } })
  } catch (error) {
    send({ id, error: { code: -32603, message: error.message } })
  }
})
