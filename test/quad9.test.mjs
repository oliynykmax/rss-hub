import assert from "node:assert/strict"
import { test } from "node:test"
import { readFile } from "node:fs/promises"
import { Miniflare } from "miniflare"

const origin = "https://rss.example.com"
const path = "/hosted/quad9/feed.xml"
const card = (slug, label, type) => `<main class="news"><article><header><time datetime="November 24, 2026"></time><span>${type}</span></header><h2>${label}</h2><a href="/news/${type}/${slug}/">Read</a></article></main>`

test("hosted Quad9 serves public RSS and leaves unrelated paths alone", async t => {
  const script = await readFile(new URL("../hosted/quad9/worker.mjs", import.meta.url), "utf8")
  const mf = new Miniflare({
    modules: [{ type: "ESModule", path: "worker.mjs", contents: script }],
    compatibilityDate: "2026-07-15",
    bindings: { FEED_URL: origin + path },
    kvNamespaces: ["SNAPSHOT"],
    durableObjects: { TIMER: { className: "FeedTimer", useSQLite: true } },
    outboundService: request => {
      const url = new URL(request.url)
      assert.equal(url.origin, "https://quad9.net")
      if (/^\/news\/(blog|press)\//.test(url.pathname)) {
        const html = '<nav>Site navigation</nav><main class="news"><a class="backlink" href="/news/">Back to news</a><header>Published</header><h1>Duplicate headline</h1><figure class="content-image"><img src="cover.png" onerror="badImage()"><figcaption>Cover caption</figcaption></figure><p>Real <strong>article text</strong> with <a href="/news/">source link</a>.</p><figure><img src="/news/blog/first/chart.png" alt="Traffic chart" width="800" onload="badImage()"><figcaption>Chart caption</figcaption></figure><img src="https://tracker.invalid/pixel.png"><img src="pixel.png" width="1"><img src="javascript:badImage()"><script>doNotInclude()</script></main><footer>Site footer</footer>'
        return new Response(html, { headers: { "content-type": "text/html" } })
      }
      const html = url.pathname === "/news/"
        ? card("first", "News &amp; notes", "blog")
        : card("second", "Press release", "press")
      return new Response(html, { headers: { "content-type": "text/html" } })
    },
  })
  t.after(() => mf.dispose())
  const response = await mf.dispatchFetch(origin + path)
  assert.equal(response.status, 200, await response.clone().text())
  assert.match(response.headers.get("content-type"), /^application\/rss\+xml/)
  const body = await response.text()
  assert.ok(body.includes(`href="${origin + path}" rel="self"`))
  assert.ok(body.includes("<title>News &amp; notes</title>"))
  assert.ok(body.includes("<content:encoded>"))
  assert.ok(body.includes("<image><url>https://quad9.net/icons/"))
  assert.ok(body.includes("Real &lt;strong&gt;article text"))
  assert.ok(!body.includes("Original article"))
  assert.ok(!body.includes("By Quad9."))
  assert.equal((body.match(/<dc:creator>Quad9<\/dc:creator>/g) ?? []).length, 2)
  assert.ok(body.includes("<creativeCommons:license>https://creativecommons.org/licenses/by-nc-sa/4.0/</creativeCommons:license>"))
  assert.ok(body.includes("<dc:rights>HTML adapted for RSS;"))
  assert.ok(body.includes("<link>https://quad9.net/news/blog/first/</link>"))
  assert.ok(body.includes("https://quad9.net/news/"))
  assert.ok(body.includes("https://quad9.net/news/blog/first/cover.png"))
  assert.ok(body.includes("https://quad9.net/news/blog/first/chart.png"))
  assert.ok(body.includes("Traffic chart"))
  assert.ok(body.includes("Cover caption"))
  assert.ok(body.includes("Chart caption"))
  assert.ok(!body.includes("tracker.invalid"))
  assert.ok(!body.includes("badImage"))
  assert.ok(!body.includes("onload="))
  assert.ok(!body.includes("pixel.png"))
  assert.ok(!body.includes("width=&quot;800"))
  for (const noise of ["Site navigation", "Back to news", "Duplicate headline", "Site footer", "doNotInclude"]) assert.ok(!body.includes(noise), noise)
  assert.equal((body.match(/<item>/g) ?? []).length, 2)
  assert.equal(await (await mf.dispatchFetch(origin + "/feed.xml")).text(), body)
  const favicon = await mf.dispatchFetch(origin + "/favicon.ico", { redirect: "manual" })
  assert.equal(favicon.status, 302)
  assert.match(favicon.headers.get("location"), /^https:\/\/quad9\.net\/icons\//)
  assert.equal((await mf.dispatchFetch(origin + "/api/web/feeds")).status, 404)
})
