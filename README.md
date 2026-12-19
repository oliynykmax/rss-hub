# Private RSS Reader

Read the same subscriptions on the web and in Capy Reader. Both clients use one SQLite Durable Object per configured username, so read and star changes appear in the other client when it refreshes.

## Set up the Worker

1. Install Bun and Node.js 22 or later. Run `bun install --frozen-lockfile`.
2. In [wrangler.jsonc](wrangler.jsonc), set the Worker name and `RSS_USER` before the first deployment. The default name is `private-rss-reader` and the default username is `reader`. Keep the username after deployment to keep using its existing Durable Object.
3. Deploy with `bunx wrangler deploy`. The configuration uses Workers Static Assets and a SQLite Durable Object, both available on Cloudflare Free. Signing in and opening the reader starts the background refresh timer.
4. Set two distinct, randomly generated passwords using `bunx wrangler secret put WEB_PASSWORD` and `bunx wrangler secret put CAPY_API_PASSWORD`.
5. Sign in with the configured `RSS_USER` and web password. Add public feeds in the reader, or set `STARTER_FEEDS` in the configuration before first use.

## Connect Capy Reader

Add a **FreshRSS** account. Enter the Worker origin as the server URL, `RSS_USER` as the username, and the password stored in `CAPY_API_PASSWORD` as the API password. Capy adds the `/api/greader.php/` path. Refresh in Capy to pull changes from the web. Reload the web reader or return to its browser tab to pull changes from Capy.

## Feed limits

- Subscribe to as many as 16 public HTTPS RSS or Atom URLs. Each refresh reads up to 10 MiB and processes the first 150 entries. The web reader displays feed errors in **Manage feeds**.
- The reader’s Durable Object schedules its next alarm for the earliest due feed or icon. Successful feed checks are scheduled again after 30 minutes; failures back off. Each alarm processes at most one feed with an eight-second fetch timeout and conditional requests using ETag and Last-Modified.
- A complete refresh drops the stored article body for read articles that are at least 120 days old and have left the source feed. Starred, unread, and labeled articles are kept. Archived GUIDs retain their original article IDs and state for later reappearance.
- The reader removes scripts, images, embeds, and other active feed HTML. Open **Read original** to view the publisher’s page.

## Develop locally

Run `bun run check` for TypeScript and `bun run test` for integration tests on Cloudflare’s local runtime with fixture feeds.

To try the web UI locally, generate throwaway values and pass them to
Wrangler:

```sh
export RSS_LOCAL_WEB="$(openssl rand -hex 18)"
export RSS_LOCAL_CAPY="$(openssl rand -hex 18)"
bun run dev --var "WEB_PASSWORD:$RSS_LOCAL_WEB" --var "CAPY_API_PASSWORD:$RSS_LOCAL_CAPY"
```

Sign in on localhost as the configured `RSS_USER` with the value of
`RSS_LOCAL_WEB`. Never reuse a production password in a development profile.

## Optional: host a Quad9 news feed

The separate Worker in `hosted/quad9/` publishes an unofficial RSS 2.0 feed of
Quad9's English-language blog and press posts. It stores the most recent good
snapshot in Workers KV and refreshes it with a Durable Object alarm every six
hours, without using a Cron Trigger. Entries include the original link,
Quad9’s official feed icon, and cleaned article HTML with attribution under
Quad9’s CC BY-NC-SA 4.0 license. When body extraction fails, the feed falls
back to the publisher’s summary when available.
This Worker does not subscribe the private reader to anything.

1. Copy `hosted/quad9/wrangler.example.jsonc` to `hosted/quad9/wrangler.jsonc`.
2. Create a KV namespace for this Worker and enter its ID in the copied config.
   Set `FEED_URL` to the public URL you plan to use.
3. Deploy separately with `bunx wrangler deploy --config hosted/quad9/wrangler.jsonc`.
4. For a shared hostname, leave its existing Custom Domain assigned to the reader
   and add a Workers Route `rss.example.com/hosted/quad9/*` pointing **only**
   to the Quad9 Worker. Then subscribe to
   `https://rss.example.com/hosted/quad9/feed.xml` in your chosen client.
   Alternatively point your client at `/feed.xml` on the Quad9 Worker's
   `workers.dev` hostname and set `FEED_URL` accordingly.

Clients such as Read You discover favicons at the feed hostname, rather than
reading RSS’s channel image. The dedicated Worker serves `/favicon.ico` for
that case without needing to replace the private reader’s favicon.

The first successful request seeds the feed and starts the alarm. If Quad9 is
unavailable, the worker continues serving its last successful snapshot.

The Quad9 Worker disables invocation logs and traces. It logs only the result
of its scheduled refresh, not visitor requests or headers.
