/** Loopback-only real Reader fixture for Android E2E; never uses production credentials. */
import { Miniflare } from "miniflare"
import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../../", import.meta.url))
const port = Number(process.argv[2] ?? 18765)
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error("Invalid fixture port")
const feed = "https://quad9-news-rss.olejnikmax.workers.dev/feed.xml"
const response = await fetch(feed, { headers: { "User-Agent": "Quad9NewsRSS/1.0" }, signal: AbortSignal.timeout(30_000) })
if (!response.ok || !response.headers.get("content-type")?.includes("xml")) throw Error("Public fixture unavailable")
const xml = await response.text()
if (xml.length > 2_000_000) throw Error("Public fixture too large")
const iconUrl = xml.match(/<image><url>(https:\/\/quad9\.net\/icons\/[^<]+\.png)<\/url>/)?.[1]
if (!iconUrl) throw Error("Public fixture has no Quad9 icon")
const iconResponse = await fetch(iconUrl, { signal: AbortSignal.timeout(15_000) })
const icon = await iconResponse.arrayBuffer()
if (!iconResponse.ok || iconResponse.headers.get("content-type") !== "image/png" || icon.byteLength > 64 * 1024) throw Error("Public fixture icon unavailable")

const temp = await mkdtemp(join(tmpdir(), "rss-synced-quad9-"))
const username = "fixture-reader"
const password = "fixture-" + randomBytes(12).toString("hex")
let mf
try {
  const bundle = join(temp, "reader.mjs")
  execFileSync("bun", ["build", "src/index.ts", "--target=browser", "--format=esm",
    "--external=cloudflare:workers", "--outfile", bundle], { cwd: root })
  mf = new Miniflare({
    modules: [{ type: "ESModule", path: "reader.mjs", contents: await readFile(bundle, "utf8") }],
    compatibilityDate: "2026-07-15", host: "127.0.0.1", port,
    bindings: { RSS_USER: username, WEB_PASSWORD: randomBytes(18).toString("hex"), CAPY_API_PASSWORD: password,
      STARTER_FEEDS: [feed] },
    durableObjects: { READERS: { className: "Reader", useSQLite: true } },
    assets: { directory: join(root, "public"), binding: "ASSETS",
      routerConfig: { invoke_user_worker_ahead_of_assets: true, has_user_worker: true } },
    outboundService: request => request.url === feed
      ? new Response(xml, { headers: { "content-type": "application/rss+xml" } })
      : request.url === iconUrl ? new Response(icon.slice(0), { headers: { "content-type": "image/png" } })
      : new Response("No fixture asset", { status: 404 }),
  })
  await mf.ready
  console.log("Emulator Reader server:", "http://10.0.2.2:" + port + "/api/greader.php")
  console.log("Temporary fixture username:", username)
  console.log("Temporary fixture password:", password)
  await new Promise(resolve => {
    process.once("SIGINT", resolve)
    process.once("SIGTERM", resolve)
  })
} finally {
  if (mf) await mf.dispose()
  await rm(temp, { recursive: true, force: true })
}
