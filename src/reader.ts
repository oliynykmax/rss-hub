import { DurableObject } from "cloudflare:workers"
import { feedUrl, fetchFeed, fetchIcon, MAX_FEEDS } from "./feed"
import { google, numericId } from "./google"
import { HttpError, json, plain } from "./http"
import { mailArticle } from "./mail"
import { Store, feedTitle } from "./store"

export interface Env {
  READERS: DurableObjectNamespace<Reader>
  ASSETS: Fetcher
  RSS_USER: string
  STARTER_FEEDS: string[]
  WEB_PASSWORD: string
  CAPY_API_PASSWORD: string
  MAIL_RELAY_SECRET?: string
  RSS_PAUSED?: string
}

export class Reader extends DurableObject<Env> {
  private store: Store
  private refreshing = false

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.store = new Store(ctx.storage, env.STARTER_FEEDS ?? [])
  }

  async schedule(): Promise<number | null> {
    if (this.env.RSS_PAUSED === "1" || this.refreshing) return null
    return this.ctx.blockConcurrencyWhile(async () => {
      const due = this.store.nextWorkAt()
      if (due === null) return null
      const target = Math.max(Date.now() + 1_000, due * 1_000)
      const current = await this.ctx.storage.getAlarm()
      if (current !== null && current <= target) return current
      await this.ctx.storage.setAlarm(target)
      return target
    })
  }

  async alarm(): Promise<void> {
    if (this.env.RSS_PAUSED === "1") return
    const feed = this.store.due()
    if (feed && !this.refreshing) {
      this.refreshing = true
      this.store.holdRefresh(feed.id)
      try {
        const snapshot = await fetchFeed(feed.url, feed.etag, feed.last_modified)
        this.store.applySnapshot(feed, snapshot)
      } catch (error) {
        this.store.recordFailure(feed, error instanceof Error ? error.message.slice(0, 300) : "Feed refresh failed.")
      } finally {
        this.refreshing = false
      }
    }
    const iconFeed = this.store.iconDue()
    if (iconFeed && this.store.claimIcon(iconFeed)) {
      const icon = await fetchIcon(iconFeed.site || iconFeed.url, iconFeed.icon_source)
      if (icon) this.store.saveIcon(iconFeed.id, icon)
    }
    const next = await this.schedule()
    if (feed) console.info(JSON.stringify({ event: "rss_reader_alarm", nextAlarmAt: next }))
  }

  private async addFeed(input: string) {
    const url = feedUrl(input)
    const existing = this.store.feedByUrl(url)
    if (existing?.active) return existing
    if (this.store.feeds().length >= MAX_FEEDS) throw new HttpError(409, `You can subscribe to up to ${MAX_FEEDS} feeds.`)
    let snapshot
    try {
      snapshot = await fetchFeed(url)
    } catch (error) {
      throw new HttpError(422, error instanceof Error ? error.message.slice(0, 300) : "Could not read the feed.")
    }
    if (snapshot.status !== "updated") throw new HttpError(422, "Could not read the feed.")
    const feed = this.store.saveSubscription(url, snapshot)
    await this.schedule()
    return feed
  }

  async receiveMail(from: string, raw: ArrayBuffer): Promise<boolean> {
    const article = await mailArticle(raw)
    if (!article?.key) return false
    const sender = /^[^@\s<>]+@([^<>\s]+)>?\s*$/u.exec(from.trim().toLowerCase())?.[1] ?? ""
    const url = article.links.find(link => this.store.feedForHost(new URL(link).hostname))
    const feed = url ? this.store.feedForHost(new URL(url).hostname) : this.store.feedForHost(sender)
    if (!feed) return false
    this.store.saveEmailedArticle(feed.id, {
      guid: url ? `id:${url}` : article.key, title: article.title, url: url ?? "", html: article.html, published: article.published,
    })
    return true
  }

  async fetch(request: Request): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url)
    try {
      await this.schedule()
      if (pathname.startsWith("/icons/")) {
        const icon = this.store.icon(pathname.slice(7))
        return icon ? new Response(icon.data, { headers: { "content-type": icon.type, "cache-control": "public, max-age=86400" } })
          : plain("Not found", 404)
      }
      if (pathname.startsWith("/google/")) {
        return await google(request, pathname.slice(8), searchParams, this.env.RSS_USER, this.store, url => this.addFeed(url))
      }
      if (pathname.startsWith("/web/")) {
        return await this.web(request, pathname.slice(5), searchParams)
      }
      return plain("Not found", 404)
    } catch (error) {
      if (!(error instanceof HttpError)) throw error
      return pathname.startsWith("/web/") ? json({ error: error.message }, error.status) : plain(error.message, error.status)
    }
  }

  private async web(request: Request, route: string, query: URLSearchParams) {
    if (request.method === "GET") {
      if (route === "feeds") {
        return json({ feeds: this.store.feeds().map(feed => ({
          id: feed.id, title: feedTitle(feed), url: feed.url, error: feed.error, checkedAt: feed.checked_at,
        })) })
      }
      if (route === "items") {
        const feed = numericId(query.get("feed")) ?? null
        const parts = query.get("before")?.split(".")
        const published = parts?.[0] === "0" ? 0 : numericId(parts?.[0] ?? null)
        const id = numericId(parts?.[1] ?? null)
        const cursor: [number, number] | null = published !== undefined && id ? [published, id] : null
        const rows = this.store.webItems(query.get("view") ?? "", feed, cursor, 51)
        const items = rows.slice(0, 50)
        const last = items.at(-1)
        return json({ items, next: rows.length > 50 && last ? `${last.published}.${last.id}` : null })
      }
      if (route.startsWith("items/")) {
        const id = numericId(route.slice(6))
        const item = id ? this.store.items([id])[0] : undefined
        if (!item) throw new HttpError(404, "Article not found.")
        return json(item)
      }
    }
    if (request.method === "POST") {
      if (route === "refresh") {
        this.store.refreshAll()
        await this.schedule()
        return json({ queued: true }, 202)
      }
      let data: unknown
      try {
        data = await request.json()
      } catch {
        throw new HttpError(400, "Invalid JSON.")
      }
      if (!data || typeof data !== "object") throw new HttpError(400, "Invalid JSON.")
      if (route === "feeds" && "url" in data && typeof data.url === "string") {
        const feed = await this.addFeed(data.url)
        return json({ id: feed.id, title: feedTitle(feed) }, 201)
      }
      if (route.startsWith("feeds/")) {
        const id = numericId(route.slice(6))
        if (id && "unsubscribe" in data && data.unsubscribe === true) {
          this.store.updateFeed(id, { unsubscribe: true })
          return json({ ok: true })
        }
      }
      if (route.startsWith("items/")) {
        const id = numericId(route.slice(6))
        if (id && "field" in data && (data.field === "read" || data.field === "starred") &&
            "value" in data && typeof data.value === "boolean") {
          if (!this.store.items([id])[0]) throw new HttpError(404, "Article not found.")
          this.store.setItemState([id], data.field, data.value)
          return json({ ok: true })
        }
      }
      throw new HttpError(400, "Invalid reader action.")
    }
    return json({ error: "Not found." }, 404)
  }
}
