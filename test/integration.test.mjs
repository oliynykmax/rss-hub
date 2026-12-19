import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { execFileSync } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { test } from "node:test"
import { createFetchMock, Miniflare } from "miniflare"

const origin = "https://reader.testing"
const apiBase = "/api/greader.php/"
const readerBase = apiBase + "reader/api/0/"
const username = "fixture-user"
const webPassword = randomBytes(18).toString("hex")
const capyPassword = randomBytes(18).toString("hex")
const itemPrefix = "tag:google.com,2005:reader/item/"
const statePrefix = "user/-/state/com.google/"
const itemTag = id => itemPrefix + BigInt(id).toString(16).padStart(16, "0")
const httpDate = "Wed, 01 Jul 2026 12:00:00 GMT"
const expectedPublished = Date.parse(httpDate) / 1000

const hostile = `<p onclick="oops()">Article body <a href="/news">link</a>
  <a href="javascript:alert(1)">unsafe link</a><img src="https://tracking.example.org/pixel">
  <script>bad()</script><svg><a href="/trap">hidden</a></svg>
  <xmp><img src="https://tracking.example.org/raw"></xmp></p>`

function entry(guid, title, body = "<p>A story.</p>") {
  return `<item><guid>${guid}</guid><title>${title}</title><link>https://publisher.example.org/${guid}</link>
    <pubDate>${httpDate}</pubDate><description><![CDATA[${body}]]></description></item>`
}

const rss = (title, items) => `<?xml version="1.0"?><rss version="2.0"><channel>
  <title>${title}</title><link>https://publisher.example.org/</link>${items.join("")}</channel></rss>`

const atom = `<?xml version="1.0"?>
<feed xmlns="http://www.w3.org/2005/Atom" xml:base="https://atom.example.org/">
  <title>Atom feed</title><link href="/site"/>
  ${Array.from({ length: 125 }, (_, i) => `<entry><id>urn:atom:${i}</id><title>Atom article ${i}</title>
    <link href="/${i}"/><published>2026-07-01T12:00:00Z</published><author><name>Example author</name></author>
    <content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p>Atom <strong>content</strong>.</p></div></content>
  </entry>`).join("")}</feed>`

async function until(get, condition) {
  for (let attempt = 0; attempt < 75; attempt++) {
    const value = await get()
    if (condition(value)) return value
    await delay(80)
  }
  assert.fail("The expected refresh result did not arrive.")
}

test("Capy and the web reader share SQLite feed and article state", { timeout: 35_000 }, async t => {
  const temp = await mkdtemp(join(tmpdir(), "rss-worker-test-"))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const bundle = join(temp, "worker.mjs")
  execFileSync("bun", ["build", "src/index.ts", "--target=browser", "--format=esm",
    "--external=cloudflare:workers", "--outfile", bundle])

  const fetchMock = createFetchMock()
  fetchMock.disableNetConnect()
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("fixture image")])
  const publisher = fetchMock.get("https://publisher.example.org")
  publisher.intercept({ path: "/feed", method: "GET" }).reply(200, rss("Example RSS", [
    entry("first", "First article", hostile),
    entry("second", "Second article"),
    entry("third", "Third article"),
  ]), { headers: { etag: '"first"', "last-modified": httpDate } })
  publisher.intercept({ path: "/", method: "GET" }).reply(200, `<!doctype html><head>
    <link rel="icon" sizes="32x32" href="/small.png">
    <link rel="mask-icon" href="/mask.svg">
    <link rel="apple-touch-icon" href="/touch.png"></head><body>Example</body>`)
  publisher.intercept({ path: "/touch.png", method: "GET" }).reply(200, "<html>hotlink page</html>", { headers: { "content-type": "image/png" } })
  publisher.intercept({ path: "/small.png", method: "GET" }).reply(200, png, { headers: { "content-type": "image/png" } })
  fetchMock.get("https://atom.example.org").intercept({ path: "/feed" }).reply(200, atom)

  const mf = new Miniflare({
    modules: [{ type: "ESModule", path: "worker.mjs", contents: await readFile(bundle, "utf8") }],
    compatibilityDate: "2026-07-15",
    unsafeTriggerHandlers: true,
    outboundService: request => fetch(request.url, {
      method: request.method, headers: Object.fromEntries(request.headers), dispatcher: fetchMock, redirect: "manual",
    }),
    bindings: {
      RSS_USER: username,
      WEB_PASSWORD: webPassword,
      CAPY_API_PASSWORD: capyPassword,
      STARTER_FEEDS: ["https://publisher.example.org/feed", "https://atom.example.org/feed"],
    },
    durableObjects: { READERS: { className: "Reader", useSQLite: true } },
    assets: { directory: "public", binding: "ASSETS", routerConfig: { invoke_user_worker_ahead_of_assets: true, has_user_worker: true } },
  })
  t.after(() => mf.dispose())

  const dispatch = (path, init) => mf.dispatchFetch(origin + path, init)
  const login = password => dispatch(apiBase + "accounts/ClientLogin", {
    method: "POST",
    body: new URLSearchParams({ Email: username, Passwd: password }),
  })
  const nativeForm = password => dispatch("/login", {
    method: "POST", redirect: "manual", headers: { origin },
    body: new URLSearchParams({ username, password }),
  })

  const unauthenticated = await dispatch("/api/web/feeds")
  assert.equal(unauthenticated.status, 401, await unauthenticated.text())
  assert.equal((await dispatch(readerBase + "subscription/list")).status, 401)
  assert.equal((await dispatch("/", { redirect: "manual" })).headers.get("location"), "/login")
  assert.equal((await dispatch("/index.html", { redirect: "manual" })).status, 404)
  assert.equal((await login(webPassword)).status, 401)
  assert.equal((await nativeForm(capyPassword)).status, 401)
  const capyLogin = await login(capyPassword)
  assert.equal(capyLogin.status, 200)
  const loginText = await capyLogin.text()
  const auth = /^Auth=(.+)$/m.exec(loginText)[1]
  assert.match(auth, /^fixture-user\/[a-f0-9]+$/)
  assert.match(loginText, /^LSID=null$/m)
  const browserLogin = await nativeForm(webPassword)
  assert.equal(browserLogin.status, 303)
  const setCookie = browserLogin.headers.get("set-cookie")
  assert.match(setCookie, /HttpOnly; Secure; SameSite=Strict/)
  const cookie = setCookie.split(";")[0]
  const home = await dispatch("/", { headers: { cookie } })
  assert.equal(home.status, 200)
  assert.match(home.headers.get("content-security-policy"), /default-src 'none'/)
  assert.match(await home.text(), /id="reader-toolbar"/)
  assert.equal((await dispatch(readerBase + "subscription/list", { headers: { cookie } })).status, 401)
  assert.equal((await dispatch("/api/web/feeds", { headers: { authorization: `GoogleLogin auth=${auth}` } })).status, 401)
  assert.equal((await dispatch("/api/web/refresh", { method: "POST", headers: { cookie, origin: "https://other.invalid" } })).status, 403)

  const gHeaders = { authorization: `GoogleLogin auth=${auth}` }
  const gGet = path => dispatch(readerBase + path, { headers: gHeaders })
  const token = await (await gGet("token")).text()
  assert.equal(token.length, 57)
  const gPost = (path, data, proof = token) => dispatch(readerBase + path, {
    method: "POST", headers: gHeaders, body: new URLSearchParams([["T", proof], ...data]),
  })
  const web = (path, data) => dispatch("/api/web/" + path, data === undefined ? { headers: { cookie } } : {
    method: "POST", headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify(data),
  })
  const webJson = async path => {
    const response = await web(path)
    assert.equal(response.status, 200)
    return response.json()
  }
  const readingList = statePrefix + "reading-list"
  const ids = async parameters => {
    const response = await gGet("stream/items/ids?" + new URLSearchParams({ s: readingList, n: "10000", output: "json", ...parameters }))
    assert.equal(response.status, 200)
    return response.json()
  }

  const subscriptions = await (await gGet("subscription/list?output=json")).json()
  const rssSub = subscriptions.subscriptions.find(feed => feed.url === "https://publisher.example.org/feed")
  const atomSub = subscriptions.subscriptions.find(feed => feed.url === "https://atom.example.org/feed")
  assert.deepEqual(rssSub.categories, [{ id: "user/-/label/Uncategorized", label: "Uncategorized" }])
  assert.equal(rssSub.iconUrl, null)
  const withIcons = await until(() => gGet("subscription/list?output=json").then(response => response.json()),
    value => value.subscriptions.some(feed => feed.url === rssSub.url && feed.iconUrl))
  assert.match(withIcons.subscriptions.find(feed => feed.url === rssSub.url).iconUrl, /^https:\/\/reader\.testing\/icons\/[0-9a-f]{32}$/)
  assert.equal(withIcons.subscriptions.find(feed => feed.url === atomSub.url).iconUrl, null)
  const icon = await dispatch(new URL(withIcons.subscriptions.find(feed => feed.url === rssSub.url).iconUrl).pathname)
  assert.equal(icon.status, 200)
  assert.equal(icon.headers.get("content-type"), "image/png")
  assert.match(icon.headers.get("cache-control"), /max-age=86400/)
  assert.equal(icon.headers.get("x-content-type-options"), "nosniff")
  assert.deepEqual(Buffer.from(await icon.arrayBuffer()), png)
  assert.equal((await dispatch("/icons/" + "0".repeat(32))).status, 404)
  assert.equal((await dispatch("/icons/shortcut")).status, 404)
  assert.equal((await dispatch("/icons/" + "0".repeat(32), { method: "POST" })).status, 404)
  await until(() => webJson("feeds"), value => value.feeds.every(feed => feed.checkedAt && !feed.error))
  const rssFeed = Number(rssSub.id.slice(5))
  const initial = (await webJson("items?feed=" + rssFeed)).items
  const [first, second] = ["First article", "Second article"].map(title => initial.find(item => item.title === title))
  const one = await ids({ n: "1", s: rssSub.id })
  assert.equal(one.itemRefs.length, 1)
  assert.equal(typeof one.continuation, "string")
  const remaining = await ids({ c: one.continuation, s: rssSub.id })
  assert.equal(remaining.itemRefs.length, 2)
  assert.ok(remaining.itemRefs.every(ref => ref.id !== one.itemRefs[0].id))
  const excludedByTimestamp = await ids({ s: rssSub.id, ot: String(Math.floor(Date.now() / 1000) + 60) })
  assert.deepEqual(excludedByTimestamp.itemRefs, [])

  const gContents = async itemIds => {
    const response = await gPost("stream/items/contents?output=json", itemIds.map(id => ["i", itemTag(id)]))
    assert.equal(response.status, 200)
    return (await response.json()).items
  }
  const [wire, wireSecond] = await gContents([String(first.id), String(second.id)])
  assert.equal(wire.id, itemTag(first.id))
  assert.equal(wireSecond.id, itemTag(second.id))
  assert.equal(wire.published, expectedPublished)
  assert.match(wire.timestampUsec, /^\d{16}$/)
  assert.match(wire.crawlTimeMsec, /^\d{13}$/)
  assert.equal(wire.origin.streamId, rssSub.id)
  assert.equal(wire.canonical[0].href, "https://publisher.example.org/first")
  assert.match(wire.content.content, /href="https:\/\/publisher.example.org\/news"/)
  assert.doesNotMatch(wire.content.content, /<(?:script|img|svg)\b|onclick=|javascript:/)
  assert.match(wire.summary.content, /Article body/)
  const atomIDs = await ids({ s: atomSub.id, n: "1" })
  const [atomItem] = await gContents([atomIDs.itemRefs[0].id])
  assert.match(atomItem.content.content, /Atom <strong>content<\/strong>/)
  assert.equal(atomItem.author, "Example author")

  const invalidToken = await gPost("edit-tag", [["i", String(first.id)], ["a", statePrefix + "read"]], "expired")
  assert.equal(invalidToken.status, 401)
  assert.equal(invalidToken.headers.get("X-Reader-Google-Bad-Token"), "true")
  const readBoth = await gPost("edit-tag?output=json", [
    ["i", itemTag(first.id)], ["i", String(second.id)], ["a", statePrefix + "read"],
  ])
  assert.equal(await readBoth.text(), "OK")
  assert.equal((await webJson(`items/${first.id}`)).read, 1)
  assert.equal((await webJson(`items/${second.id}`)).read, 1)
  assert.deepEqual((await ids({ s: rssSub.id, xt: statePrefix + "read" })).itemRefs, [{ id: String(initial.find(item => item.title === "Third article").id) }])
  assert.equal((await web(`items/${first.id}`, { field: "starred", value: true })).status, 200)
  assert.equal((await web(`items/${first.id}`, { field: "read", value: false })).status, 200)
  const starredIDs = await ids({ s: statePrefix + "starred" })
  assert.deepEqual(starredIDs.itemRefs, [{ id: String(first.id) }])
  const [changed] = await gContents([first.id])
  assert.ok(changed.categories.includes(statePrefix + "starred"))
  assert.ok(!changed.categories.includes(statePrefix + "read"))

  publisher.intercept({ path: "/feed", headers: { "if-none-match": '"first"', "if-modified-since": httpDate } }).reply(304)
  fetchMock.get("https://atom.example.org").intercept({ path: "/feed" }).reply(200, atom)
  const previous = new Map((await webJson("feeds")).feeds.map(feed => [feed.id, feed.checkedAt]))
  assert.equal((await web("refresh", {})).status, 202)
  await until(() => webJson("feeds"), value => value.feeds.some(feed => feed.id === rssFeed && feed.checkedAt > previous.get(feed.id) && !feed.error))
  assert.equal((await webJson(`items/${first.id}`)).starred, 1)
  await until(() => webJson("feeds"), value => value.feeds.every(feed => feed.checkedAt > previous.get(feed.id) && !feed.error))

  publisher.intercept({ path: "/feed", headers: { "if-none-match": '"first"', "if-modified-since": httpDate } }).reply(200, rss("Example RSS", [
    entry("first", "First article updated", "<p>Updated content.</p>"),
    entry("fourth", "Fourth article"),
  ]), { headers: { etag: '"second"' } })
  fetchMock.get("https://atom.example.org").intercept({ path: "/feed" }).reply(200, atom)
  assert.equal((await web("refresh", {})).status, 202)
  const refreshed = await until(() => webJson(`items/${first.id}`), item => item.title === "First article updated")
  assert.equal(refreshed.id, first.id)
  assert.equal(refreshed.read, 0)
  assert.equal(refreshed.starred, 1)
  assert.equal((await webJson(`items/${second.id}`)).read, 1)
  const rssIds = await ids({ s: rssSub.id })
  assert.equal(rssIds.itemRefs.length, 4)

  publisher.intercept({ path: "/redirect" }).reply(302, "", { headers: { location: "https://127.0.0.1/feed" } })
  const rejected = await (await gPost("subscription/quickadd", [["quickadd", "https://publisher.example.org/redirect"]])).json()
  assert.equal(rejected.numResults, 0)
  assert.match(rejected.error, /redirect was rejected/)
  publisher.intercept({ path: "/oversize" }).reply(200, "x".repeat(10 * 1024 * 1024 + 1))
  const oversized = await web("feeds", { url: "https://publisher.example.org/oversize" })
  assert.equal(oversized.status, 422)
  assert.match((await oversized.json()).error, /larger than 10 MiB/)
  publisher.intercept({ path: "/extra" }).reply(200, rss("Extra articles",
    Array.from({ length: 125 }, (_, i) => entry(`extra-${i}`, `Extra article ${i}`))))
  const added = await (await gPost("subscription/quickadd", [["quickadd", "https://publisher.example.org/extra"]])).json()
  assert.equal(added.numResults, 1)
  assert.equal(added.query, "https://publisher.example.org/extra")
  assert.equal(added.streamName, "Extra articles")
  const edited = await gPost("subscription/edit", [
    ["s", added.streamId], ["ac", "edit"], ["t", "Renamed feed"], ["a", "user/-/label/Work"],
  ])
  assert.equal(await edited.text(), "OK")
  const tags = await (await gGet("tag/list?output=json")).json()
  assert.deepEqual(tags.tags.find(tag => tag.id === "user/-/label/Work"), { id: "user/-/label/Work", type: "folder" })
  assert.ok((await webJson("feeds")).feeds.some(feed => feed.title === "Renamed feed"))

  const firstPage = await ids({})
  assert.equal(firstPage.itemRefs.length, 250)
  assert.equal(typeof firstPage.continuation, "string")
  const secondPage = await ids({ c: firstPage.continuation })
  assert.equal(secondPage.itemRefs.length, 4)
  assert.equal(secondPage.continuation, null)
  assert.equal(new Set([...firstPage.itemRefs, ...secondPage.itemRefs].map(ref => ref.id)).size, 254)
  assert.equal((await gContents(firstPage.itemRefs.map(ref => ref.id))).length, 250)

  const removed = await gPost("subscription/edit", [["s", added.streamId], ["ac", "unsubscribe"]])
  assert.equal(await removed.text(), "OK")
  assert.ok(!(await webJson("feeds")).feeds.some(feed => feed.title === "Renamed feed"))
  await until(() => fetchMock.pendingInterceptors(), pending => pending.length === 0)
  assert.ok((await webJson("feeds")).feeds.every(feed => !feed.error))
  fetchMock.assertNoPendingInterceptors()

  const mailHtml = (url, heading) => `<!doctype html><html><head><link rel="canonical" href="${url}"></head>
    <body><h1>${heading}</h1><p onclick="nope()">Mailed full text.</p></body></html>`
  const mail = (html, from = "news@publisher.example.org", subject = "Paid subscribers only") => [
    `From: Example Newsletter <${from}>`, "To: fixture-1@recipient.example.org", "Subject: " + subject,
    "Date: Wed, 01 Jul 2026 12:00:00 GMT", "Message-ID: <mailed@publisher.example.org>", "MIME-Version: 1.0",
    'Content-Type: multipart/alternative; boundary="bound"', "", "--bound", "Content-Type: text/plain; charset=utf-8", "",
    "Plain version", "--bound", "Content-Type: text/html; charset=utf-8", "Content-Transfer-Encoding: base64", "",
    Buffer.from(html).toString("base64"), "--bound--", "",
  ].join("\r\n")
  const sendMail = (raw, from) => mf.dispatchFetch(origin + "/cdn-cgi/handler/email?" + new URLSearchParams({ from, to: "fixture-1@recipient.example.org" }),
    { method: "POST", body: raw })
  const itemCount = async () => (await ids({ n: "10000" })).itemRefs.length

  const before = await itemCount()
  const delivered = await sendMail(mail(mailHtml("https://publisher.example.org/paid-post", "Paid post")), "news@publisher.example.org")
  assert.equal(delivered.status, 200)
  await until(itemCount, count => count === before + 1)
  const paidIDs = await ids({ s: rssSub.id })
  const paidID = Number(paidIDs.itemRefs[0].id)
  const paid = await webJson(`items/${paidID}`)
  assert.equal(paid.title, "Paid subscribers only")
  assert.equal(paid.url, "https://publisher.example.org/paid-post")
  assert.equal(paid.published, expectedPublished)
  assert.match(paid.html, /<h1>Paid post<\/h1>/)
  assert.doesNotMatch(paid.html, /onclick/)
  await sendMail(mail(mailHtml("https://spam.example.org/post", "Spam"), "bot@spam.example.org"), "bot@spam.example.org")
  assert.equal(await itemCount(), before + 1)
  const redirect = slug => "https://substack.com/redirect/2/" + Buffer.from(JSON.stringify({ e: `https://publisher.example.org/${slug}?utm_source=email` })).toString("base64url")
  const signedRedirect = slug => redirect(slug).replace(/(\/redirect\/2\/[^.?]+)(\?.*)?$/, "$1.FI8CBBtCWEKC9oxE6FGo1Dv07kAu6LWd47ckminz94s")
  const substackMail = (slug, heading) => `<!doctype html><html><body><a href="${signedRedirect(slug)}">View in browser</a>
    <blockquote class="gmail_quote"><table width="720" role="presentation"><tbody><tr><td>
    <div class="post typography"><div class="body markup"><h2>${heading}</h2><p>Mailed full text.</p><p>${"Deep body material. ".repeat(90)}Final paragraph marker.</p><blockquote>A real quote.</blockquote>
    <figure><img class="wide-image" src="https://substackcdn.com/image/fetch/w_1100/https%3A%2F%2Fsubstack-post-media.s3.amazonaws.com%2Fpublic%2Fimages%2F12345678-1234-1234-1234-123456789abc_1200x800.png" alt="Data chart" onerror="evil()"><figcaption>Chart caption.</figcaption></figure>
    <img src="https://eotrx.substackcdn.com/o/p.gif?token=private" width="1"><img src="https://substackcdn.com/image/fetch/w_1100/https%3A%2F%2Ftracker.example.org%2Fpixel.png">
    <table><tr><th>Month</th><th>Count</th></tr><tr><td>June</td><td>12</td></tr></table>
    </div></div></td></tr></tbody></table></blockquote><a href="https://outside.example.org/ref">Outside newsletter wrapper</a></body></html>`
  await sendMail(mail(substackMail("paid-deep-dive", "Deep dive"), "pragmaticengineer@substack.com"), "pragmaticengineer@substack.com")
  await until(itemCount, count => count === before + 2)
  const deepDive = await webJson(`items/${Number((await ids({ s: rssSub.id })).itemRefs[0].id)}`)
  assert.equal(deepDive.url, "https://publisher.example.org/paid-deep-dive")
  assert.match(deepDive.html, /<h2>Deep dive<\/h2>/)
  const [capyDeepDive] = await gContents([deepDive.id])
  assert.equal(capyDeepDive.content.content, deepDive.html)
  assert.equal(capyDeepDive.summary.content, deepDive.html)
  assert.match(capyDeepDive.summary.content, /Final paragraph marker/)
  assert.match(deepDive.html, /<img[^>]+src="https:\/\/substack-post-media\.s3\.amazonaws\.com\/public\/images\//)
  assert.match(deepDive.html, /alt="Data chart"/)
  assert.match(deepDive.html, /Chart caption/)
  assert.doesNotMatch(deepDive.html, /Outside newsletter wrapper|token=private|tracker\.example|onerror=/)
  assert.equal((deepDive.html.match(/<table>/g) ?? []).length, 1)
  assert.doesNotMatch(deepDive.html, /<(?:table|blockquote)>(?:(?!<\/(?:table|blockquote)>)[\s\S])*Mailed full text/)
  assert.match(deepDive.html, /<blockquote>A real quote.<\/blockquote>/)
  assert.match(deepDive.html, /<th>Month<\/th>/)
  await sendMail(mail(substackMail("paid-deep-dive", "Deep dive again"), "pragmaticengineer@substack.com", "Fwd: RE: Deep dive again"), "pragmaticengineer@substack.com")
  assert.equal(await itemCount(), before + 2)
  assert.equal((await webJson(`items/${Number((await ids({ s: rssSub.id })).itemRefs[0].id)}`)).title, "Deep dive again")
  await sendMail(mail(mailHtml("https://publisher.example.org/first", "First by mail")), "fixture-reader@recipient.example.org")
  assert.equal(await itemCount(), before + 2)
  const mailedFirst = await webJson(`items/${first.id}`)
  assert.match(mailedFirst.html, /<h1>First by mail<\/h1>/)

  publisher.intercept({ path: "/feed", headers: { "if-none-match": '"second"' } }).reply(200, rss("Example RSS", [
    entry("first", "First article from feed", "<p>Feed content again.</p>"),
    entry("fourth", "Fourth article"),
    entry("teaser", "Teaser only", "<p>A preview.</p><p> <a href='https://publisher.example.org/teaser?utm=rss'>\n Read more </a>\n</p>"),
    entry("paid-post", "Paid post preview", "<p><a href='https://publisher.example.org/paid-post'>Read more</a></p>"),
  ]), { headers: { etag: '"third"' } })
  const beforeRefresh = new Map((await webJson("feeds")).feeds.map(feed => [feed.id, feed.checkedAt]))
  assert.equal((await web("refresh", {})).status, 202)
  await until(() => webJson("feeds"), value => value.feeds.some(feed => feed.id === rssFeed && feed.checkedAt > beforeRefresh.get(feed.id) && !feed.error))
  assert.match((await webJson(`items/${first.id}`)).html, /First by mail/)
  const feedItems = await gContents((await ids({ s: rssSub.id })).itemRefs.map(ref => ref.id))
  const feedTitles = feedItems.map(item => item.title)
  assert.ok(feedTitles.includes("Fourth article"))
  assert.ok(!feedTitles.some(title => /Teaser only|Paid post preview/.test(title)))
  await until(() => fetchMock.pendingInterceptors(), pending => pending.length === 0)
  fetchMock.assertNoPendingInterceptors()
  // A hosted feed can also be subscribed through the synced Google Reader API.
  const hosted = "https://rss.fixture.org/hosted/quad9/feed.xml"
  const articleURL = "https://quad9.net/news/blog/quad9-service-deactivation-in-france/"
  const cover = articleURL + "french-announcement-image.png"
  const chart = articleURL + "chart.png"
  fetchMock.get("https://rss.fixture.org").intercept({ path: "/hosted/quad9/feed.xml" }).reply(200,
    `<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel>
    <title>Quad9 News</title><link>https://quad9.net/news/</link>
    <image><url>https://quad9.net/icons/quad9.png</url></image>
    <item><title>Quad9 report</title><link>${articleURL}</link><guid>${articleURL}</guid>
    <content:encoded><![CDATA[<figure><img src="${cover}" alt="Cover" onerror="evil()"></figure>
    <p>Full article in the reader.</p><img src="${chart}" alt="Data chart"><p>Original references.</p>
    <img src="https://tracker.example.org/pixel.png"><img width="1" src="${articleURL}pixel.png">
    <img src="${chart}?token=tracking"><img src="https://quad9.net/other/pixel.png">]]></content:encoded></item>
    </channel></rss>`)
  fetchMock.get("https://quad9.net").intercept({ path: "/icons/quad9.png" }).reply(200, png, { headers: { "content-type": "image/png" } })
  const q9 = await (await gPost("subscription/quickadd", [["quickadd", hosted]])).json()
  assert.equal(q9.numResults, 1)
  const q9Sub = await until(() => gGet("subscription/list?output=json").then(response => response.json()), value => value.subscriptions.some(feed => feed.id === q9.streamId && feed.iconUrl))
  const q9Icon = await dispatch(new URL(q9Sub.subscriptions.find(feed => feed.id === q9.streamId).iconUrl).pathname)
  assert.equal(q9Icon.status, 200)
  assert.equal(q9Icon.headers.get("content-type"), "image/png")
  assert.deepEqual(Buffer.from(await q9Icon.arrayBuffer()), png)
  const [q9item] = await gContents((await ids({ s: q9.streamId })).itemRefs.map(x => x.id))
  assert.equal(q9item.summary.content, q9item.content.content)
  assert.ok(q9item.summary.content.includes(cover))
  assert.ok(q9item.summary.content.includes(chart))
  assert.match(q9item.summary.content, /alt="Data chart"/)
  assert.match(q9item.summary.content, /Original references/)
  assert.doesNotMatch(q9item.summary.content, /evil|tracker\.example|pixel\.png|token=tracking|Back to Blog|HTML adapted for RSS/)

  // Media RSS fields (YouTube/Numberphile) must survive the same API used by Capy.
  const yt = "https://www.youtube.com/feeds/videos.xml?channel_id=UCoxcjq-8xIDTYp3uz647V5A"
  const video = "https://www.youtube.com/watch?v=Q-vcYjBlAR0"
  const thumb = "https://i2.ytimg.com/vi/Q-vcYjBlAR0/hqdefault.jpg"
  fetchMock.get("https://www.youtube.com").intercept({ path: "/feeds/videos.xml?channel_id=UCoxcjq-8xIDTYp3uz647V5A" }).reply(200,
    `<feed xmlns="http://www.w3.org/2005/Atom" xmlns:m="http://search.yahoo.com/mrss/">
    <title>Video fixture</title><link rel="alternate" href="https://www.youtube.com/channel/UCoxcjq-8xIDTYp3uz647V5A"/>
    <author><name>Channel author</name></author>
    <entry><id>yt:video:Q-vcYjBlAR0</id><title>Video</title><link rel="alternate" href="${video}"/>
    <published>2026-07-01T12:00:00Z</published><m:group>
    <m:thumbnail url="${thumb}" width="480" height="360"/>
    <m:thumbnail url="https://i2.ytimg.com/vi/OTHERID0000/hqdefault.jpg" width="480" height="360"/>
    <m:thumbnail url="https://tracker.example.org/pixel.png" width="1" height="1"/>
    <m:content type="application/x-shockwave-flash" url="https://www.youtube.com/v/Q-vcYjBlAR0"/>
    <m:description>Video description &amp; escaped &lt;script&gt;bad&lt;/script&gt;</m:description>
    </m:group></entry><entry><id>yt:video:mOwEPoZfSpA</id><title>Short</title>
    <link rel="alternate" href="https://www.youtube.com/shorts/mOwEPoZfSpA"/>
    <m:group><m:thumbnail url="https://i2.ytimg.com/vi/mOwEPoZfSpA/hqdefault.jpg" width="480" height="360"/>
    <m:description>Short description</m:description></m:group></entry></feed>`)
  const avatarURL = "https://yt3.googleusercontent.com/ytc/AvatarFixture=s96-c-k-c0x00ffffff-no-rj"
  fetchMock.get("https://www.youtube.com").intercept({ path: "/channel/UCoxcjq-8xIDTYp3uz647V5A" }).reply(200,
    `<html><head><link rel="icon" href="/generic.png"><meta property="og:url" content="https://www.youtube.com/channel/UCoxcjq-8xIDTYp3uz647V5A">
    <!-- ${"x".repeat(300000)} --><meta property="og:image" content="https://yt3.googleusercontent.com/ytc/AvatarFixture=s900-c-k-c0x00ffffff-no-rj"></head></html>`)
  fetchMock.get("https://yt3.googleusercontent.com").intercept({ path: new URL(avatarURL).pathname }).reply(200, png)
  const y = await (await gPost("subscription/quickadd", [["quickadd", yt]])).json()
  assert.equal(y.numResults, 1)
  const ySub = await until(() => gGet("subscription/list?output=json").then(response => response.json()),
    value => value.subscriptions.some(feed => feed.id === y.streamId && feed.iconUrl))
  const yIcon = await dispatch(new URL(ySub.subscriptions.find(feed => feed.id === y.streamId).iconUrl).pathname)
  assert.equal(yIcon.status, 200)
  assert.deepEqual(Buffer.from(await yIcon.arrayBuffer()), png)
  const youtubeItems = await gContents((await ids({ s: y.streamId })).itemRefs.map(x => x.id))
  const yitem = youtubeItems.find(i => i.title === "Video")
  assert.ok(youtubeItems.find(i => i.title === "Short").summary.content.includes("https://i2.ytimg.com/vi/mOwEPoZfSpA/hqdefault.jpg"))
  assert.equal(yitem.author, "Channel author")
  assert.equal(yitem.canonical[0].href, video)
  assert.match(yitem.summary.content, /Video description &amp; escaped &lt;script&gt;/)
  assert.ok(yitem.summary.content.includes(thumb))
  assert.equal(yitem.summary.content, yitem.content.content)
  assert.doesNotMatch(yitem.summary.content, /OTHERID0000|tracker\.example|<script>|shockwave/)
  // RSS 2.0 enclosures and permalink GUID fallback, with empty content:encoded.
  const podcast = "https://podcast.example.org/feed"
  const audio = "https://cdn.example.org/episode.mp3"
  fetchMock.get("https://podcast.example.org").intercept({ path: "/feed" }).reply(200,
    `<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel>
    <title>Podcast</title><link>https://podcast.example.org/</link><item><title>Episode</title>
    <guid isPermaLink="true">https://podcast.example.org/episode</guid>
    <content:encoded></content:encoded><description>Episode description</description>
    <enclosure url="${audio}" type="audio/mpeg" length="12345"/>
    <enclosure url="javascript:bad()" type="audio/mpeg"/>
    </item></channel></rss>`)
  const p = await (await gPost("subscription/quickadd", [["quickadd", podcast]])).json()
  assert.equal(p.numResults, 1)
  const [episode] = await gContents((await ids({ s: p.streamId })).itemRefs.map(x => x.id))
  assert.equal(episode.canonical[0].href, "https://podcast.example.org/episode")
  assert.match(episode.summary.content, /Episode description/)
  assert.deepEqual(episode.enclosure, [{ href: audio, type: "audio/mpeg", length: 12345 }])
  assert.ok(episode.summary.content.includes(audio))
  assert.doesNotMatch(episode.summary.content, /javascript:/)

})
