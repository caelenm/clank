// The offline library (Kiwix) behind the /kiwix and /wiki skills: a Node port of the
// "Offline Library" tool, made for clank. clank's MCP server calls it; it reaches Kiwix through
// the egress proxy (proxiedGet), so the gateway's Squid rules decide whether it may connect.
//
// Pipeline: read the catalog, pick the one book of the requested source (SOURCES: Wikipedia for
// now), search it (direct titles, autocomplete, full text), rank the candidates, read the best
// article whole (or its intro and most relevant sections if it is too long), and if the match is
// weak, read the top 3 instead. Other books in the library are never read.

import { proxiedGet } from "./proxied.mjs"

const SEC = "\u0001SEC\u0001"

const STOP = new Set(
  (
    "a an and are as at be been being but by can could did do does for from had has have how i " +
    "if in into is it its me my of on or our please should so tell than that the their them then " +
    "there these they this to us was we were what when where which who whom whose why will with " +
    "would you your about explain describe give info information know show find look up wikipedia " +
    "wiki article page many much any some most more ever still also just really actually today " +
    "currently now like"
  ).split(" "),
)

const QUESTION_START = /^(what|when|where|who|whom|whose|why|how|which|is|are|was|were|do|does|did|can|could|should|tell me|explain|describe|give me|list)\b/i

const EXPAND = {
  founded: ["established", "formed", "created", "incorporated", "opened"],
  founder: ["founded", "established", "created"],
  started: ["established", "began", "founded", "opened"],
  born: ["birth"],
  birth: ["born"],
  died: ["death", "killed"],
  death: ["died"],
  population: ["inhabitants", "residents", "census"],
  where: ["located", "location", "situated"],
  located: ["location", "situated"],
  size: ["area", "length", "weight", "height"],
  eat: ["diet", "prey", "feed", "food"],
  diet: ["prey", "feed", "food", "eat"],
  ceo: ["chief", "executive", "president"],
  owner: ["owned", "ownership", "subsidiary"],
  switch: ["changed", "converted", "adopted"],
  switched: ["changed", "converted", "adopted"],
  work: ["design", "mechanism", "operation", "process", "function", "protocol"],
  works: ["design", "mechanism", "operation", "process", "function", "protocol"],
  technical: ["design", "protocol", "specification", "architecture", "mechanism"],
  treated: ["treatment", "therapy", "medication", "management"],
  cure: ["treatment", "therapy", "cured"],
  symptoms: ["signs", "symptom", "presentation"],
  cause: ["causes", "caused", "etiology", "risk"],
  problems: ["criticism", "limitations", "issues", "risks", "disadvantages"],
  leader: ["leadership", "president", "chief", "head"],
}

const SKIP_SECTIONS = new Set([
  "references", "notes", "footnotes", "citations", "sources", "bibliography",
  "external links", "further reading", "see also", "works cited", "notes and references",
  "references and notes",
])

const FILLER = new Set("fact facts info information overview details detail summary article page wiki wikipedia data stats statistics".split(" "))
const JOINERS = new Set("of and the for a an in on to de du la le von van der".split(" "))
const BOOK_NOISE = new Set("en fr de es all maxi mini nopic nodet novid zim top wiki the of".split(" "))

export function stem(w) {
  const rules = [["ies", "y"], ["sses", "ss"], ["ing", ""], ["ed", ""], ["es", ""], ["s", ""]]
  for (const [suf, rep] of rules) {
    if (w.endsWith(suf) && w.length - suf.length >= 3) return w.slice(0, w.length - suf.length) + rep
  }
  return w
}

export function tokens(text) {
  return (String(text ?? "").toLowerCase().match(/[a-z0-9]+/g) ?? []).map(stem)
}

const STOP_STEMS = new Set([...STOP].map(stem))
const EXPAND_STEMS = Object.fromEntries(Object.entries(EXPAND).map(([k, vs]) => [k, vs.map(stem)]))

const wordSet = (words) => new Set(words.split(" ").map(stem))

// What kind of answer each sort of question expects, and which headings it never wants.
const INTENTS = [
  [/\b(how (does|do|did|is|are|can)|works?|working|mechanisms?|technical(ly)?|under the hood|in detail|internals?|operate|operates|function(s|ing)?)\b/i,
    wordSet("design operation operating mechanism mechanisms protocol architecture description function functioning technical technology implementation principle principles process structure method methods theory specification specifications overview model components technique construction physiology formation"),
    wordSet("history reception legacy culture popular trivia gallery adoption implementations notable"), true],
  [/^(what (is|are|was|were)|explain|describe|define|tell me about|overview|summary|what does .* mean)\b|\b(meaning|definition|concept)\b/i,
    wordSet("overview description definition concept characteristics features terminology design properties principle principles theory background summary nature"),
    wordSet("popular culture trivia gallery reception"), true],
  [/\b(when|history|historical|origins?|founded|began|invented|first|originally|ancient|timeline|evolution of|development of)\b/i,
    wordSet("history origin origins background development founding establishment timeline early chronology prehistory era period"), new Set(), false],
  [/\b(where|located|location|geography|terrain|borders?|region)\b/i,
    wordSet("geography location distribution range habitat topography region regions territory physical"), new Set(), false],
  [/\b(population|people live|demographics?|ethnic|languages? spoken|religions?|how many people)\b/i,
    wordSet("demographics demography population ethnic ethnicity language languages religion census"), new Set(), false],
  [/\b(econom(y|ic)|gdp|industr(y|ies)|exports?|trade|revenue|profit|business model|market|financ(e|ial))\b/i,
    wordSet("economy economics industry trade finance financial business revenue market operations products services"), new Set(), false],
  [/\b(government|politic(s|al)|law|laws|legal|regulat(ed|ion)|elections?|parliament|constitution)\b/i,
    wordSet("government politics political law legal legislation regulation administration governance constitution"), new Set(), false],
  [/\b(who|ceo|founder|leaders?|owner|owns|run by|members?|team|staff)\b/i,
    wordSet("people personnel leadership management ownership organisation organization governance members founders key corporate"), new Set(), false],
  [/\b(life|career|childhood|early life|married|family|education|personal|died|death|born)\b/i,
    wordSet("life early career personal family education death biography later childhood marriage"), new Set(), false],
  [/\b(eat|eats|diet|food|prey|feed|feeding|hunt|hunting)\b/i,
    wordSet("diet feeding ecology behaviour behavior prey food foraging hunting"), new Set(), false],
  [/\b(symptoms?|signs?|presentation|cause[sd]?|risk factors?|treat(ed|ment|ing)?|cure[sd]?|therap(y|ies)|medication|diagnos(e|is|ed)|prevent(ion|ed)?|vaccine)\b/i,
    wordSet("signs symptoms presentation clinical cause causes etiology aetiology pathophysiology mechanism risk factors pathogenesis treatment management therapy medication prognosis diagnosis screening testing prevention vaccination"), new Set(), false],
  [/\b(problems?|criticism|criticised|criticized|risks?|downsides?|limitations?|issues?|controvers(y|ies|ial)|safe|safety|security|vulnerab\\w*|disadvantages?|cons)\b/i,
    wordSet("criticism criticisms limitation limitations controversy controversies security safety issue issues problem problems risk risks challenges concerns vulnerabilities disadvantages"), new Set(), false],
  [/\b(types?|kinds?|varieties|variants?|categories|classification|species)\b/i,
    wordSet("types variants classification varieties taxonomy species subspecies categories forms"), new Set(), false],
  [/\b(reception|reviews?|critics|acclaim|box office|sales)\b/i,
    wordSet("reception critical response reviews box office sales commercial"), new Set(), false],
  [/\b(legacy|impact|influence|significance|effect on)\b/i,
    wordSet("legacy impact influence significance effects"), new Set(), false],
]

const LOW_VALUE_HEADS = wordSet("gallery trivia popular culture fiction media appearances images photos in art discography filmography bibliography")
const RECENCY = /\b(current|currently|latest|recent|today|now|still)\b/i
const YEAR = /\b(1[0-9]{3}|20[0-9]{2})\b/
const WANTS_YEAR = /\b(when|year|date|founded|born|died|since|always|ever|first|until)\b/i
const WANTS_NUM = /\b(how (many|much|big|tall|long|high|old|far|fast|heavy)|population|number|size|area|tall|long|high|weigh|cost|price|percent(age)?|rate)\b/i

const has = (set, other) => [...set].some((x) => other.has(x))

// ---------------------------------------------------------------------------------------------
// Titles, keywords, names

export function looksLikeQuestion(text) {
  const s = String(text).trim()
  return s.endsWith("?") || QUESTION_START.test(s) || s.split(/\s+/).length > 8
}

export function keywords(text) {
  const words = String(text).match(/[\w'\u2019.\-]+/g) ?? []
  return words.filter((w) => !STOP.has(w.toLowerCase().replace(/\.$/, ""))).join(" ").replace(/^ +| +$/g, "").replace(/[.!?]+$/, "")
}

export function properNounRuns(text) {
  const words = String(text).match(/[\w'\u2019.\-]+/g) ?? []
  const runs = []
  let cur = []
  for (let i = 0; i < words.length; i++) {
    const w = words[i]
    if (/^[A-Z]/.test(w) && !STOP.has(w.toLowerCase())) cur.push(w)
    else if (cur.length && JOINERS.has(w.toLowerCase()) && i + 1 < words.length && /^[A-Z]/.test(words[i + 1])) cur.push(w)
    else {
      if (cur.length) runs.push(cur.join(" "))
      cur = []
    }
  }
  if (cur.length) runs.push(cur.join(" "))
  const seen = new Set()
  return runs
    .map((r) => r.replace(/^[.-]+|[.-]+$/g, ""))
    .filter((r) => r && !seen.has(r.toLowerCase()) && seen.add(r.toLowerCase()))
    .sort((a, b) => b.split(" ").length - a.split(" ").length)
}

export function cleanInputs(title, question) {
  let t = String(title ?? "").trim().replace(/^["'\u201c\u201d\u2018\u2019\`]+|["'\u201c\u201d\u2018\u2019\`]+$/g, "").trim()
  t = t.replace(/^(wikipedia|wiki)\s*[:\-]\s*/i, "").replace(/\s+(on\s+)?(wikipedia|wiki)(\s+(article|page))?$/i, "")
  t = t.replace(/\s*\[[^\]]*\]/g, " ").replace(/_/g, " ").replace(/\s+/g, " ").replace(/^[ .!?]+|[ .!?]+$/g, "")
  const words = t.split(" ")
  while (words.length > 1 && FILLER.has(words[words.length - 1].toLowerCase())) words.pop()
  t = words.join(" ")
  let q = String(question ?? "").replace(/\s+/g, " ").trim()
  if (t && looksLikeQuestion(title)) {
    if (!q) q = String(title).trim()
    const runs = properNounRuns(t)
    t = runs[0] ?? keywords(t)
  }
  if (!t && q) {
    const runs = properNounRuns(q)
    t = runs[0] ?? keywords(q)
  }
  return [t, q]
}

export function titleVariants(title) {
  const firstCap = title.slice(0, 1).toUpperCase() + title.slice(1)
  const out = [firstCap]
  if (title === title.toLowerCase()) out.push(title.replace(/\b\w/g, (c) => c.toUpperCase()))
  const m = /^([A-Z0-9]{2,})(s|'s)$/.exec(title)
  if (m) out.push(m[1])
  const paren = title.replace(/\s*\([^)]*\)\s*$/, "")
  if (paren && paren !== title) out.push(paren.slice(0, 1).toUpperCase() + paren.slice(1))
  return [...new Set(out)]
}

export function titleSim(query, title) {
  const q = String(query).toLowerCase().trim()
  const t = String(title).toLowerCase().trim()
  if (q === t) return 1
  if (q === t.replace(/\s*\([^)]*\)$/, "")) return 0.9
  if (t.startsWith(q)) return 0.7
  const qw = new Set(q.split(" "))
  const tw = new Set(t.split(" "))
  if (!qw.size || !tw.size) return 0
  const inter = [...qw].filter((w) => tw.has(w)).length
  return (0.6 * inter) / (qw.size + tw.size - inter)
}

export function acronymMatch(query, title) {
  const m = /^([A-Z][A-Z0-9]{1,7})(s|'s)?$/.exec(String(query).trim())
  if (!m) return false
  const acr = m[1]
  const base = String(title).replace(/\s*\([^)]*\)\s*$/, "")
  const words = (base.match(/[A-Za-z0-9]+/g) ?? []).filter((w) => !JOINERS.has(w.toLowerCase()))
  if (words.length < 2) return false
  const initials = words.map((w) => w[0]).join("").toUpperCase()
  return initials === acr || (initials.endsWith("S") && initials.slice(0, -1) === acr)
}

// ---------------------------------------------------------------------------------------------
// HTTP (through the egress proxy)

const strip = (base) => String(base).replace(/\/+$/, "")

async function fetchText(get, url, timeout = 20_000, max = 4 * 1024 * 1024) {
  let current = url
  for (let hop = 0; hop < 4; hop++) {
    const res = await get(current, { timeout, max, headers: { accept: "text/html,application/xml,text/xml;q=0.9,*/*;q=0.8" } })
    const location = res.headers && res.headers.location
    if (res.status >= 300 && res.status < 400 && location) {
      current = new URL(location, current).href
      continue
    }
    return { status: res.status, body: res.body ?? "", url: current }
  }
  return { status: 0, body: "", url: current }
}

function decodeEntities(text) {
  return String(text)
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&amp;/gi, "&")
}

const tagText = (raw, tag) => {
  const m = new RegExp("<(?:[\\w-]+:)?" + tag + "\\b[^>]*>([\\s\\S]*?)</(?:[\\w-]+:)?" + tag + ">", "i").exec(raw)
  return m ? decodeEntities(m[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim() : ""
}

const firstHref = (raw, prefer = "") => {
  // Atom/OPDS: <link type="text/html" href="..."/>. RSS: <link>...</link>.
  for (const l of raw.match(/<link\b[^>]*>/gi) ?? []) {
    const href = /href\s*=\s*"([^"]+)"/i.exec(l) || /href\s*=\s*'([^']+)'/i.exec(l)
    if (href && (!prefer || href[1].includes(prefer))) return decodeEntities(href[1])
  }
  const text = tagText(raw, "link")
  return text && (!prefer || text.includes(prefer)) ? text : ""
}

export function parseCatalog(xml) {
  const books = []
  const seen = new Set()
  const entries = xml.match(/<entry\b[\s\S]*?<\/entry>/gi) ?? []
  for (const raw of entries) {
    const href = firstHref(raw, "content/") || firstHref(raw)
    if (!href) continue
    let dir = href
    if (dir.includes("content/")) dir = dir.split("content/")[1]
    dir = dir.replace(/^\/+|\/+$/g, "").split("/")[0].split("?")[0]
    if (!dir || seen.has(dir) || !/^[\w.-]+$/.test(dir)) continue
    seen.add(dir)
    books.push(
      makeBook(
        dir,
        tagText(raw, "name") || dir,
        tagText(raw, "title") || dir,
        tagText(raw, "summary"),
        tagText(raw, "articleCount") || tagText(raw, "count"),
      ),
    )
  }
  return books
}

export function parseSearchFeed(xml) {
  const items = []
  const blocks = xml.match(/<(?:item|entry)\b[\s\S]*?<\/(?:item|entry)>/gi) ?? []
  for (const raw of blocks) {
    const title = tagText(raw, "title")
    if (!title) continue
    const link = firstHref(raw)
    const snippet = tagText(raw, "description") || tagText(raw, "summary")
    items.push({ title, link, snippet })
  }
  return items
}

export function makeBook(dir, name, title, summary, count) {
  const text = (title + " " + (summary ?? "") + " " + String(name).replace(/[_-]/g, " ") + " " + dir).toLowerCase()
  const toks = new Set(
    tokens(text).filter((t) => !STOP_STEMS.has(t) && !BOOK_NOISE.has(t) && !/^\d+$/.test(t)),
  )
  return { dir, name: name || dir, title: title || dir, summary: summary ?? "", count: count ?? "", toks, key: (dir + " " + name + " " + title).toLowerCase() }
}

async function resolveRoot(get, base, timeout) {
  const bare = strip(base)
  let res
  try {
    res = await fetchText(get, bare + "/", timeout, 64 * 1024)
  } catch {
    return bare
  }
  const m = /^(.*?)\/(viewer|nojs|content|catalog)(\/|\/|$)/.exec(new URL(res.url, bare + "/").pathname)
  if (m && m[1] && m[1] !== "/") return bare + m[1]
  return bare
}

async function library(get, root, timeout) {
  const books = []
  for (const cat of ["catalog/v2/entries", "catalog/search"]) {
    let res
    try {
      res = await fetchText(get, root + "/" + cat + "?count=-1", timeout, 8 * 1024 * 1024)
    } catch {
      continue
    }
    if (res.status === 200 && res.body.includes("<feed")) books.push(...parseCatalog(res.body))
    if (books.length) break
  }
  return books.filter((b, i, all) => all.findIndex((x) => x.dir === b.dir) === i)
}

// ---------------------------------------------------------------------------------------------
// Sources: which book a lookup reads

/**
 * The sources lookups may read, each one book of the library. Wikipedia only for now: to add
 * another (say Python docs), add an entry here and to the `source` enum of clank_kiwix_search in
 * clank-mcp.mjs, and mention it in the kiwix skill.
 */
export const SOURCES = {
  wikipedia: {
    name: "Wikipedia",
    covers: "encyclopedic facts: people, places, organisations, history, science, animals, definitions",
    match: (b) => /(^|[^a-z])wikipedia([^a-z]|$)/i.test(b.dir + " " + b.name + " " + b.title),
  },
}
export const DEFAULT_SOURCE = "wikipedia"

const snapshot = (b) => /(\d{4}-\d{2})/.exec(b.dir)?.[1] ?? ""

/** The one book a source reads: English, whole ("all"), with pictures, then the newest snapshot. */
export function pickBook(books, source = DEFAULT_SOURCE) {
  const s = SOURCES[source]
  if (!s) return undefined
  const rank = (b) => {
    const k = (b.dir + " " + b.name).toLowerCase()
    return (/(^|_)en(_|$)/.test(k) ? 8 : 0) + (/_all(_|$)/.test(k) ? 4 : 0) + (/maxi/.test(k) ? 2 : /nopic/.test(k) ? 1 : 0)
  }
  return books.filter(s.match).sort((a, b) => rank(b) - rank(a) || snapshot(b).localeCompare(snapshot(a)))[0]
}

const encTitle = (title) => encodeURIComponent(title.replace(/ /g, "_")).replace(/%2C/gi, ",").replace(/%28/gi, "(").replace(/%29/gi, ")").replace(/%27/gi, "'")

function guessApath(title) {
  return "A/" + encTitle(title)
}

function splitLink(root, book, link) {
  let p = String(link).trim()
  p = p.replace(/^https?:\/\/[^/]+/i, "").split("#")[0].replace(/^\/+/, "")
  const rootPath = root.replace(/^https?:\/\/[^/]+/i, "").replace(/^\/+|\/+$/g, "")
  if (rootPath && p.startsWith(rootPath + "/")) p = p.slice(rootPath.length + 1)
  if (p.startsWith("viewer")) p = p.split("#")[1] ?? ""
  if (!p.startsWith("content/")) return { book, apath: p.replace(/^\/+/, "") }
  p = p.slice("content/".length)
  const [dir, ...rest] = p.split("/")
  return { book: rest.length ? { ...book, dir } : book, apath: (rest.length ? rest.join("/") : "").replace(/^\/+/, "") }
}

async function fetchArticle(get, root, book, apath, title, timeout) {
  const res = await fetchText(get, root + "/content/" + book.dir + "/" + apath, timeout, 4 * 1024 * 1024)
  if (res.status !== 200 || res.body.length < 200 || !/<html/i.test(res.body)) return undefined
  const raw = res.body
  let realTitle = title
  const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(raw) || /<title[^>]*>([\s\S]*?)<\/title>/i.exec(raw)
  if (h1) {
    const t = decodeEntities(h1[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim()
    if (t) realTitle = t
  }
  const finalUrl = res.url
  const marker = "/content/" + book.dir + "/"
  const finalApath = finalUrl.includes(marker) ? finalUrl.split(marker).slice(1).join(marker).split("#")[0] : apath
  const text = htmlToText(raw)
  if (text.split(/\s+/).length < 20) return undefined
  return {
    book,
    title: realTitle,
    text,
    apath: finalApath,
    disambig: isDisambig(realTitle, text),
    options: isDisambig(realTitle, text) ? disambigOptions(raw) : [],
  }
}

async function directCandidates(get, root, target, title, timeout) {
  for (const prefix of ["A/", ""]) {
    const art = await fetchArticle(get, root, target.book, prefix + encTitle(title), title, timeout).catch(() => undefined)
    if (art) return [{ book: target.book, title: art.title, apath: art.apath, snippet: "", bonus: 0, fit: target.fit, direct: true, art }]
  }
  return []
}

async function suggestCandidates(get, root, target, query, timeout) {
  for (const key of ["content", "books.name"]) {
    const p = key === "books.name" ? target.book.name : target.book.dir
    const url = root + "/suggest?term=" + encodeURIComponent(query) + "&count=10&" + key + "=" + encodeURIComponent(p)
    const res = await fetchText(get, url, timeout, 1024 * 1024).catch(() => undefined)
    if (!res || res.status !== 200 || !res.body.trim()) continue
    let data
    try {
      data = JSON.parse(res.body)
    } catch {
      continue
    }
    const list = Array.isArray(data) ? data : (data.suggestions ?? [])
    const out = []
    for (const s of list) {
      if (!s || typeof s !== "object" || String(s.kind ?? "").toLowerCase() === "pattern") continue
      const title = decodeEntities(String(s.value ?? s.title ?? "")).replace(/<[^>]+>/g, "").trim()
      if (!title) continue
      const split = s.path ? splitLink(root, target.book, s.path) : { book: target.book, apath: guessApath(title) }
      out.push({ book: split.book, title, apath: split.apath, snippet: "", bonus: 0.3, fit: target.fit })
    }
    if (out.length) return out
  }
  return []
}

async function searchCandidates(get, root, target, query, timeout) {
  for (const key of ["books.name", "content"]) {
    const p = key === "books.name" ? target.book.name : target.book.dir
    const url = root + "/search?pattern=" + encodeURIComponent(query) + "&format=xml&pageLength=15&" + key + "=" + encodeURIComponent(p)
    const res = await fetchText(get, url, timeout, 4 * 1024 * 1024).catch(() => undefined)
    if (!res || res.status !== 200 || !res.body.trim()) continue
    const items = parseSearchFeed(res.body)
    const out = items.map((item) => {
      const split = item.link ? splitLink(root, target.book, item.link) : { book: target.book, apath: guessApath(item.title) }
      return { book: split.book, title: item.title, apath: split.apath, snippet: item.snippet, bonus: 0, fit: target.fit }
    })
    if (out.length) return out
  }
  return []
}

async function pool(tasks, limit) {
  const results = []
  let i = 0
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (i < tasks.length) {
      const job = tasks[i++]
      results.push(await job().catch(() => []))
    }
  })
  await Promise.all(workers)
  return results.flat()
}

async function gather(get, root, targets, query, question, timeout) {
  const variants = titleVariants(query).slice(0, 2)
  const tasks = []
  targets.forEach((target, i) => {
    for (const v of variants) tasks.push(() => directCandidates(get, root, target, v, timeout))
    for (const v of properNounRuns(query).slice(0, i < 3 ? 2 : 0)) tasks.push(() => directCandidates(get, root, target, v, timeout))
    tasks.push(() => suggestCandidates(get, root, target, query, timeout))
    tasks.push(() => searchCandidates(get, root, target, query, timeout))
    if (question) {
      const kw = keywords(question)
      if (kw && kw.toLowerCase() !== query.toLowerCase()) tasks.push(() => searchCandidates(get, root, target, kw, timeout))
    }
  })
  return pool(tasks, 8)
}

export function scoreCandidates(candidates, query, question) {
  const need = new Set(tokens(query + " " + question).filter((t) => !STOP_STEMS.has(t)))
  const best = new Map()
  for (const c of candidates) {
    const t = String(c.title ?? "").trim()
    const lt = t.toLowerCase()
    if (!t || !c.apath) continue
    const prefix = lt.includes(":") ? lt.split(":", 1)[0] : ""
    if (["portal", "category", "template", "wikipedia", "help", "file", "module", "draft", "talk", "user", "mediawiki", "book", "timedtext", "special"].includes(prefix) && !query.toLowerCase().includes(prefix)) continue
    if ((lt.startsWith("list of") || lt.startsWith("index of") || lt.includes("disambiguation")) && !query.toLowerCase().startsWith("list of")) continue
    const ts = titleSim(query, t)
    const terms = new Set(tokens(t + " " + (c.snippet ?? "")))
    const inter = [...need].filter((x) => terms.has(x)).length
    const overlap = need.size ? inter / need.size : 0
    const score =
      3 * ts +
      (acronymMatch(query, t) ? 2.5 : 0) +
      overlap +
      (c.bonus ?? 0) +
      (c.direct ? 1 : 0) +
      0.8 * (c.fit ?? 0) +
      (/wikipedia/i.test(c.book.key) ? 0.1 : 0)
    const key = c.book.dir + "|" + lt
    const old = best.get(key)
    if (!old || score > old.score) {
      const merged = { ...c, score, title_sim: ts }
      if (old) merged.art = c.art ?? old.art
      best.set(key, merged)
    }
  }
  return [...best.values()].sort((a, b) => b.score - a.score)
}

// ---------------------------------------------------------------------------------------------
// HTML to text

export function htmlToText(h) {
  const flags = "gis"
  h = h.replace(/<(script|style|noscript|math|figure)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
  h = h.replace(/<!--[\s\S]*?-->/g, " ")
  h = h.replace(/<sup[^>]*class="[^"]*reference[^"]*"[^>]*>[\s\S]*?<\/sup>/gi, "")
  h = h.replace(/<ol[^>]*class="[^"]*references[^"]*"[^>]*>[\s\S]*?<\/ol>/gi, " ")
  h = h.replace(/<table[^>]*class="[^"]*\b(navbox|sidebar|vertical-navbox|ambox|metadata|mbox-small|ombox|tmbox)\b[^"]*"[^>]*>[\s\S]*?<\/table>/gi, " ")
  h = h.replace(/\s+/g, " ")
  h = h.replace(/<(h[1-6])[^>]*>([\s\S]*?)<\/\1>/gi, (_, tag, inner) => {
    const level = tag.toLowerCase().slice(1)
    const name = decodeEntities(inner.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim()
    return "\n\n" + SEC + level + "|" + name + "\n\n"
  })
  h = h.replace(/<\/th>/gi, ": ")
  h = h.replace(/<\/td>/gi, " | ")
  h = h.replace(/<\/(p|table|ul|ol|dl|section|blockquote|caption)>/gi, "\n\n")
  h = h.replace(/<\/(li|tr|div|dd|dt)>|<br\s*\/?>/gi, "\n")
  let text = decodeEntities(h.replace(/<[^>]+>/g, ""))
  text = text.replace(/[ \t\u00a0]+/g, " ")
  text = text.replace(/^[ \t]*\|[ \t]*$/gm, "")
  text = text.replace(/:[ \t]*$/gm, ":")
  text = text.replace(/ *\n */g, "\n")
  text = text.replace(/\n{3,}/g, "\n\n")
  return text.trim()
}

export function isDisambig(title, text) {
  if (String(title).toLowerCase().includes("disambiguation")) return true
  const first = text.slice(0, 900).toLowerCase()
  return ["may refer to:", "may also refer to:", "can refer to:", "could refer to:", "usually refers to:", "commonly refers to:", "most often refers to:"].some((p) => first.includes(p))
}

function disambigOptions(raw) {
  const out = []
  const seen = new Set()
  for (const m of raw.matchAll(/<li[^>]*>\s*<a [^>]*href="([^"#?]+)"/gi)) {
    const name = decodeURIComponent(m[1].split("/").pop() ?? "").replace(/_/g, " ").trim()
    if (name && !name.includes(":") && !seen.has(name.toLowerCase())) {
      seen.add(name.toLowerCase())
      out.push(name)
    }
    if (out.length >= 10) break
  }
  return out
}

// ---------------------------------------------------------------------------------------------
// Chunks and sections

export function chunk(text, title) {
  const target = 110
  const chunks = []
  let section = "Introduction"
  let skipping = false
  let heads = new Map()
  let buf = []
  let wc = 0
  const flush = () => {
    if (buf.length && !skipping) chunks.push({ section, text: buf.join(" ") })
    buf = []
    wc = 0
  }
  for (const blockRaw of text.split("\n\n")) {
    const block = blockRaw.trim()
    if (!block) continue
    if (block.startsWith(SEC)) {
      flush()
      const [lvlS, nameS] = block.slice(SEC.length).split("|")
      const lvl = Number(lvlS) || 2
      const name = (nameS ?? "").trim()
      if (!name || lvl <= 1 || name.toLowerCase() === String(title).toLowerCase()) continue
      heads = new Map([...heads].filter(([l]) => l < lvl))
      heads.set(lvl, name)
      section = [...heads.keys()].sort((a, b) => a - b).map((l) => heads.get(l)).join(" \u203a ")
      skipping = [...heads.values()].some((n) => SKIP_SECTIONS.has(n.toLowerCase()))
      continue
    }
    if (skipping) continue
    const lines = block.split("\n").map((l) => l.trim()).filter(Boolean)
    const wordsPer = lines.reduce((s, l) => s + l.split(" ").length, 0) / (lines.length || 1)
    const tableish = lines.length >= 3 && (wordsPer < 10 || lines.filter((l) => l.includes(" | ")).length >= 0.6 * lines.length)
    if (tableish) {
      flush()
      const label = section === "Introduction" ? "Key facts" : section
      let cur = []
      let cwc = 0
      for (const line of lines) {
        const n = line.split(" ").length
        if (cwc + n > target && cur.length) {
          chunks.push({ section: label, text: cur.join("\n") })
          cur = []
          cwc = 0
        }
        cur.push(line.replace(/:\s*$/, ""))
        cwc += n
      }
      if (cur.length) chunks.push({ section: label, text: cur.join("\n") })
      continue
    }
    const para = lines.join(" ")
    const n = para.split(" ").length
    if (n > target * 2) {
      flush()
      for (const piece of splitLong(para, target)) chunks.push({ section, text: piece })
      continue
    }
    if (wc + n > target && buf.length) flush()
    buf.push(para)
    wc += n
  }
  flush()
  return chunks.filter((c) => c.text.split(/\s+/).length >= 4)
}

function splitLong(paragraph, target) {
  const pieces = []
  let buf = []
  let wc = 0
  for (const s of paragraph.split(/(?<=[.!?])\s+/)) {
    const n = s.split(" ").length
    if (wc + n > target && buf.length) {
      pieces.push(buf.join(" "))
      buf = []
      wc = 0
    }
    buf.push(s)
    wc += n
  }
  if (buf.length) pieces.push(buf.join(" "))
  return pieces
}

export function buildSections(chunks) {
  const sections = []
  for (const { section, text } of chunks) {
    if (sections.length && sections[sections.length - 1].name === section) sections[sections.length - 1].chunks.push(text)
    else sections.push({ name: section, chunks: [text] })
  }
  return sections
}

export function queryWeights(question, articleTitle) {
  const titleTerms = new Set(tokens(articleTitle))
  const weights = new Map()
  for (const raw of String(question).toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    for (const syn of EXPAND_STEMS[raw] ?? []) if (!weights.has(syn)) weights.set(syn, 0.5)
    if (STOP.has(raw)) continue
    const s = stem(raw)
    weights.set(s, Math.max(weights.get(s) ?? 0, titleTerms.has(s) ? 0.3 : 1))
  }
  return weights
}

export function bm25(weights, docs, k1 = 1.4, b = 0.75) {
  const n = docs.length
  const avgdl = docs.reduce((s, d) => s + d.length, 0) / (n || 1) || 1
  const df = new Map()
  for (const d of docs) for (const t of new Set(d)) df.set(t, (df.get(t) ?? 0) + 1)
  return docs.map((d) => {
    const tf = new Map()
    for (const t of d) tf.set(t, (tf.get(t) ?? 0) + 1)
    let s = 0
    for (const [term, w] of weights) {
      const f = tf.get(term) ?? 0
      if (!f) continue
      const idf = Math.log(1 + (n - (df.get(term) ?? 0) + 0.5) / ((df.get(term) ?? 0) + 0.5))
      s += (w * idf * (f * (k1 + 1))) / (f + k1 * (1 - b + (b * d.length) / avgdl))
    }
    return s
  })
}

function activeIntents(need) {
  return INTENTS.filter((it) => it[0].test(need))
}

function sectionPrior(sec, intents, needToks, need = "") {
  const headToks = new Set(tokens(sec.name))
  let m = 1
  let boosted = false
  const explanatory = intents.some((it) => it[3])
  for (const [, boost, pen] of intents) {
    if (!boosted && has(headToks, boost)) {
      m *= 1.6
      boosted = true
    }
    if (has(headToks, pen) && !has(headToks, needToks)) m *= 0.6
  }
  if (has(headToks, LOW_VALUE_HEADS) && !has(headToks, needToks)) m *= 0.5
  const text = sec.chunks.join(" ")
  if (text.split(/\s+/).length < 40) m *= 0.7
  const lines = sec.chunks.flatMap((c) => c.split("\n")).filter(Boolean)
  const listy = lines.length >= 4 && (lines.filter((l) => l.includes(" | ")).length >= 0.5 * lines.length || lines.filter((l) => l.split(" ").length < 8).length >= 0.6 * lines.length)
  if (listy && explanatory && !WANTS_NUM.test(need)) m *= 0.7
  return m
}

function nearHit(text, weights, pattern) {
  const keys = new Set([...weights].filter(([, w]) => w >= 0.5).map(([t]) => t))
  if (!keys.size) return pattern.test(text)
  for (const s of text.split(/(?<=[.!?])\s+|\n/)) {
    if (pattern.test(s) && has(keys, new Set(tokens(s)))) return true
  }
  return false
}

export function rankSections(sections, weights, need) {
  const bodies = sections.map((s) => tokens(s.chunks.join(" ")))
  const heads = sections.map((s) => new Set(tokens(s.name)))
  const bodyScores = bm25(weights, bodies)
  const n = sections.length
  const df = new Map()
  sections.forEach((_, i) => {
    for (const t of new Set([...bodies[i], ...heads[i]])) df.set(t, (df.get(t) ?? 0) + 1)
  })
  const idf = (t) => Math.log(1 + (n - (df.get(t) ?? 0) + 0.5) / ((df.get(t) ?? 0) + 0.5))
  const totalW = [...weights.values()].reduce((s, w) => s + w, 0) || 1
  const wantsYear = WANTS_YEAR.test(need)
  const wantsNum = WANTS_NUM.test(need)
  const intents = activeIntents(need)
  const needToks = new Set(tokens(need))
  const raw = sections.map((sec, i) => {
    const terms = new Set([...bodies[i], ...heads[i]])
    const head = [...weights].filter(([t]) => heads[i].has(t)).reduce((s, [t, w]) => s + w * idf(t), 0)
    const cov = [...weights].filter(([t]) => terms.has(t)).reduce((s, [, w]) => s + w, 0) / totalW
    let sc = (bodyScores[i] + 2 * head) * (0.5 + 0.5 * cov)
    const text = sec.chunks.join(" ")
    if (wantsYear && nearHit(text, weights, YEAR)) sc *= 1.2
    if (wantsNum && nearHit(text, weights, /\d/)) sc *= 1.15
    return sc
  })
  const priors = sections.map((s) => sectionPrior(s, intents, needToks, need))
  const top = Math.max(0, ...raw)
  return raw.map((sc, i) => sc * priors[i] + 0.5 * top * Math.max(priors[i] - 1, 0))
}

export function forcedSections(sections, weights) {
  const keys = new Set([...weights].filter(([, w]) => w >= 1).map(([t]) => t))
  const out = []
  sections.forEach((sec, i) => {
    const leaf = new Set(tokens(sec.name.split(" \u203a ").pop()) ) 
    for (const s of STOP_STEMS) leaf.delete(s)
    if (leaf.size && [...leaf].every((t) => keys.has(t))) out.push(i)
  })
  return out
}

export function diverseTop(order, sections, k, ok, already = []) {
  const perParent = new Map()
  for (const i of already) {
    const p = sections[i].name.split(" \u203a ")[0]
    perParent.set(p, (perParent.get(p) ?? 0) + 1)
  }
  const kept = []
  for (const i of order) {
    if (!ok(i)) continue
    const p = sections[i].name.split(" \u203a ")[0]
    if ((perParent.get(p) ?? 0) >= 2) continue
    perParent.set(p, (perParent.get(p) ?? 0) + 1)
    kept.push(i)
    if (kept.length === k) break
  }
  return kept
}

export function select(chunks, need, articleTitle, k = 3) {
  const intro = chunks.filter((c) => c.section === "Introduction").map((c) => c.text)
  const sections = buildSections(chunks.filter((c) => c.section !== "Introduction"))
  const weights = need ? queryWeights(need, articleTitle) : new Map()
  const out = { intro, sections, picked: [], matched: false, weights }
  if (!sections.length) return out
  const key = new Set([...weights].filter(([, w]) => w >= 1).map(([t]) => t))
  const keyHit = sections.some((sec) => {
    const terms = new Set([...tokens(sec.chunks.join(" ")), ...tokens(sec.name)])
    return [...key].some((t) => terms.has(t))
  })
  if (key.size && keyHit) {
    const scores = rankSections(sections, weights, need)
    const best = Math.max(0, ...scores)
    if (best > 0) {
      const order = sections.map((_, i) => i).sort((a, b) => scores[b] - scores[a])
      const floor = best * 0.25
      let kept = forcedSections(sections, weights).slice(0, k)
      if (kept.length < k) {
        const rest = diverseTop(order.filter((i) => !kept.includes(i)), sections, k - kept.length, (i) => scores[i] >= floor, kept)
        kept = [...new Set([...kept, ...rest])].sort((a, b) => a - b)
      }
      out.picked = kept.map((i) => [sections[i], Math.min(scores[i] / best, 1)])
      out.matched = true
      return out
    }
  }
  const intents = activeIntents(need)
  const needToks = new Set(tokens(need))
  const prior = sections.map((s) => sectionPrior(s, intents, needToks, need))
  const order = sections.map((_, i) => i).sort((a, b) => prior[b] - prior[a])
  const ok = prior.some((p) => p > 1) ? (i) => prior[i] > 1 : () => true
  const kept = diverseTop(order, sections, k, ok)
  out.picked = kept.map((i) => [sections[i], undefined])
  return out
}

export function coverage(chunks, question, articleTitle) {
  const weights = queryWeights(question, articleTitle)
  const keys = new Set([...weights].filter(([t, w]) => w >= 1 && !/^\d+$/.test(t)).map(([t]) => t))
  if (keys.size < 2) return { weak: false, words: [] }
  const bySection = new Map()
  for (const { section, text } of chunks) {
    const set = bySection.get(section) ?? new Set()
    for (const t of tokens(text)) set.add(t)
    for (const t of tokens(section)) set.add(t)
    bySection.set(section, set)
  }
  const best = Math.max(0, ...[...bySection.values()].map((terms) => [...keys].filter((t) => terms.has(t)).length / keys.size))
  if (best >= 0.6) return { weak: false, words: [] }
  const shown = []
  for (const w of String(question).toLowerCase().match(/[a-z0-9]+/g) ?? []) if (keys.has(stem(w)) && !shown.includes(w)) shown.push(w)
  return { weak: true, words: shown }
}

// ---------------------------------------------------------------------------------------------
// Rendering one article, then all of them

function fitChunks(chunks, weights, cap) {
  const full = chunks.join(" ")
  if (full.length <= cap) return full
  const sc = weights && [...weights.values()].some((w) => w >= 1) ? bm25(weights, chunks.map(tokens)) : chunks.map((_, i) => chunks.length - i)
  const chosen = []
  let used = 0
  for (const i of chunks.map((_, i) => i).sort((a, b) => sc[b] - sc[a])) {
    if (used + chunks[i].length <= cap) {
      chosen.push(i)
      used += chunks[i].length + 3
    }
  }
  if (!chosen.length) {
    const best = chunks.map((_, i) => i).sort((a, b) => sc[b] - sc[a])[0]
    return chunks[best].slice(0, cap).replace(/\s+\S*$/, " \u2026")
  }
  chosen.sort((a, b) => a - b)
  const parts = []
  let prev
  for (const i of chosen) {
    if (prev !== undefined && i !== prev + 1) parts.push("\u2026")
    parts.push(chunks[i])
    prev = i
  }
  return parts.join(" ")
}

export function renderArticle(art, query, question, budget) {
  const book = art.book
  const chunks = chunk(art.text, art.title)
  const snap = /(\d{4}-\d{2})/.exec(book.dir)
  const head = ["# " + art.title + "  (" + book.title + ", offline" + (snap ? ", snapshot " + snap[1] + ")" : ")")]
  if (!chunks.length) return { text: head.concat("(The article had no readable text.)").join("\n"), cited: "", missing: [] }
  const all = buildSections(chunks)
  const full = all.map((s) => (s.name === "Introduction" ? "" : "## " + s.name + "\n") + s.chunks.join("\n\n")).join("\n\n")
  const headText = head.join("\n")
  const need = (question + " " + query).trim()
  const sel = select(chunks, need, art.title)
  if (headText.length + full.length + 30 <= budget) {
    return { text: headText + "\n(Full article.)\n\n" + full, cited: full, missing: [] }
  }
  const sections = sel.sections
  const rel = new Map(sel.picked.map(([s, r]) => [s, r]))
  const first = sel.matched ? sections.map((_, i) => i).sort((a, b) => (rel.get(sections[b]) ?? 0) - (rel.get(sections[a]) ?? 0)) : sections.map((_, i) => i)
  const order = [...first, ...sections.map((_, i) => i).filter((i) => !first.includes(i))]
  let remaining = budget - headText.length - 200
  const parts = []
  if (sel.intro.length) {
    const lead = fitChunks(sel.intro, new Map(), Math.min(1500, Math.max(300, Math.floor(remaining / 3))))
    parts.push([-2, lead])
    remaining -= lead.length + 2
  }
  const shown = new Set()
  for (const i of order) {
    if (remaining < 150) break
    const sec = sections[i]
    const h = "## " + sec.name
    const text = sec.chunks.join("\n\n")
    let block
    if (h.length + text.length + 2 <= remaining) block = h + "\n" + text
    else if (rel.has(sec) && remaining > 400) block = h + "\n" + fitChunks(sec.chunks, sel.weights, remaining - h.length - 2)
    else continue
    parts.push([i, block])
    shown.add(i)
    remaining -= block.length + 2
  }
  parts.sort((a, b) => a[0] - b[0])
  const body = parts.map((p) => p[1]).join("\n\n")
  const leftOut = sections.map((s, i) => (shown.has(i) ? undefined : s.name)).filter(Boolean)
  let head2 = headText + "\n(Article is " + full.length + " characters, too long to show whole; showing the intro and the " + shown.size + " of " + sections.length + " sections most relevant to the question.)"
  if (leftOut.length) head2 += "\nSections not shown: " + leftOut.slice(0, 15).join(", ") + (leftOut.length > 15 ? " \u2026" : "")
  return { text: head2 + "\n\n" + body, cited: body, missing: [] }
}

function articleLink(publicUrl, art) {
  if (!publicUrl) return ""
  return strip(publicUrl) + "/viewer#" + art.book.dir + "/" + art.apath
}

export function present(articles, { query, question, note, ambiguous, others, publicUrl, maxChars }) {
  const multi = articles.length > 1
  const header = []
  if (multi) header.push("Offline library: top " + articles.length + " matches for '" + query + "'.")
  if (question) header.push('Question: "' + question + '"')
  if (note) header.push(note)
  const footer = [
    "Answer from the text above only. Say this source confirms or says something only if the text states it explicitly; a fact missing from here is not evidence either way. If the text doesn't contain the answer, say the offline library doesn't cover that detail.",
  ]
  const budget = maxChars - header.join("\n").length - 700
  const blocks = []
  const sources = []
  let left = budget
  articles.forEach((art, j) => {
    const share = Math.floor(left / (articles.length - j))
    const r = renderArticle(art, query, question, share)
    left -= r.text.length + 8
    blocks.push(r.text)
    sources.push('"' + art.title + '" (' + art.book.title + ")" + (articleLink(publicUrl, art) ? " \u2014 " + articleLink(publicUrl, art) : ""))
  })
  if (multi) footer.push("These are the best matches, possibly from different books. Use the ones that actually answer the question and say which article you used. If none does, say the offline library doesn't cover it. Do not call kiwix_search again for this.")
  else footer.push("Do not call kiwix_search again for this.")
  if (ambiguous.length) footer.push("Note: '" + query + "' is ambiguous. Other meanings: " + ambiguous.slice(0, 6).join("; "))
  if (others.length && !multi) footer.push("Other possibly relevant articles: " + others.slice(0, 5).join("; "))
  footer.push("Sources: " + sources.join("; "))
  const text = header.join("\n") + "\n\n" + blocks.join("\n\n====================\n\n") + "\n\n" + footer.join("\n")
  return {
    text: text.trim(),
    articles: articles.map((a) => ({ title: a.title, book: { dir: a.book.dir, title: a.book.title }, apath: a.apath, link: articleLink(publicUrl, a) })),
  }
}

// ---------------------------------------------------------------------------------------------
// The lookup

/**
 * Why the library can't be used, for the model to pass on. On Umbrel, apps reach each other by
 * container name and the container's own port (Kiwix: 8080); the port in the browser's address
 * (e.g. umbrel.local:8096) is the host's and doesn't work between containers.
 */
export function setupError(base, detail) {
  let hint = ""
  try {
    const u = new URL(base)
    if (u.hostname.includes("_") && u.port && u.port !== "8080")
      hint = " " + u.hostname + " is an Umbrel container: other apps reach it on the container's own port, which is 8080 for the Kiwix app, not the " + u.port + " in your browser's address bar. The Kiwix URL should probably be http://" + u.hostname + ":8080."
  } catch {}
  return (
    "The offline library could not be reached at " + base + (detail ? " (" + detail + ")" : "") + "." + hint +
    " This is a setup problem, not a missing article: tell the user to check Settings \u2192 Internet & sandbox \u2192 Offline library" +
    (hint ? "" : ", and to add its host and port under Local services when fully offline mode is on") + ". Do not call the tool again."
  )
}

/** The library's books, or the reason there are none (nothing answered, or not a Kiwix catalog). */
async function openLibrary(get, base, timeout) {
  let answered = false
  try {
    const res = await fetchText(get, strip(base) + "/", timeout, 64 * 1024)
    answered = res.status > 0 && res.status !== 403 && res.status !== 502 && res.status !== 503
  } catch {}
  if (!answered) return { error: setupError(base, "nothing answered there") }
  const root = await resolveRoot(get, base, timeout)
  const books = await library(get, root, timeout).catch(() => [])
  if (!books.length) return { error: setupError(base, "something answered, but not with a Kiwix catalog of books") }
  return { root, books }
}

const noSource = (books, source) => {
  const name = SOURCES[source]?.name ?? source
  return (
    "The offline library has no " + name + " book" +
    (books.length ? " (it has: " + books.map((b) => b.title).slice(0, 8).join("; ") + ")" : "") +
    ". Tell the user to add " + name + " in the Kiwix app on their Umbrel. Do not call the tool again."
  )
}

export async function kiwixSearch({ base, publicUrl = "", query = "", question = "", source = DEFAULT_SOURCE, maxChars = 16000, get = proxiedGet, timeout = 20_000 } = {}) {
  if (!base) return { text: setupError("(no URL set)"), articles: [] }
  if (!SOURCES[source]) return { text: "Unknown source '" + source + "'. Sources: " + Object.keys(SOURCES).join(", ") + ".", articles: [] }
  const lib = await openLibrary(get, base, timeout)
  if (lib.error) return { text: lib.error, articles: [] }
  const { root, books } = lib
  const book = pickBook(books, source)
  if (!book) return { text: noSource(books, source), articles: [] }
  const [q0, qn0] = cleanInputs(query, question)
  const hintNote = ""
  const targets = [{ book, fit: 1 }]
  const cands = scoreCandidates(await gather(get, root, targets, q0, qn0, timeout), q0, qn0)
  const nMax = 3
  const articles = []
  const ambiguous = []
  const seen = new Set()
  let verdict
  for (const cand of cands) {
    if (articles.length >= (verdict ? nMax : 1)) break
    let art = cand.art
    if (!art) art = await fetchArticle(get, root, cand.book, cand.apath, cand.title, timeout).catch(() => undefined)
    if (!art) continue
    const key = art.book.dir + "|" + art.title.toLowerCase()
    if (seen.has(key) || seen.has(art.book.dir + "|" + art.apath)) continue
    seen.add(key)
    seen.add(art.book.dir + "|" + art.apath)
    if (art.disambig) {
      if (!ambiguous.length) ambiguous.push(...art.options)
      continue
    }
    art.cand = cand
    articles.push(art)
    if (!verdict) {
      verdict = judge(art, cand, q0, qn0)
      if (verdict.good) break
    }
  }
  if (!articles.length) {
    const options = ambiguous.length ? ambiguous : cands.slice(0, 8).map((c) => c.title)
    const text = "No " + SOURCES[source].name + " article found for '" + q0 + "'." +
      (options.length
        ? " Closest titles: " + options.slice(0, 8).join("; ") + ". Call kiwix_search again with query set to one of these exactly."
        : " Retry at most once, with query set to just the subject's name or its full name if it is an acronym. If that also fails, stop and tell the user offline " + SOURCES[source].name + " doesn't cover it.")
    return { text, articles: [] }
  }
  let note = hintNote
  if (verdict && !verdict.good) note += (articles.length > 1 ? "\nThe best match ('" + articles[0].title + "') was weak (" + verdict.reason + "), so the top " + articles.length + " matches are shown." : "\nWEAK MATCH: '" + articles[0].title + "' (" + verdict.reason + "); no other article matched.")
  const others = cands.filter((c) => !seen.has(c.book.dir + "|" + c.title.toLowerCase())).slice(0, 5).map((c) => c.title)
  return present(articles, { query: q0, question: qn0, note: note.trim(), ambiguous, others, publicUrl, maxChars })
}

function judge(art, cand, query, question) {
  const strongTitle = Boolean(cand.direct) || titleSim(query, art.title) >= 0.7 || acronymMatch(query, art.title)
  if (!strongTitle) return { good: false, reason: "its title doesn't closely match the query" }
  const words = art.text.split(/\s+/).length
  if (words < 150) return { good: false, reason: "it is only a " + words + "-word stub" }
  if (question) {
    const cov = coverage(chunk(art.text, art.title), question, art.title)
    if (cov.weak) return { good: false, reason: "no section contains most of: " + cov.words.join(", ") }
  }
  return { good: true, reason: "" }
}

/** The sources lookups can read, and the book each one uses. */
export async function kiwixList({ base, get = proxiedGet, timeout = 20_000 } = {}) {
  if (!base) return "No offline library is set up (Settings \u2192 Internet & sandbox \u2192 Offline library)."
  const lib = await openLibrary(get, base, timeout)
  if (lib.error) return lib.error
  const lines = ["Offline sources:"]
  for (const [id, s] of Object.entries(SOURCES)) {
    const b = pickBook(lib.books, id)
    lines.push("- " + id + ": " + s.name + " (" + s.covers + ")" + (b ? " \u2014 book " + b.dir + (b.count ? ", " + b.count + " articles" : "") : " \u2014 not in the library"))
  }
  return lines.join("\n")
}
