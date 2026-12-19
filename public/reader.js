const byId = id => document.getElementById(id)
const workspace = document.querySelector(".workspace")
const list = byId("items")
const status = byId("status")
const feeds = byId("feeds")
const article = byId("article")
const toolbar = byId("reader-toolbar")
const dialog = byId("manage-dialog")
const readToggle = byId("read-toggle")
const starToggle = byId("star-toggle")
const shortDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" })
const fullDate = new Intl.DateTimeFormat(undefined, { dateStyle: "long" })
let view = "unread"
let feedId = null
let items = []
let feedList = []
let next = null
let selected = null
let opening = 0
let listing = 0

async function api(path, body) {
  const options = body === undefined ? {} : {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }
  const response = await fetch("/api/web/" + path, options)
  if (response.status === 401) {
    location.assign("/login")
    throw new Error("Sign in again.")
  }
  if (!response.ok) {
    const error = await response.json().catch(() => null)
    throw new Error(error?.error ?? "The request failed.")
  }
  return response.json()
}

function el(tag, text, className) {
  const element = document.createElement(tag)
  if (text) element.textContent = text
  if (className) element.className = className
  return element
}

function showSelection() {
  for (const button of document.querySelectorAll("[data-view]")) {
    if (feedId === null && button.dataset.view === view) button.setAttribute("aria-current", "true")
    else button.removeAttribute("aria-current")
  }
  for (const button of feeds.children) {
    if (Number(button.dataset.feed) === feedId) button.setAttribute("aria-current", "true")
    else button.removeAttribute("aria-current")
  }
}

function renderFeeds() {
  feeds.replaceChildren()
  const managed = byId("managed-feeds")
  managed.replaceChildren()
  for (const feed of feedList) {
    const button = el("button", feed.title)
    button.type = "button"
    button.dataset.feed = feed.id
    button.addEventListener("click", () => selectView("all", feed.id, feed.title))
    feeds.append(button)

    const result = el("li")
    const label = el("span", feed.title)
    if (feed.error) label.append(el("small", feed.error, "feed-error"))
    else if (!feed.checkedAt) label.append(el("small", " · Awaiting first refresh"))
    const remove = el("button", "Unsubscribe")
    remove.type = "button"
    remove.addEventListener("click", async () => {
      if (!confirm(`Unsubscribe from ${feed.title}?`)) return
      remove.disabled = true
      try {
        await api(`feeds/${feed.id}`, { unsubscribe: true })
        if (feedId === feed.id) selectView("unread", null, "Unread")
        await loadFeeds()
        await loadItems()
      } catch (error) {
        byId("manage-status").textContent = error.message
      } finally {
        remove.disabled = false
      }
    })
    result.append(label, remove)
    managed.append(result)
  }
  showSelection()
}

async function loadFeeds() {
  feedList = (await api("feeds")).feeds
  renderFeeds()
}

function renderList() {
  const fragment = document.createDocumentFragment()
  for (const item of items) {
    const row = el("button", "", "item")
    row.type = "button"
    if (!item.read) row.classList.add("unread")
    if (selected?.id === item.id) row.setAttribute("aria-current", "true")
    const date = shortDate.format(new Date(item.published * 1000))
    const star = item.starred ? " · Starred" : ""
    row.append(el("span", `${item.feed_title} · ${date}${star}`, "item-meta"), el("span", item.title, "item-title"))
    row.addEventListener("click", () => { void openArticle(item.id) })
    fragment.append(row)
  }
  list.replaceChildren(fragment)
  byId("more").hidden = !next
}

async function loadItems(append = false) {
  const attempt = ++listing
  const query = new URLSearchParams({ view })
  if (feedId !== null) query.set("feed", feedId)
  if (append && next) query.set("before", next)
  try {
    const result = await api("items?" + query)
    if (attempt !== listing) return
    items = append ? [...items, ...result.items] : result.items
    next = result.next
    status.textContent = items.length ? "" : view === "unread" ? "No unread articles." :
      view === "starred" ? "No starred articles." : "No articles yet."
    renderList()
  } catch (error) {
    if (attempt === listing) status.textContent = error.message
  }
}

function selectView(nextView, nextFeed, title) {
  view = nextView
  feedId = nextFeed
  byId("view-title").textContent = title
  next = null
  items = []
  renderList()
  showSelection()
  void loadItems()
}

function renderToolbar() {
  readToggle.textContent = selected.read ? "Mark unread" : "Mark read"
  starToggle.textContent = selected.starred ? "Unstar" : "Star"
  starToggle.setAttribute("aria-pressed", String(Boolean(selected.starred)))
}

function renderArticle(item) {
  article.replaceChildren()
  const heading = el("header", "", "article-header")
  heading.append(
    el("p", [item.feed_title, fullDate.format(new Date(item.published * 1000)), item.author].filter(Boolean).join(" · ")),
    el("h1", item.title),
  )
  if (item.url) {
    const original = el("a", "Read original")
    original.href = item.url
    original.target = "_blank"
    original.rel = "noopener noreferrer"
    heading.append(original)
  }
  const body = el("div", "", "article-body")
  if (item.html) body.innerHTML = item.html
  else body.textContent = "This feed did not include article text."
  article.append(heading, body)
  article.parentElement.scrollTop = 0
  toolbar.hidden = false
  renderToolbar()
}

async function changeState(item, field, value, button) {
  if (button) button.disabled = true
  try {
    await api(`items/${item.id}`, { field, value })
    item[field] = Number(value)
    const row = items.find(row => row.id === item.id)
    if (row) row[field] = Number(value)
    if (selected?.id === item.id) renderToolbar()
    renderList()
  } catch (error) {
    status.textContent = error.message
  } finally {
    if (button) button.disabled = false
  }
}

async function openArticle(id) {
  const attempt = ++opening
  try {
    const item = await api(`items/${id}`)
    if (attempt !== opening) return
    selected = item
    workspace.classList.add("reading")
    renderArticle(item)
    renderList()
    if (!item.read) void changeState(item, "read", true, readToggle)
  } catch (error) {
    if (attempt === opening) status.textContent = error.message
  }
}

document.querySelector(".views").addEventListener("click", ({ target }) => {
  if (target instanceof HTMLButtonElement && target.dataset.view) selectView(target.dataset.view, null, target.textContent)
})
readToggle.addEventListener("click", () => { if (selected) void changeState(selected, "read", !selected.read, readToggle) })
starToggle.addEventListener("click", () => { if (selected) void changeState(selected, "starred", !selected.starred, starToggle) })
byId("back").addEventListener("click", () => {
  workspace.classList.remove("reading")
  list.querySelector('[aria-current="true"]')?.focus()
})
byId("more").addEventListener("click", () => { void loadItems(true) })
byId("manage").addEventListener("click", () => {
  byId("manage-status").textContent = ""
  dialog.showModal()
  void loadFeeds().catch(error => { byId("manage-status").textContent = error.message })
})
byId("close-manage").addEventListener("click", () => dialog.close())
byId("add-feed").addEventListener("submit", async event => {
  event.preventDefault()
  const form = event.currentTarget
  const submit = form.querySelector('button[type="submit"]')
  const manageStatus = byId("manage-status")
  submit.disabled = true
  manageStatus.textContent = "Reading feed…"
  try {
    await api("feeds", { url: new FormData(form).get("url") })
    form.reset()
    manageStatus.textContent = ""
    await loadFeeds()
    await loadItems()
  } catch (error) {
    manageStatus.textContent = error.message
  } finally {
    submit.disabled = false
  }
})
byId("refresh").addEventListener("click", async event => {
  const button = event.currentTarget
  button.disabled = true
  try {
    await api("refresh", {})
    await loadItems()
    status.textContent = "Feed refresh queued."
    for (const delay of [4_000, 15_000]) {
      setTimeout(() => {
        void loadFeeds().catch(error => { status.textContent = error.message })
        void loadItems()
      }, delay)
    }
  } catch (error) {
    status.textContent = error.message
  } finally {
    button.disabled = false
  }
})
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    void loadItems()
    if (selected) {
      const current = selected
      void api(`items/${current.id}`).then(updated => {
        if (selected !== current) return
        selected = updated
        renderToolbar()
      }).catch(() => {})
    }
  }
})

void loadFeeds().catch(error => { status.textContent = error.message })
void loadItems()
