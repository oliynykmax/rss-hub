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
  assert.equal((body.match(/<item>/g) ?? []).length, 2)
  assert.equal(await (await mf.dispatchFetch(origin + "/feed.xml")).text(), body)
  assert.equal((await mf.dispatchFetch(origin + "/api/web/feeds")).status, 404)
})
