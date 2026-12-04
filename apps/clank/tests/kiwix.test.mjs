// Unit and end-to-end tests for the offline library (server/kiwix.mjs):
//   node --test apps/clank/tests/kiwix.test.mjs
import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import {
  kiwixSearch,
  kiwixList,
  titleSim,
  acronymMatch,
  cleanInputs,
  tokens,
  htmlToText,
  parseCatalog,
  parseSearchFeed,
  pickBook,
  SOURCES,
  setupError,
  scoreCandidates,
  chunk,
  coverage,
  select,
} from "../server/kiwix.mjs"

// A get that skips the proxy, for a Kiwix on 127.0.0.1 (what proxiedGet does for real).
const getter = (url) =>
  new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        let body = ""
        res.setEncoding("utf8")
        res.on("data", (c) => (body += c))
        res.on("end", () => resolve({ status: res.statusCode, body, headers: res.headers }))
      })
      .on("error", reject)
  })

const CATALOG =
  '<?xml version="1.0" encoding="UTF-8"?>\n<feed xmlns="http://www.w3.org/2005/Atom">\n' +
  '<entry><title>Wikipedia</title><name>wikipedia_en_all_maxi_2024-01</name><summary>All of Wikipedia</summary>' +
  '<articleCount>7000000</articleCount><link type="text/html" href="/content/wikipedia_en_all_maxi_2024-01"/></entry>\n' +
  '<entry><title>Bitcoin wiki</title><name>bitcoin_en_all_nopic_2021-03</name><summary>Bitcoin protocol and community wiki</summary>' +
  '<link type="text/html" href="/content/bitcoin_en_all_nopic_2021-03"/></entry>\n</feed>'

const ARTICLE =
  "<html><body><h1>Lightning Network</h1>" +
  "<p>Lightning is a layer-2 payment protocol built on top of Bitcoin. It moves payments off the main chain " +
  "through payment channels, which are opened, updated and closed on chain. Routing nodes forward payments " +
  "between channels without ever taking custody of the funds, and onion routing hides the path from each hop.</p>" +
  "<h2>Design</h2><p>Two parties open a channel by funding a multisig output. Each payment is a new commitment " +
  "transaction, signed by both, so updates are cheap and settle instantly off chain. The protocol uses a " +
  "distributed hash time-locked contract to make a multi-hop payment atomic: every hop either completes or the " +
  "whole route unwinds, so no party is exposed to a counterparty that stops responding halfway through.</p>" +
  "<p>Channels are announced to a gossip network, which nodes use to find routes. Watchtowers can watch a " +
  "channel for attempts to cheat with an old commitment transaction, and a breach remedy gives the honest party " +
  "the whole channel balance as a penalty.</p>" +
  "<h2>History</h2><p>The white paper was published in December 2015; the first mainnet implementation " +
  "followed in 2018. Since then the protocol has added multi-part payments, splicing, and taproot channels, " +
  "each of which changed how wallets open and manage channels without changing the base layer rules.</p>" +
  "</body></html>"

function fakeKiwix() {
  const articles = {
    "/content/wikipedia_en_all_maxi_2024-01/A/Lightning_Network": ARTICLE,
    "/content/bitcoin_en_all_nopic_2021-03/A/Lightning_Network": ARTICLE,
  }
  const search =
    '<rss xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/"><channel>' +
    '<item><title>Lightning Network</title><link>http://x/content/wikipedia_en_all_maxi_2024-01/A/Lightning_Network</link>' +
    "<description>Layer-2 payment protocol</description></item></channel></rss>"
  return http.createServer((req, res) => {
    const u = new URL(req.url, "http://x")
    if (u.pathname === "/") {
      res.writeHead(302, { location: "/viewer" })
      return res.end()
    }
    if (u.pathname === "/catalog/v2/entries") {
      res.setHeader("content-type", "application/atom+xml")
      return res.end(CATALOG)
    }
    if (u.pathname === "/catalog/search") {
      res.statusCode = 404
      return res.end("no")
    }
    if (u.pathname === "/search") {
      res.setHeader("content-type", "application/rss+xml")
      const pattern = (u.searchParams.get("pattern") ?? "").toLowerCase()
      return res.end(pattern.includes("lightning") ? search : "<rss><channel></channel></rss>")
    }
    if (u.pathname === "/suggest") {
      res.setHeader("content-type", "application/json")
      return res.end('{"suggestions":[]}')
    }
    if (articles[u.pathname]) {
      res.setHeader("content-type", "text/html; charset=utf-8")
      return res.end(articles[u.pathname])
    }
    res.statusCode = 404
    res.end("not found")
  })
}

test("kiwix: tokens, title similarity and acronyms", () => {
  assert.deepEqual(tokens("Bitcoin Improvement Proposals"), ["bitcoin", "improvement", "proposal"])
  assert.equal(titleSim("lightning network", "Lightning Network"), 1)
  assert.equal(titleSim("bitcoin", "Bitcoin (disambiguation)"), 0.9)
  assert.ok(titleSim("nova scotia", "Nova Scotia") > 0.9)
  assert.ok(acronymMatch("BIPs", "Bitcoin Improvement Proposals"))
  assert.ok(acronymMatch("LN", "Lightning Network"))
  assert.ok(!acronymMatch("XYZ", "Lightning Network"))
})

test("kiwix: inputs are cleaned into a title and a question", () => {
  assert.deepEqual(cleanInputs("Wikipedia: Lightning Network article", ""), ["Lightning Network", ""])
  const [title, question] = cleanInputs("When was the Toronto Stock Exchange founded?", "")
  assert.equal(question, "When was the Toronto Stock Exchange founded?")
  assert.equal(title, "Toronto Stock Exchange")
  assert.equal(cleanInputs("lightning network facts", "how does it work")[0], "lightning network")
})

test("kiwix: the catalog and search feeds parse", () => {
  const books = parseCatalog(CATALOG)
  assert.deepEqual(books.map((b) => b.dir), ["wikipedia_en_all_maxi_2024-01", "bitcoin_en_all_nopic_2021-03"])
  assert.equal(books[0].count, "7000000")
  assert.ok(books[1].toks.has("bitcoin"))
  const feed =
    "<rss><channel><item><title>Lightning Network</title>" +
    "<link>http://h/content/bitcoin_en_all_nopic_2021-03/A/Lightning_Network</link>" +
    "<description>Payment &amp; channels</description></item></channel></rss>"
  assert.deepEqual(parseSearchFeed(feed), [
    {
      title: "Lightning Network",
      link: "http://h/content/bitcoin_en_all_nopic_2021-03/A/Lightning_Network",
      snippet: "Payment & channels",
    },
  ])
})

test("kiwix: HTML becomes headings, paragraphs and tables", () => {
  const text = htmlToText(
    "<html><body><h1>Foo</h1><p>First &amp; second.</p><h2>Design</h2><p>It works.</p>" +
      "<table><tr><th>Key</th><th>Value</th></tr><tr><td>A</td><td>1</td></tr></table>" +
      "<script>x()</script></body></html>",
  )
  assert.match(text, /\u0001SEC\u00012\|Design/)
  assert.match(text, /First & second\./)
  assert.match(text, /Key: Value/)
  assert.doesNotMatch(text, /x\(\)/)
})

test("kiwix: the wikipedia source picks one book: English, whole, with pictures, newest", () => {
  const entry = (dir, title) => `<entry><title>${title}</title><name>${dir}</name><link href="/content/${dir}"/></entry>`
  const books = parseCatalog(
    "<feed>" +
      entry("bitcoin_en_all_nopic_2021-03", "Bitcoin wiki") +
      entry("wikipedia_fr_all_maxi_2025-01", "Wikipédia") +
      entry("wikipedia_en_all_nopic_2025-01", "Wikipedia") +
      entry("wikipedia_en_all_maxi_2023-06", "Wikipedia") +
      entry("wikipedia_en_all_maxi_2024-01", "Wikipedia") +
      entry("wikipedia_en_medicine_maxi_2024-05", "Wikipedia medicine") +
      "</feed>",
  )
  assert.equal(pickBook(books).dir, "wikipedia_en_all_maxi_2024-01")
  assert.equal(pickBook(books.filter((b) => !b.dir.startsWith("wikipedia"))), undefined)
  assert.equal(pickBook(books, "nope"), undefined)
  assert.deepEqual(Object.keys(SOURCES), ["wikipedia"])
})

test("kiwix: 'What is X?' on an article with a list section (an infobox) doesn't crash", () => {
  const html =
    "<h1>Canada</h1><p>Canada is a country in North America.</p>" +
    "<h2>Key facts</h2><ul><li>Capital: Ottawa</li><li>Largest city: Toronto</li><li>Languages: English, French</li>" +
    "<li>Government: Federal parliamentary monarchy</li><li>Area: 9,984,670 km2</li></ul>" +
    "<h2>Geography</h2><p>Canada covers much of the northern part of North America, from the Atlantic to the Pacific.</p>"
  const sel = select(chunk(htmlToText(html), "Canada"), "What is Canada? Canada", "Canada")
  assert.ok(sel.picked.length >= 1)
})

test("kiwix: setup errors name the likely fix", () => {
  assert.match(setupError("http://kiwix_web_1:8096", "nothing answered there"), /container's own port, which is 8080 .* not the 8096 .* http:\/\/kiwix_web_1:8080/)
  assert.doesNotMatch(setupError("http://kiwix_web_1:8080", "x"), /8096/)
  assert.match(setupError("http://192.168.1.5:8096", "x"), /Local services/)
})

test("kiwix: candidates rank a direct title above a fuzzy hit", () => {
  const book = { dir: "wikipedia", name: "wikipedia", title: "Wikipedia", key: "wikipedia", toks: new Set() }
  const cands = scoreCandidates(
    [
      { book, title: "Bitcoin Improvement Proposals", apath: "A/Bitcoin_Improvement_Proposals", snippet: "", fit: 1, direct: true },
      { book, title: "Bitcoin Improvement Proposal 1", apath: "A/BIP1", snippet: "", fit: 1 },
    ],
    "Bitcoin Improvement Proposals",
    "How are BIPs numbered?",
  )
  assert.equal(cands[0].title, "Bitcoin Improvement Proposals")
})

test("kiwix: coverage spots an article that never answers the question", () => {
  const chunks = chunk(htmlToText("<h1>X</h1><p>Intro.</p><h2>Design</h2><p>Payment channels settle off-chain.</p>"), "X")
  assert.equal(coverage(chunks, "How does the payment channel settle?", "X").weak, false)
  assert.equal(coverage(chunks, "What is the price in Canada?", "X").weak, true)
})

test("kiwix: sections are picked by the question", () => {
  const chunks = chunk(
    htmlToText(
      "<h1>X</h1><p>An introduction to the subject.</p><h2>Design</h2><p>The mechanism works by routing payments " +
        "through channels between peers.</p><h2>History</h2><p>It was proposed in 2015 and shipped in 2018.</p>",
    ),
    "X",
  )
  const sel = select(chunks, "how does it work", "X")
  assert.ok(sel.picked.length >= 1)
  assert.ok(sel.picked.some(([s]) => s.name.includes("Design")))
})

test("kiwix: end to end, the best article is read and answered from", async () => {
  const server = fakeKiwix()
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  const base = "http://127.0.0.1:" + server.address().port
  try {
    const r = await kiwixSearch({ base, get: getter, query: "Lightning Network", question: "How does it work?" })
    assert.match(r.text, /^# Lightning Network/m)
    assert.match(r.text, /layer-2 payment protocol/)
    assert.match(r.text, /Design/)
    assert.ok(r.articles.length >= 1)
    assert.ok(r.articles.every((a) => a.book.dir === "wikipedia_en_all_maxi_2024-01"), "only the Wikipedia book is read")
    assert.match(r.text, /Sources: /)
    const list = await kiwixList({ base, get: getter })
    assert.match(list, /wikipedia: Wikipedia .*book wikipedia_en_all_maxi_2024-01/)
    assert.doesNotMatch(list, /bitcoin/)
  } finally {
    server.close()
  }
})

test("kiwix: other books are never read, and a library without Wikipedia says so", async () => {
  const seen = []
  const server = fakeKiwix()
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  const base = "http://127.0.0.1:" + server.address().port
  const spy = (url, opts) => (seen.push(url), getter(url, opts))
  try {
    await kiwixSearch({ base, get: spy, query: "Lightning Network", question: "How does it work?" })
    assert.ok(seen.length > 2)
    assert.ok(!seen.some((u) => u.includes("bitcoin")), "the Bitcoin wiki book was touched")
    const noWiki = (url, opts) =>
      url.includes("/catalog/v2/entries")
        ? Promise.resolve({ status: 200, headers: {}, body: '<feed><entry><title>Bitcoin wiki</title><name>bitcoin</name><link href="/content/bitcoin"/></entry></feed>' })
        : getter(url, opts)
    const r = await kiwixSearch({ base, get: noWiki, query: "Canada" })
    assert.match(r.text, /^The offline library has no Wikipedia book \(it has: Bitcoin wiki\)/)
  } finally {
    server.close()
  }
})

test("kiwix: nothing listening at the URL is a setup error with the port hint", async () => {
  const refuse = () => Promise.reject(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }))
  const r = await kiwixSearch({ base: "http://kiwix_web_1:8096", get: refuse, query: "Canada" })
  assert.match(r.text, /^The offline library could not be reached at http:\/\/kiwix_web_1:8096 \(nothing answered there\)/)
  assert.match(r.text, /http:\/\/kiwix_web_1:8080/)
  const proxyDenied = () => Promise.resolve({ status: 403, headers: {}, body: "denied" })
  assert.match((await kiwixSearch({ base: "http://kiwix_web_1:8080", get: proxyDenied, query: "Canada" })).text, /nothing answered there/)
})

test("kiwix: a weak match says so, and nothing found says that too", async () => {
  const server = fakeKiwix()
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  const base = "http://127.0.0.1:" + server.address().port
  try {
    const weak = await kiwixSearch({ base, get: getter, query: "Lightning Network", question: "What is the price in Canada today?" })
    // One book now, so no second article from another book: it says the match is weak.
    assert.match(weak.text, /WEAK MATCH: 'Lightning Network' \(no section contains most of: price, canada\)/)
    const none = await kiwixSearch({ base, get: getter, query: "Nonexistent Thing" })
    assert.match(none.text, /^No Wikipedia article found for 'Nonexistent Thing'/)
  } finally {
    server.close()
  }
})

test("kiwix: a small context budget trims the article and says what was left out", async () => {
  const server = fakeKiwix()
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  const base = "http://127.0.0.1:" + server.address().port
  try {
    const r = await kiwixSearch({ base, get: getter, query: "Lightning Network", question: "How does it work?", maxChars: 1200 })
    assert.match(r.text, /Article is .* too long to show whole/)
  } finally {
    server.close()
  }
})
