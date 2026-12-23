export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.hostname !== "rss.oliinyk.dev") return new Response("Not found", {status:404});
    const p=url.pathname;
    if (p.startsWith("/hosted/quad9/")) return env.QUAD9.fetch(request);
    if (["/","/login","/logout","/reader.js","/reader.css","/icon.svg","/internal/newsletter-delivery"].includes(p) ||
        /^\/icons\/[0-9a-f]{32}$/.test(p) || p.startsWith("/api/web/") || p.startsWith("/api/greader.php/"))
      return env.READER.fetch(request);
    return new Response("Not found", {status:404});
  }
}
