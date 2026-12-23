#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
: "${CLOUDFLARE_ACCOUNT_ID:?Set the destination Cloudflare account explicitly}"
: "${RSS_PRODUCTION_ACCOUNT_ID:?Set the independently configured production account}"
: "${CLOUDFLARE_API_TOKEN:?Set a token scoped to the production account}"
: "${RSS_QUAD9_KV_NAMESPACE_ID:?Set the existing destination Quad9 snapshot namespace}"
[[ "$CLOUDFLARE_ACCOUNT_ID" == "$RSS_PRODUCTION_ACCOUNT_ID" ]] || { echo "Refusing deployment to a non-production account" >&2; exit 1; }
reader_config=$(mktemp -p . .production-reader.XXXXXX.json)
quad9_config=$(mktemp -p hosted/quad9 .production-quad9.XXXXXX.json)
trap 'rm -f "$reader_config" "$quad9_config"' EXIT
node - "$reader_config" "$quad9_config" <<'JS'
const fs=require('node:fs');
const [readerPath,quad9Path]=process.argv.slice(2);
const account=process.env.CLOUDFLARE_ACCOUNT_ID;
const reader=JSON.parse(fs.readFileSync('wrangler.jsonc'));
const quad9=JSON.parse(fs.readFileSync('hosted/quad9/wrangler.example.jsonc'));
for(const cfg of [reader,quad9]){
 cfg.account_id=account;
 cfg.workers_dev=false;
 cfg.preview_urls=false;
 delete cfg.routes;
 delete cfg.route;
}
quad9.vars.FEED_URL='https://rss.oliinyk.dev/hosted/quad9/feed.xml';
quad9.kv_namespaces[0].id=process.env.RSS_QUAD9_KV_NAMESPACE_ID;
fs.writeFileSync(readerPath,JSON.stringify(reader),{mode:0o600});
fs.writeFileSync(quad9Path,JSON.stringify(quad9),{mode:0o600});
JS
./node_modules/.bin/wrangler deploy --config "$reader_config"
./node_modules/.bin/wrangler deploy --config "$quad9_config"
