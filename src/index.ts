import { boundedText, encodeHex, escapeHtml, hexHash, HttpError, plain } from "./http"
import { type Env, Reader } from "./reader"
import { MAX_RAW_BYTES } from "./mail"
import { relayNewsletter } from "./relay"

export { Reader }

const googleBase = "/api/greader.php/"
const webBase = "/api/web/"
const sessionCookie = "__Host-rss"
const sessionLifetime = 60 * 60 * 24 * 14
const encoder = new TextEncoder()
const assets = new Set(["/reader.js", "/reader.css", "/icon.svg"])

function configured(env: Env) {
  return typeof env.RSS_USER === "string" && /^[a-zA-Z0-9._-]{1,64}$/.test(env.RSS_USER) &&
    typeof env.WEB_PASSWORD === "string" && env.WEB_PASSWORD.length > 0 &&
    typeof env.CAPY_API_PASSWORD === "string" && env.CAPY_API_PASSWORD.length > 0 &&
    env.WEB_PASSWORD !== env.CAPY_API_PASSWORD
}

async function equal(left: string, right: string) {
  const [a, b] = await Promise.all([hexHash(left), hexHash(right)])
  return crypto.subtle.timingSafeEqual(encoder.encode(a), encoder.encode(b))
}

async function signature(secret: string, purpose: string, user: string, payload = "") {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const bytes = await crypto.subtle.sign("HMAC", key, encoder.encode(JSON.stringify([purpose, user, payload])))
  return encodeHex(new Uint8Array(bytes))
}

function cookie(value: string, age: number) {
  return `${sessionCookie}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${age}`
}

function redirect(location: string, cookieHeader?: string) {
  const headers = new Headers({ location })
  if (cookieHeader) headers.set("set-cookie", cookieHeader)
  return new Response(null, { status: 303, headers })
}

function sameOrigin(request: Request, url: URL) {
  return request.headers.get("origin") === url.origin
}

async function browserAuth(request: Request, env: Env) {
  const session = request.headers.get("cookie")?.split(/;\s*/u)
    .find(value => value.startsWith(sessionCookie + "="))?.slice(sessionCookie.length + 1)
  if (!session) return false
  const match = /^(\d{10})\.([0-9a-f]{32})\.([0-9a-f]{64})$/.exec(session)
  if (!match || Number(match[1]) <= Math.floor(Date.now() / 1000)) return false
  return equal(match[3], await signature(env.WEB_PASSWORD, "session", env.RSS_USER, `${match[1]}.${match[2]}`))
}

function loginPage(error = "", status = 200) {
  return new Response(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Sign in · RSS Reader</title>
  <link rel="icon" href="/icon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="/reader.css">
</head>
<body class="login">
  <main>
    <h1>RSS Reader</h1>
    <form method="post" action="/login">
      ${error ? `<p class="form-error" role="alert">${escapeHtml(error)}</p>` : ""}
      <label>Username <input name="username" autocomplete="username" required></label>
      <label>Password <input name="password" type="password" autocomplete="current-password" required></label>
      <button type="submit">Sign in</button>
    </form>
  </main>
</body>
</html>`, { status, headers: { "content-type": "text/html; charset=utf-8" } })
}

async function webLogin(request: Request, url: URL, env: Env) {
  if (request.method === "GET") return (await browserAuth(request, env)) ? redirect("/") : loginPage()
  if (request.method !== "POST") return plain("Method not allowed", 405)
  if (!sameOrigin(request, url)) return plain("Forbidden", 403)
  const form = await urlEncoded(request, 8_192)
  if (form.get("username") !== env.RSS_USER || !await equal(form.get("password") ?? "", env.WEB_PASSWORD)) {
    return loginPage("The username or password is incorrect.", 401)
  }
  const expiry = Math.floor(Date.now() / 1000) + sessionLifetime
  const nonce = encodeHex(crypto.getRandomValues(new Uint8Array(16)))
  const payload = `${expiry}.${nonce}`
  const proof = await signature(env.WEB_PASSWORD, "session", env.RSS_USER, payload)
  return redirect("/", cookie(`${payload}.${proof}`, sessionLifetime))
}

async function urlEncoded(request: Request, limit: number) {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/x-www-form-urlencoded") {
    throw new HttpError(415, "Expected URL-encoded form data.")
  }
  return new URLSearchParams(await boundedText(request, limit))
}

function toReader(env: Env, method: string, path: string, body?: string, origin?: string) {
  const headers = origin ? { "x-reader-origin": origin } : undefined
  return env.READERS.getByName(env.RSS_USER).fetch(new Request(`https://reader.internal${path}`, { method, body, headers }))
}

async function googleApi(request: Request, url: URL, env: Env) {
  const login = url.pathname === googleBase + "accounts/ClientLogin"
  if (login) {
    if (request.method !== "POST") return plain("Method not allowed", 405)
    const form = await urlEncoded(request, 8_192)
    if (form.get("Email") !== env.RSS_USER || !await equal(form.get("Passwd") ?? "", env.CAPY_API_PASSWORD)) {
      return plain("Error=BadAuthentication\n", 401)
    }
  }
  const auth = `${env.RSS_USER}/${await signature(env.CAPY_API_PASSWORD, "google-login", env.RSS_USER)}`
  if (login) return plain(`SID=${auth}\nLSID=null\nAuth=${auth}\n`)
  const header = /^GoogleLogin +auth=([^\s]+)$/i.exec(request.headers.get("authorization") ?? "")
  if (!header || !await equal(header[1], auth)) return plain("Unauthorized", 401)
  const api = googleBase + "reader/api/0/"
  if (!url.pathname.startsWith(api)) return plain("Not found", 404)
  const route = url.pathname.slice(api.length)
  if (route === "token" && request.method === "GET") {
    return plain((await signature(env.CAPY_API_PASSWORD, "post-token", env.RSS_USER)).slice(0, 57))
  }
  if (request.method === "GET") return toReader(env, "GET", "/google/" + route + url.search, undefined, url.origin)
  if (request.method !== "POST") return plain("Method not allowed", 405)
  const form = await urlEncoded(request, 256 * 1024)
  const proof = (await signature(env.CAPY_API_PASSWORD, "post-token", env.RSS_USER)).slice(0, 57)
  if (!await equal(form.get("T") ?? "", proof)) {
    return plain("Invalid token", 401, { "X-Reader-Google-Bad-Token": "true" })
  }
  form.delete("T")
  return toReader(env, "POST", "/google/" + route + url.search, form.toString())
}

async function routeRequest(request: Request, env: Env) {
  const url = new URL(request.url)
  if (assets.has(url.pathname) && ["GET", "HEAD"].includes(request.method)) return env.ASSETS.fetch(request)
  if (!configured(env)) return plain("Reader is not configured.", 503)
  if (url.pathname === "/internal/newsletter-delivery") {
    if (request.method !== "POST" || !env.MAIL_RELAY_SECRET || !await equal(request.headers.get("authorization") ?? "", "Bearer " + env.MAIL_RELAY_SECRET)) return plain("Not found", 404)
    const from = decodeURIComponent(request.headers.get("x-rss-envelope-from") ?? "")
    const length = Number(request.headers.get("content-length"))
    if (!from || !Number.isFinite(length) || length < 1 || length > MAX_RAW_BYTES) return plain("Invalid message", 400)
    const raw = await request.arrayBuffer()
    if (raw.byteLength !== length || raw.byteLength > MAX_RAW_BYTES) return plain("Invalid message", 400)
    await env.READERS.getByName(env.RSS_USER).receiveMail(from, raw)
    return new Response(null, { status: 204 })
  }
  if (url.pathname.startsWith(googleBase)) return googleApi(request, url, env)
  if (request.method === "GET" && /^\/icons\/[0-9a-f]{32}$/.test(url.pathname)) return toReader(env, "GET", url.pathname)
  if (url.pathname === "/login") return webLogin(request, url, env)
  if (url.pathname === "/logout" && request.method === "POST") {
    return sameOrigin(request, url) ? redirect("/login", cookie("", 0)) : plain("Forbidden", 403)
  }
  const webApi = url.pathname.startsWith(webBase)
  const home = url.pathname === "/" && ["GET", "HEAD"].includes(request.method)
  if (!webApi && !home) return plain("Not found", 404)
  if (!await browserAuth(request, env)) return webApi ? plain("Unauthorized", 401) : redirect("/login")
  if (home) return env.ASSETS.fetch(request)
  const path = "/web/" + url.pathname.slice(webBase.length) + url.search
  if (request.method === "GET") return toReader(env, "GET", path)
  if (request.method !== "POST") return plain("Method not allowed", 405)
  if (!sameOrigin(request, url)) return plain("Forbidden", 403)
  if (url.pathname === webBase + "refresh") return toReader(env, "POST", path)
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return plain("Expected JSON.", 415)
  }
  return toReader(env, "POST", path, await boundedText(request, 8_192))
}

function withSecurity(response: Response) {
  const headers = new Headers(response.headers)
  if (!headers.has("cache-control")) headers.set("cache-control", "no-store")
  headers.set("content-security-policy",
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' https://substack-post-media.s3.amazonaws.com https://quad9.net https://i.ytimg.com https://i1.ytimg.com https://i2.ytimg.com https://i3.ytimg.com https://i4.ytimg.com; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'")
  headers.set("referrer-policy", "same-origin")
  headers.set("x-content-type-options", "nosniff")
  return new Response(response.body, { status: response.status, headers })
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (env.RSS_PAUSED === "1") {
      const url = new URL(request.url)
      if (url.hostname === "rss.oliinyk.dev") return plain("RSS migration in progress", 503)
      url.hostname = "rss.oliinyk.dev"
      return Response.redirect(url.toString(), 307)
    }
    try {
      return withSecurity(await routeRequest(request, env))
    } catch (error) {
      if (!(error instanceof HttpError)) throw error
      return withSecurity(plain(error.message, error.status))
    }
  },
  scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext) {
    if (configured(env)) ctx.waitUntil(env.READERS.getByName(env.RSS_USER).schedule())
  },
  async email(message: ForwardableEmailMessage, env: Env): Promise<void> {
    if (message.rawSize > MAX_RAW_BYTES) {
      message.setReject("Message is too large.")
      return
    }
    const raw = new Uint8Array(await new Response(message.raw).arrayBuffer())
    if (env.RSS_PAUSED === "1") {
      await relayNewsletter(message.from, raw, env.MAIL_RELAY_SECRET)
      return
    }
    await env.READERS.getByName(env.RSS_USER).receiveMail(message.from, raw.buffer)
  },
} satisfies ExportedHandler<Env>
