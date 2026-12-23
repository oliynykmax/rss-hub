import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { execFileSync } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { test } from "node:test"

test("legacy relay sends exact newsletter to fixed authenticated endpoint and retries transient failure", async t => {
  const temp = await mkdtemp(join(tmpdir(), "rss-relay-test-"))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const bundle = join(temp, "relay.mjs")
  execFileSync("bun", ["build", "src/relay.ts", "--target=node", "--format=esm", "--outfile", bundle])
  const { relayNewsletter } = await import(pathToFileURL(bundle).href)
  const secret = randomBytes(32).toString("hex")
  const sender = "fixture@example.invalid"
  const raw = new TextEncoder().encode("synthetic mail\r\n")
  let calls = 0
  const send = status => async (url, options) => {
    calls++
    assert.equal(url, "https://rss.oliinyk.dev/internal/newsletter-delivery")
    assert.equal(options.method, "POST")
    assert.equal(options.redirect, "error")
    assert.equal(options.headers.authorization, "Bearer " + secret)
    assert.equal(decodeURIComponent(options.headers["x-rss-envelope-from"]), sender)
    assert.deepEqual(options.body, raw)
    return new Response(null, { status })
  }
  await relayNewsletter(sender, raw, secret, send(204))
  await assert.rejects(relayNewsletter(sender, raw, secret, send(503)), /temporarily unavailable/)
  await assert.rejects(relayNewsletter(sender, raw, undefined, send(204)), /not configured/)
  assert.equal(calls, 2)
})
