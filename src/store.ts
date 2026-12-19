import { feedUrl, isTeaser, MAX_FEEDS, type FeedIcon, type Snapshot } from "./feed"
import { HttpError } from "./http"
import { normalizeStoredMail } from "./mail"

export const DEFAULT_CATEGORY = "Uncategorized"
const RETENTION_SECONDS = 120 * 24 * 60 * 60
const ICON_REFRESH_SECONDS = 30 * 24 * 60 * 60
const BATCH = 90

export interface Feed extends Record<string, SqlStorageValue> {
  id: number
  url: string
  title: string
  custom_title: string | null
  site: string
  category: string
  active: number
  etag: string | null
  last_modified: string | null
  due_at: number
  checked_at: number | null
  error: string | null
  failures: number
  revision: number
  icon_source: string
  icon_key: string | null
  icon_try: number
  icon_failures: number
  has_icon: number
}

export interface Item extends Record<string, SqlStorageValue> {
  id: number
  feed_id: number
  title: string
  url: string
  author: string
  published: number
  added_at: number
  html: string
  enclosures: string
  read: number
  starred: number
  feed_title: string
  site: string
  category: string
  labels: string
}

type Value = SqlStorageValue
const joins = "FROM items i JOIN feeds f ON f.id = i.feed_id"
const visible = "f.active = 1 AND i.archived = 0"
const itemColumns = `i.id, i.feed_id, i.title, i.url, i.author, i.published, i.added_at, i.html, i.enclosures, i.read, i.starred,
  COALESCE(f.custom_title, f.title) AS feed_title, f.site, f.category,
  (SELECT json_group_array(label) FROM item_labels WHERE item_id = i.id) AS labels`
const placeholders = (length: number) => Array(length).fill("?").join(", ")
export const feedTitle = (feed: Feed) => feed.custom_title ?? feed.title
export const epoch = () => Math.floor(Date.now() / 1000)

export class Store {
  private sql: SqlStorage

  constructor(private storage: DurableObjectStorage, starterFeeds: string[]) {
    this.sql = storage.sql
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS feeds (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        url TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        custom_title TEXT,
        site TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL DEFAULT '${DEFAULT_CATEGORY}',
        active INTEGER NOT NULL DEFAULT 1,
        etag TEXT,
        last_modified TEXT,
        due_at INTEGER NOT NULL DEFAULT 0,
        checked_at INTEGER,
        error TEXT,
        failures INTEGER NOT NULL DEFAULT 0,
        revision INTEGER NOT NULL DEFAULT 0,
        icon_source TEXT NOT NULL DEFAULT '',
        icon_key TEXT,
        icon_try INTEGER NOT NULL DEFAULT 0,
        icon_failures INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS feeds_due ON feeds(due_at, id) WHERE active = 1;
      CREATE TABLE IF NOT EXISTS feed_icons (
        feed_id INTEGER PRIMARY KEY REFERENCES feeds(id),
        type TEXT NOT NULL,
        data BLOB NOT NULL
      );
      CREATE TABLE IF NOT EXISTS items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        feed_id INTEGER NOT NULL REFERENCES feeds(id),
        guid TEXT NOT NULL,
        title TEXT NOT NULL,
        url TEXT NOT NULL,
        author TEXT NOT NULL,
        published INTEGER NOT NULL,
        added_at INTEGER NOT NULL,
        modified_at INTEGER NOT NULL,
        html TEXT NOT NULL,
        enclosures TEXT NOT NULL DEFAULT '[]',
        read INTEGER NOT NULL DEFAULT 0,
        starred INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        emailed INTEGER NOT NULL DEFAULT 0,
        UNIQUE (feed_id, guid)
      );
      CREATE INDEX IF NOT EXISTS items_published ON items(published DESC, id DESC) WHERE archived = 0;
      CREATE INDEX IF NOT EXISTS items_feed ON items(feed_id, id) WHERE archived = 0;
      CREATE TABLE IF NOT EXISTS item_labels (
        item_id INTEGER NOT NULL REFERENCES items(id),
        label TEXT NOT NULL,
        PRIMARY KEY (item_id, label)
      );
      CREATE INDEX IF NOT EXISTS item_labels_label ON item_labels(label);
    `)
    if (!this.sql.exec<{ name: string }>("PRAGMA table_info(feeds)").toArray().some(column => column.name === "icon_key")) {
      this.sql.exec(`ALTER TABLE feeds ADD COLUMN icon_key TEXT;
        ALTER TABLE feeds ADD COLUMN icon_try INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE feeds ADD COLUMN icon_failures INTEGER NOT NULL DEFAULT 0`)
    }
    const iconMigration = "declared-feed-icon-v1"
    this.storage.transactionSync(() => {
      if (!this.sql.exec<{ name: string }>("PRAGMA table_info(feeds)").toArray().some(column => column.name === "icon_source")) {
        this.sql.exec("ALTER TABLE feeds ADD COLUMN icon_source TEXT NOT NULL DEFAULT ''")
      }
      if (!this.sql.exec("SELECT key FROM settings WHERE key = ?", iconMigration).toArray().length) {
        this.sql.exec(`UPDATE feeds SET due_at = 0, etag = NULL, last_modified = NULL, icon_try = 0, icon_failures = 0
          WHERE active = 1 AND NOT EXISTS (SELECT 1 FROM feed_icons WHERE feed_id = feeds.id)`)
        this.sql.exec("INSERT INTO settings (key) VALUES (?)", iconMigration)
      }
    })
    if (!this.sql.exec<{ name: string }>("PRAGMA table_info(items)").toArray().some(column => column.name === "emailed")) {
      this.sql.exec("ALTER TABLE items ADD COLUMN emailed INTEGER NOT NULL DEFAULT 0")
    }
    const mediaRefresh = "rss-media-refresh-v1"
    this.storage.transactionSync(() => {
      if (!this.sql.exec<{ name: string }>("PRAGMA table_info(items)").toArray().some(column => column.name === "enclosures")) {
        this.sql.exec("ALTER TABLE items ADD COLUMN enclosures TEXT NOT NULL DEFAULT '[]'")
      }
      if (!this.sql.exec("SELECT key FROM settings WHERE key = ?", mediaRefresh).toArray().length) {
        this.sql.exec("UPDATE feeds SET due_at = 0, etag = NULL, last_modified = NULL WHERE active = 1")
        this.sql.exec("INSERT INTO settings (key) VALUES (?)", mediaRefresh)
      }
    })
    const channelIconRefresh = "youtube-channel-avatar-v1"
    if (!this.sql.exec("SELECT key FROM settings WHERE key = ?", channelIconRefresh).toArray().length) {
      this.storage.transactionSync(() => {
        this.sql.exec("UPDATE feeds SET icon_try = 0, icon_failures = 0 WHERE active = 1 AND site LIKE 'https://www.youtube.com/channel/UC%'")
        this.sql.exec("INSERT INTO settings (key) VALUES (?)", channelIconRefresh)
      })
    }
    this.repairMailLayout()
    const imageRefresh = "quad9-image-refresh-v1"
    if (!this.sql.exec("SELECT key FROM settings WHERE key = ?", imageRefresh).toArray().length) {
      this.storage.transactionSync(() => {
        this.sql.exec("UPDATE feeds SET due_at = 0, etag = NULL, last_modified = NULL WHERE active = 1 AND site IN ('https://quad9.net/news/', 'https://quad9.net/news')")
        this.sql.exec("INSERT INTO settings (key) VALUES (?)", imageRefresh)
      })
    }
    this.sql.exec("UPDATE feeds SET icon_key = lower(hex(randomblob(16))) WHERE icon_key IS NULL")
    if (!this.sql.exec("SELECT key FROM settings WHERE key = 'seeded'").toArray().length) {
      this.storage.transactionSync(() => {
        for (const rawUrl of starterFeeds.slice(0, MAX_FEEDS)) {
          const url = feedUrl(rawUrl)
          this.sql.exec("INSERT OR IGNORE INTO feeds (url, title, icon_key) VALUES (?, ?, lower(hex(randomblob(16))))", url, new URL(url).hostname)
        }
        this.sql.exec("INSERT INTO settings (key) VALUES ('seeded')")
      })
    }
  }

  private repairMailLayout() {
    const marker = "mail-layout-v1"
    if (this.sql.exec("SELECT key FROM settings WHERE key = ?", marker).toArray().length) return
    this.storage.transactionSync(() => {
      const items = this.sql.exec<{ id: number; html: string; url: string }>(
        "SELECT id, html, url FROM items WHERE emailed = 1 AND html LIKE '%<table%'",
      ).toArray()
      for (const item of items) {
        const html = normalizeStoredMail(item.html, item.url)
        if (html !== item.html) {
          this.sql.exec("UPDATE items SET html = ?, modified_at = ? WHERE id = ?", html, epoch(), item.id)
        }
      }
      this.sql.exec("INSERT INTO settings (key) VALUES (?)", marker)
    })
  }

  feeds() {
    return this.sql.exec<Feed>(`
      SELECT f.*, EXISTS (SELECT 1 FROM feed_icons WHERE feed_id = f.id) AS has_icon
      FROM feeds f WHERE f.active = 1 ORDER BY COALESCE(f.custom_title, f.title), f.id
    `).toArray()
  }

  icon(key: string) {
    return this.sql.exec<{ type: string; data: ArrayBuffer }>(`
      SELECT i.type, i.data FROM feed_icons i JOIN feeds f ON f.id = i.feed_id WHERE f.active = 1 AND f.icon_key = ?
    `, key).toArray()[0]
  }

  iconDue() {
    return this.sql.exec<Feed>("SELECT * FROM feeds WHERE active = 1 AND icon_try <= ? ORDER BY icon_try, id LIMIT 1", epoch()).toArray()[0]
  }

  claimIcon(feed: Feed) {
    const backoff = Math.min(ICON_REFRESH_SECONDS, 60 * 60 * 6 * (2 ** Math.min(feed.icon_failures, 4)))
    return this.sql.exec(`
      UPDATE feeds SET icon_try = ?, icon_failures = icon_failures + 1 WHERE id = ? AND active = 1 AND icon_try = ? RETURNING id
    `, epoch() + backoff, feed.id, feed.icon_try).toArray().length === 1
  }

  saveIcon(id: number, icon: FeedIcon) {
    this.storage.transactionSync(() => {
      this.sql.exec(`
        INSERT INTO feed_icons (feed_id, type, data) VALUES (?, ?, ?)
        ON CONFLICT(feed_id) DO UPDATE SET type = excluded.type, data = excluded.data
      `, id, icon.type, icon.data)
      this.sql.exec("UPDATE feeds SET icon_try = ?, icon_failures = 0 WHERE id = ?", epoch() + ICON_REFRESH_SECONDS, id)
    })
  }

  feedByUrl(url: string) {
    return this.sql.exec<Feed>("SELECT * FROM feeds WHERE url = ?", url).toArray()[0]
  }

  feedById(id: number) {
    return this.sql.exec<Feed>("SELECT * FROM feeds WHERE id = ?", id).toArray()[0]
  }

  nextWorkAt(): number | null {
    return this.sql.exec<{ at: number | null }>(`
      SELECT MIN(at) AS at FROM (
        SELECT MIN(due_at) AS at FROM feeds WHERE active = 1
        UNION ALL
        SELECT MIN(icon_try) AS at FROM feeds WHERE active = 1
      )
    `).one().at
  }

  due() {
    return this.sql.exec<Feed>("SELECT * FROM feeds WHERE active = 1 AND due_at <= ? ORDER BY due_at, id LIMIT 1", epoch()).toArray()[0]
  }

  holdRefresh(id: number) {
    this.sql.exec("UPDATE feeds SET due_at = ? WHERE id = ?", epoch() + 60, id)
  }

  refreshAll() {
    this.sql.exec("UPDATE feeds SET due_at = 0 WHERE active = 1")
  }

  recordFailure(feed: Feed, error: string) {
    const backoff = Math.min(60 * 60 * 6, 30 * 60 * (2 ** Math.min(feed.failures, 4)))
    this.sql.exec(`
      UPDATE feeds SET checked_at = ?, due_at = ?, error = ?, failures = failures + 1
      WHERE id = ? AND active = 1 AND revision = ?
    `, epoch(), epoch() + backoff, error, feed.id, feed.revision)
  }

  applySnapshot(feed: Feed, snapshot: Snapshot) {
    this.storage.transactionSync(() => {
      if (this.feedById(feed.id)?.revision === feed.revision) this.writeSnapshot(feed.id, snapshot)
    })
  }

  private writeSnapshot(id: number, snapshot: Snapshot) {
      const now = epoch()
    if (!this.feedById(id)?.active) return
    this.sql.exec("UPDATE feeds SET checked_at = ?, due_at = ?, failures = 0, error = NULL WHERE id = ?",
      now, now + 30 * 60, id)
    const mailed = this.sql.exec(
      "SELECT 1 FROM items WHERE feed_id = ? AND emailed = 1 AND archived = 0 LIMIT 1", id,
    ).toArray().length > 0
    if (mailed) this.hideTeasers(id)
    if (snapshot.status === "unchanged") return
    this.sql.exec(`UPDATE feeds SET title = ?, site = ?, etag = ?, last_modified = ?,
        icon_try = CASE WHEN site != ? OR icon_source != ? THEN 0 ELSE icon_try END,
        icon_source = ? WHERE id = ?`,
      snapshot.title, snapshot.site, snapshot.etag, snapshot.modified, snapshot.site, snapshot.icon, snapshot.icon, id)
    const entries = snapshot.entries.slice().reverse().sort((a, b) => (a.published ?? now) - (b.published ?? now))
    for (const entry of entries) {
      const current = this.sql.exec<{ id: number }>(
        "SELECT id FROM items WHERE feed_id = ? AND guid = ?", id, entry.guid,
      ).toArray()[0]
      const enclosures = JSON.stringify(entry.enclosures)
      if (!current) {
        if (mailed && isTeaser(entry.html, entry.url)) continue
        this.sql.exec(`
          INSERT INTO items (feed_id, guid, title, url, author, published, added_at, modified_at, html, enclosures)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, id, entry.guid, entry.title, entry.url, entry.author, entry.published ?? now, now, now, entry.html, enclosures)
      } else {
        this.sql.exec(`
          UPDATE items SET title = ?, url = ?, author = ?, published = COALESCE(?, published),
            modified_at = ?, html = ?, enclosures = ?, archived = 0
          WHERE id = ? AND emailed = 0 AND (archived = 1 OR title != ? OR url != ? OR author != ?
            OR published != COALESCE(?, published) OR html != ? OR enclosures != ?)
        `, entry.title, entry.url, entry.author, entry.published, now, entry.html, enclosures,
        current.id, entry.title, entry.url, entry.author, entry.published, entry.html, enclosures)
      }
    }
    if (!snapshot.complete) return
    const cutoff = now - RETENTION_SECONDS
    this.sql.exec(`
      UPDATE items SET archived = 1, html = ''
      WHERE feed_id = ? AND read = 1 AND starred = 0 AND archived = 0 AND emailed = 0
        AND published < ? AND added_at < ? AND guid NOT IN (SELECT value FROM json_each(?))
        AND NOT EXISTS (SELECT 1 FROM item_labels WHERE item_id = items.id)
    `, id, cutoff, cutoff, JSON.stringify(snapshot.entries.map(entry => entry.guid)))
    if (mailed) this.hideTeasers(id)
  }

  /** Hides feed previews of articles that the reader receives in full by mail. */
  private hideTeasers(feedId: number) {
    const teasers = this.sql.exec<{ id: number; url: string; html: string }>(
      "SELECT id, url, html FROM items WHERE feed_id = ? AND emailed = 0 AND archived = 0", feedId,
    ).toArray().filter(item => isTeaser(item.html, item.url))
    for (const item of teasers) this.sql.exec("UPDATE items SET archived = 1, html = '' WHERE id = ?", item.id)
  }

  saveSubscription(url: string, snapshot: Extract<Snapshot, { status: "updated" }>) {
    return this.storage.transactionSync(() => {
      const feed = this.feedByUrl(url)
      if (feed?.active) return feed
      const { count } = this.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM feeds WHERE active = 1").one()
      if (count >= MAX_FEEDS) throw new HttpError(409, `You can subscribe to up to ${MAX_FEEDS} feeds.`)
      const id = this.sql.exec<{ id: number }>(`
        INSERT INTO feeds (url, title, icon_key) VALUES (?, ?, lower(hex(randomblob(16))))
        ON CONFLICT(url) DO UPDATE SET active = 1, revision = revision + 1
        RETURNING id
      `, url, snapshot.title).one().id
      this.writeSnapshot(id, snapshot)
      return this.feedById(id)!
    })
  }

  feedForHost(host: string) {
    return this.sql.exec<Feed>("SELECT * FROM feeds WHERE active = 1 AND url LIKE ? LIMIT 1", `https://${host}/%`).toArray()[0]
  }

  saveEmailedArticle(feedId: number, article: { guid: string; title: string; url: string; html: string; published: number | null }) {
    return this.storage.transactionSync(() => {
      const current = this.sql.exec<{ id: number }>(`
        SELECT id FROM items WHERE feed_id = ? AND (guid = ? OR (? != '' AND url = ?)) LIMIT 1
      `, feedId, article.guid, article.url, article.url).toArray()[0]
      if (current) {
        this.sql.exec(`
          UPDATE items SET title = ?, url = COALESCE(NULLIF(?, ''), url), html = ?, published = COALESCE(?, published),
            modified_at = ?, emailed = 1, archived = 0 WHERE id = ?
        `, article.title, article.url, article.html, article.published, epoch(), current.id)
      } else {
        this.sql.exec(`
          INSERT INTO items (feed_id, guid, title, url, author, published, added_at, modified_at, html, emailed)
          VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, 1)
        `, feedId, article.guid, article.title, article.url, article.published ?? epoch(), epoch(), epoch(), article.html)
      }
      this.hideTeasers(feedId)
    })
  }

  updateFeed(id: number, changes: { title?: string; category?: string; unsubscribe?: boolean }) {
    if (!this.feedById(id)?.active) {
      if (changes.unsubscribe) return
      throw new HttpError(404, "Feed not found.")
    }
    if (changes.unsubscribe) this.sql.exec("DELETE FROM feed_icons WHERE feed_id = ?", id)
    this.sql.exec(`
      UPDATE feeds SET custom_title = COALESCE(?, custom_title), category = COALESCE(?, category),
        active = ?, revision = revision + ? WHERE id = ?
    `, changes.title ?? null, changes.category ?? null, changes.unsubscribe ? 0 : 1, Number(Boolean(changes.unsubscribe)), id)
  }

  tagNames() {
    return this.sql.exec<{ label: string }>(`
      SELECT DISTINCT label FROM item_labels t JOIN items i ON i.id = t.item_id
      JOIN feeds f ON f.id = i.feed_id WHERE ${visible} ORDER BY label
    `).toArray().map(row => row.label)
  }

  changeLabel(from: string, to: string | null) {
    if (from === to) return
    this.storage.transactionSync(() => {
      this.sql.exec("UPDATE feeds SET category = ? WHERE category = ?", to ?? DEFAULT_CATEGORY, from)
      if (to) {
        this.sql.exec("INSERT OR IGNORE INTO item_labels SELECT item_id, ? FROM item_labels WHERE label = ?", to, from)
      }
      this.sql.exec("DELETE FROM item_labels WHERE label = ?", from)
    })
  }

  itemIDs(filters: string[], bindings: Value[], ascending: boolean, limit: number) {
    const order = ascending ? "ASC" : "DESC"
    return this.sql.exec<{ id: number }>(`
      SELECT i.id ${joins} WHERE ${visible} AND (${filters.join(") AND (")})
      ORDER BY i.id ${order} LIMIT ?
    `, ...bindings, limit)
      .toArray().map(row => row.id)
  }

  items(ids: number[]) {
    const lookup = new Map<number, Item>()
    for (let offset = 0; offset < ids.length; offset += BATCH) {
      const batch = ids.slice(offset, offset + BATCH)
      for (const item of this.sql.exec<Item>(`
        SELECT ${itemColumns} ${joins} WHERE ${visible} AND i.id IN (${placeholders(batch.length)})
      `, ...batch)) lookup.set(item.id, item)
    }
    return ids.flatMap(id => {
      const item = lookup.get(id)
      return item ? [item] : []
    })
  }

  webItems(view: string, feed: number | null, cursor: [number, number] | null, limit: number) {
    return this.sql.exec<{
      id: number; feed_id: number; feed_title: string; title: string; published: number; read: number; starred: number
    }>(`
      SELECT i.id, i.feed_id, COALESCE(f.custom_title, f.title) AS feed_title, i.title, i.published, i.read, i.starred
      ${joins} WHERE ${visible}
        AND (${view === "unread" ? "i.read = 0" : view === "starred" ? "i.starred = 1" : "1"})
        ${feed === null ? "" : "AND i.feed_id = ?"}
        ${cursor === null ? "" : "AND (i.published, i.id) < (?, ?)"}
      ORDER BY i.published DESC, i.id DESC LIMIT ?
    `, ...(feed === null ? [] : [feed]), ...(cursor ?? []), limit).toArray()
  }

  setItemState(ids: number[], field: "read" | "starred", value: boolean) {
    this.storage.transactionSync(() => {
      for (let offset = 0; offset < ids.length; offset += BATCH) {
        const batch = ids.slice(offset, offset + BATCH)
        this.sql.exec(`
          UPDATE items SET ${field} = ?, modified_at = ?
          WHERE id IN (${placeholders(batch.length)}) AND ${field} != ? AND archived = 0
            AND feed_id IN (SELECT id FROM feeds WHERE active = 1)
        `, Number(value), epoch(), ...batch, Number(value))
      }
    })
  }

  setItemLabel(ids: number[], label: string, add: boolean) {
    this.storage.transactionSync(() => {
      for (let offset = 0; offset < ids.length; offset += BATCH) {
        const batch = ids.slice(offset, offset + BATCH)
        if (add) {
          this.sql.exec(`
            INSERT OR IGNORE INTO item_labels (item_id, label)
            SELECT i.id, ? ${joins} WHERE ${visible} AND i.id IN (${placeholders(batch.length)})
          `, label, ...batch)
        } else {
          this.sql.exec(`DELETE FROM item_labels WHERE label = ? AND item_id IN (${placeholders(batch.length)})`,
            label, ...batch)
        }
      }
    })
  }
}
