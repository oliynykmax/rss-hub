import { HttpError, json, plain } from "./http"
import { DEFAULT_CATEGORY, epoch, feedTitle, type Feed, type Item, type Store } from "./store"

const state = "user/-/state/com.google/"
const readingList = state + "reading-list"
const read = state + "read"
const unread = state + "unread"
const starred = state + "starred"
const main = "user/-/state/org.freshrss/main"
const important = "user/-/state/org.freshrss/important"
const labelPrefix = "user/-/label/"
const itemPrefix = "tag:google.com,2005:reader/item/"
const PAGE_SIZE = 250

type AddFeed = (url: string) => Promise<Feed>
type Binding = string | number

export function numericId(value: string | null): number | undefined {
  if (!value || !/^[1-9]\d*$/.test(value)) return
  const id = Number(value)
  if (Number.isSafeInteger(id)) return id
}

function readerItemId(value: string): number | undefined {
  if (value.startsWith(itemPrefix) || /^0[0-9a-f]{15}$/i.test(value)) {
    const hex = value.replace(itemPrefix, "")
    if (/^[0-9a-f]{1,16}$/i.test(hex)) return numericId(String(Number.parseInt(hex, 16)))
    return
  }
  return numericId(value)
}

function feedId(value: string | null, store: Store): number | undefined {
  if (!value?.startsWith("feed/")) return
  const suffix = value.slice(5)
  return numericId(suffix) ?? store.feedByUrl(suffix)?.id
}

function labelName(value: string | null, user: string) {
  const personal = `user/${user}/label/`
  const name = value?.startsWith(labelPrefix) ? value.slice(labelPrefix.length)
    : value?.startsWith(personal) ? value.slice(personal.length) : ""
  const normalized = name.trim()
  return normalized && normalized.length <= 120 ? normalized : undefined
}

function streamFilter(stream: string, user: string, store: Store): [string, ...Binding[]] {
  switch (stream) {
    case readingList:
    case main: return ["1"]
    case important: return ["0"]
    case read: return ["i.read = 1"]
    case unread: return ["i.read = 0"]
    case starred: return ["i.starred = 1"]
  }
  const id = feedId(stream, store)
  if (id) return ["i.feed_id = ?", id]
  const label = labelName(stream, user)
  if (label) return ["f.category = ? OR EXISTS (SELECT 1 FROM item_labels WHERE item_id = i.id AND label = ?)", label, label]
  return ["0"]
}

function idsResponse(query: URLSearchParams, user: string, store: Store) {
  const [filter, ...bindings] = streamFilter(query.get("s") ?? readingList, user, store)
  const filters = [filter]
  for (const stream of query.getAll("xt").slice(0, 8)) {
    const [excluded, ...args] = streamFilter(stream, user, store)
    filters.push(`NOT (${excluded})`)
    bindings.push(...args)
  }
  const since = numericId(query.get("ot"))
  if (since) {
    filters.push("i.published >= ? OR i.modified_at >= ?")
    bindings.push(since, since)
  }
  const until = numericId(query.get("nt"))
  if (until) {
    filters.push("i.published <= ? AND i.modified_at <= ?")
    bindings.push(until, until)
  }
  const ascending = query.get("r") === "o"
  const cursor = numericId(query.get("c"))
  if (cursor) {
    filters.push(ascending ? "i.id > ?" : "i.id < ?")
    bindings.push(cursor)
  }
  const count = Math.min(PAGE_SIZE, numericId(query.get("n")) ?? 20)
  const result = store.itemIDs(filters, bindings, ascending, count + 1)
  const page = result.slice(0, count)
  return json({
    itemRefs: page.map(id => ({ id: String(id) })),
    continuation: result.length > count ? String(page.at(-1)) : null,
  })
}

function wireItem(item: Item) {
  const canonical = item.url ? [{ href: item.url }] : []
  const categories = [readingList, main, labelPrefix + item.category]
  if (item.read) categories.push(read)
  if (item.starred) categories.push(starred)
  for (const label of JSON.parse(item.labels) as string[]) {
    if (label !== item.category) categories.push(labelPrefix + label)
  }
  const summary = item.html.replace(/<[^>]*>/g, " ").replace(/\s+/gu, " ").trim().slice(0, 1_000)
  return {
    id: itemPrefix + item.id.toString(16).padStart(16, "0"),
    title: item.title,
    crawlTimeMsec: String(item.added_at * 1000),
    timestampUsec: String(item.added_at * 1_000_000),
    published: item.published,
    canonical,
    alternate: canonical.map(link => ({ ...link, type: "text/html" })),
    summary: { content: summary },
    content: { content: item.html },
    author: item.author,
    categories,
    origin: { streamId: `feed/${item.feed_id}`, htmlUrl: item.site, title: item.feed_title },
  }
}

function postedIDs(form: URLSearchParams, max: number) {
  const values = form.getAll("i")
  if (values.length > max) throw new HttpError(413, "Too many item IDs.")
  const ids = values.map(readerItemId)
  if (ids.some(id => !id)) throw new HttpError(400, "Invalid item ID.")
  return [...new Set(ids as number[])]
}

function updateTags(store: Store, form: URLSearchParams, user: string) {
  const ids = postedIDs(form, 1_000)
  for (const [mode, enabled] of [["a", true], ["r", false]] as const) {
    for (const tag of form.getAll(mode).slice(0, 16)) {
      if (tag === read) store.setItemState(ids, "read", enabled)
      else if (tag === starred) store.setItemState(ids, "starred", enabled)
      else if (tag === unread) store.setItemState(ids, "read", !enabled)
      else {
        const label = labelName(tag, user)
        if (label) store.setItemLabel(ids, label, enabled)
      }
    }
  }
  return plain("OK")
}

async function editSubscription(store: Store, form: URLSearchParams, user: string, addFeed: AddFeed) {
  const stream = form.get("s")
  let id = feedId(stream, store)
  const action = form.get("ac")
  if (action === "subscribe" && stream) {
    id = (await addFeed(id ? store.feedById(id)!.url : stream.replace(/^feed\//, ""))).id
  }
  if (!id || !["subscribe", "edit", "unsubscribe"].includes(action ?? "")) {
    throw new HttpError(400, "Invalid subscription action.")
  }
  const title = form.get("t")?.trim().slice(0, 500)
  const category = labelName(form.get("a"), user) ??
    (labelName(form.get("r"), user) ? DEFAULT_CATEGORY : undefined)
  store.updateFeed(id, { title: title || undefined, category, unsubscribe: action === "unsubscribe" })
  return plain("OK")
}

export async function google(
  request: Request, route: string, query: URLSearchParams, user: string, store: Store, addFeed: AddFeed,
): Promise<Response> {
  if (request.method === "GET") {
    switch (route) {
      case "subscription/list": {
        const origin = request.headers.get("x-reader-origin")
        return json({
          subscriptions: store.feeds().map(feed => ({
            id: `feed/${feed.id}`,
            title: feedTitle(feed),
            categories: [{ id: labelPrefix + feed.category, label: feed.category }],
            url: feed.url,
            htmlUrl: feed.site,
            iconUrl: origin && feed.has_icon && feed.icon_key ? `${origin}/icons/${feed.icon_key}` : null,
            "frss:priority": "main",
          })),
        })
      }
      case "tag/list": {
        const folders = [...new Set([DEFAULT_CATEGORY, ...store.feeds().map(feed => feed.category)])]
        return json({ tags: [
          ...[starred, readingList, main, important].map(id => ({ id })),
          ...folders.map(name => ({ id: labelPrefix + name, type: "folder" })),
          ...store.tagNames().filter(label => !folders.includes(label)).map(name => ({ id: labelPrefix + name, type: "tag" })),
        ] })
      }
      case "stream/items/ids": return idsResponse(query, user, store)
    }
  }
  if (request.method === "POST") {
    const form = new URLSearchParams(await request.text())
    switch (route) {
      case "stream/items/contents":
        return json({
          id: readingList,
          updated: epoch(),
          items: store.items(postedIDs(form, PAGE_SIZE)).map(wireItem),
        })
      case "edit-tag": return updateTags(store, form, user)
      case "rename-tag":
      case "disable-tag": {
        const label = labelName(form.get("s"), user)
        const dest = labelName(form.get("dest"), user)
        if (!label || (route === "rename-tag" && !dest)) throw new HttpError(400, "Invalid label.")
        store.changeLabel(label, dest ?? null)
        return plain("OK")
      }
      case "subscription/quickadd": {
        try {
          const feed = await addFeed((form.get("quickadd") ?? "").replace(/^feed\//, ""))
          return json({ numResults: 1, query: feed.url, streamId: `feed/${feed.id}`, streamName: feedTitle(feed) })
        } catch (error) {
          if (!(error instanceof HttpError)) throw error
          return json({ numResults: 0, error: error.message })
        }
      }
      case "subscription/edit": return editSubscription(store, form, user, addFeed)
    }
  }
  return plain("Not found", 404)
}
