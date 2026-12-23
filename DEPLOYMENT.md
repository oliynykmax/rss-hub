# Production deployment

Use the existing destination account and Reader SQLite Durable Object, Quad9 timer Durable Object and Quad9 snapshot KV namespace. Do not create new data stores for routine upgrades.

1. Install the locked dependencies and run the check and test scripts.
2. Supply the account-scoped deployment token as `CLOUDFLARE_API_TOKEN`. Configure `RSS_PRODUCTION_ACCOUNT_ID` independently in the deployment automation and set `CLOUDFLARE_ACCOUNT_ID` to match it. Supply the existing Quad9 snapshot namespace as `RSS_QUAD9_KV_NAMESPACE_ID`.
3. Run `scripts/deploy-production.sh`. It refuses a mismatched account, does not publish Worker dev URLs/previews, and does not configure custom domains/routes. Existing Worker secrets remain in Cloudflare.

The production hostname is a proxied CNAME into the destination Pages ingress. Production Pages must have fail-open disabled and same-account `READER` and `QUAD9` service bindings. The host/path-restricted ingress is `ingress/_worker.js`. A routine Worker deployment does not change the Pages or DNS mappings.

The original DNS zone owns newsletter Email Routing. Its old Reader Worker is relay-only (`RSS_PAUSED=1`) and retains the old data for rollback; the new Reader must not have this flag set. Both use the same dedicated `MAIL_RELAY_SECRET` Worker secret, not a login password. The old worker delivers only to the fixed HTTPS ingestion endpoint; transient exceptions propagate to SMTP for retry. Do not redeploy the original Worker as part of routine production updates. The original Quad9 Worker only redirects its legacy dev URL and stops refreshing its old snapshot.

Never publish passwords, access tokens, relay secrets or private feed data to this repository. Persisted observability is disabled. Inspect the anonymous Quad9 `refresh-status-v1.json` KV metadata (last attempt, success and next alarm), or the Reader's authenticated feed refresh metadata and Durable Object alarm state, to verify scheduled refreshes without visitor logs. Verify canonical RSS XML, private web login, Google Reader authentication and representative read/star state after updates.
