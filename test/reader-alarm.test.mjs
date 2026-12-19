import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { test } from "node:test"
import { Miniflare } from "miniflare"

const feedUrl = "https://feed.example.org/rss"
const xml = '<rss version="2.0"><channel><title>Fixture</title><link>https://feed.example.org/</link><item><title>One</title><guid>1</guid><link>https://feed.example.org/1</link></item></channel></rss>'

test("the Reader alarm refreshes without cron or reader traffic and arms the next check", { timeout: 20_000 }, async t => {
  const temp = await mkdtemp(join(tmpdir(), "reader-alarm-test-"))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const entry = join(temp, "entry.ts")
  const built = join(temp, "worker.mjs")
  await writeFile(entry, `
    import { Reader } from ${JSON.stringify(resolve("src/reader.ts"))}
    export class AlarmFixture extends Reader {
      async inspect() {
        const row = this.ctx.storage.sql.exec("SELECT due_at, checked_at FROM feeds LIMIT 1").toArray()[0];
        return { row, alarm: await this.ctx.storage.getAlarm() };
      }
    }
    export default { fetch: () => new Response("fixture") }
  `)
  execFileSync("bun", ["build", entry, "--target=browser", "--format=esm", "--external=cloudflare:workers", "--outfile", built])

  const fetches = []
  const mf = new Miniflare({
    modules: [{ type: "ESModule", path: "worker.mjs", contents: await readFile(built, "utf8") }],
    compatibilityDate: "2026-07-15",
    durableObjects: { READERS: { className: "AlarmFixture", useSQLite: true } },
    bindings: { STARTER_FEEDS: [feedUrl] },
    outboundService: request => {
      fetches.push(request.url)
      return request.url === feedUrl
        ? new Response(xml, { headers: { "content-type": "application/rss+xml" } })
        : new Response("Not found", { status: 404 })
    },
  })
  t.after(() => mf.dispose())
  const ns = await mf.getDurableObjectNamespace("READERS")
  const reader = ns.get(ns.idFromName("fixture"))
  const first = await reader.schedule()
  assert.ok(first > Date.now(), "initial alarm is scheduled")
  let state
  for (let i = 0; i < 100; i++) {
    await delay(75)
    state = await reader.inspect()
    if (state.row.checked_at !== null && state.alarm > first + 60_000) break
  }
  assert.equal(fetches.filter(url => url === feedUrl).length, 1)
  assert.equal(state.row.due_at - state.row.checked_at, 1_800)
  assert.equal(state.alarm, state.row.due_at * 1_000)
  assert.equal(await reader.schedule(), state.alarm, "another wake doesn't delay the next alarm")
})
