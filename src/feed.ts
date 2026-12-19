import { DomUtils, parseDocument } from "htmlparser2"
import { SaxesParser } from "saxes"
import { boundedBytes, boundedText, escapeHtml, hexHash, HttpError } from "./http"

export const MAX_FEEDS = 16
const MAX_FEED_BYTES = 10 * 1024 * 1024
const MAX_ENTRIES = 150
export const MAX_ARTICLE = 64 * 1024
const blockedHost = /(?:^|\.)(?:localhost|local|internal|intranet|lan|home|localdomain|test|invalid|example|onion|alt)$/

export function publicUrl(value: string, base?: string): URL | undefined {
  if (!value || value.length > 2_048) return
  let url: URL
  try {
    url = new URL(value, base)
  } catch {
    return
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, "")
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port ||
      !host.includes(".") || /^\d+(?:\.\d+){3}$/.test(host) ||
      !/^[a-z0-9.-]+$/.test(host) || blockedHost.test(host) || host.endsWith(".home.arpa")) return
  url.hostname = host
  return url
}

export function feedUrl(value: string): string {
  const url = publicUrl(value.trim())
  if (url?.protocol !== "https:") throw new HttpError(400, "Use a public HTTPS feed URL.")
  url.hash = ""
  return url.href
}

export interface Enclosure { href: string; type: string; length?: number }

interface Entry {
  guid: string
  title: string
  url: string
  author: string
  published: number | null
  html: string
  enclosures: Enclosure[]
}

interface Metadata {
  title: string
  site: string
  icon: string
  entries: Entry[]
  complete: boolean
}

export type Snapshot = { status: "unchanged" } | ({
  status: "updated"
  etag: string | null
  modified: string | null
} & Metadata)

interface XmlNode {
  name: string
  attributes: Record<string, string>
  parts: (XmlNode | string)[]
  base: string
}

function xmlTree(xml: string, url: string): XmlNode {
  const root: XmlNode = { name: "", attributes: {}, parts: [], base: url }
  const stack = [root]
  const namespaces: Record<string, string>[] = [{}]
  const canonicalNamespaces: Record<string, string> = {
    "http://www.w3.org/2005/Atom": "",
    "http://search.yahoo.com/mrss/": "media:",
    "http://purl.org/rss/1.0/modules/content/": "content:",
    "http://purl.org/dc/elements/1.1/": "dc:",
    "http://www.w3.org/1999/02/22-rdf-syntax-ns#": "rdf:",
    "http://purl.org/rss/1.0/": "",
  }
  let nodes = 0
  const parser = new SaxesParser()
  parser.on("doctype", () => { throw new Error("Feed XML contains a document type.") })
  parser.on("opentag", tag => {
    if (++nodes > 20_000 || stack.length > 48) throw new Error("Feed XML is too complex.")
    const parent = stack.at(-1)!
    const ns = Object.create(namespaces.at(-1)!) as Record<string, string>
    for (const [key, value] of Object.entries(tag.attributes)) {
      if (key === "xmlns" || key.startsWith("xmlns:")) Object.defineProperty(ns, key === "xmlns" ? "" : key.slice(6), { value })
    }
    const separator = tag.name.indexOf(":")
    const prefix = separator < 0 ? "" : tag.name.slice(0, separator)
    const local = tag.name.slice(separator + 1)
    const canonical = canonicalNamespaces[ns[prefix]]
    const name = canonical === undefined ? tag.name.toLowerCase().replace(/^atom:/, "") : canonical + local.toLowerCase()
    const node: XmlNode = {
      name,
      attributes: tag.attributes,
      parts: [],
      base: publicUrl(tag.attributes["xml:base"], parent.base)?.href || parent.base,
    }
    parent.parts.push(node)
    stack.push(node)
    namespaces.push(ns)
  })
  parser.on("closetag", () => { stack.pop(); namespaces.pop() })
  const addText = (part: string) => { stack.at(-1)!.parts.push(part) }
  parser.on("text", addText)
  parser.on("cdata", addText)
  parser.write(xml).close()
  return children(root)[0]
}

function children(node: XmlNode, ...names: string[]): XmlNode[] {
  return node.parts.filter((part): part is XmlNode =>
    typeof part !== "string" && (!names.length || names.includes(part.name)))
}

function child(node: XmlNode, ...names: string[]): XmlNode | undefined {
  return children(node, ...names)[0]
}

function nodeText(node?: XmlNode): string {
  return node?.parts.map(part => typeof part === "string" ? part : nodeText(part)).join("") ?? ""
}

function titleText(node?: XmlNode): string {
  return nodeText(node).replace(/\s+/gu, " ").trim().slice(0, 500)
}

function serializeXml(node: XmlNode): string {
  const attributes = Object.entries(node.attributes).map(([name, value]) => ` ${name}="${escapeHtml(value)}"`).join("")
  const content = node.parts.map(part => typeof part === "string" ? escapeHtml(part) : serializeXml(part)).join("")
  const tag = node.name.replace(/^xhtml:/, "")
  return `<${tag}${attributes}>${content}</${tag}>`
}

const removeSubtree = new Set(["script", "style", "svg", "math", "template", "iframe", "object", "embed", "form", "noscript"])
const readable = new Set((
  "a abbr b blockquote br caption cite code dd del details div dl dt em figcaption figure " +
  "h1 h2 h3 h4 h5 h6 hr i kbd li mark ol p pre q s samp small span strong sub summary sup table tbody td th thead tr u ul var"
).split(" "))

type HtmlNode = ReturnType<typeof parseDocument>["children"][number]
const voidElement = new Set(["br", "hr"])

function newsletterImage(src: string): string | undefined {
  let target = publicUrl(src)
  if (target?.hostname === "substackcdn.com" && target.pathname.startsWith("/image/fetch/") && !target.search && !target.hash) {
    try { target = publicUrl(decodeURIComponent(target.pathname.split("/").at(-1) ?? "")) }
    catch { return }
  }
  if (target?.protocol !== "https:" || target.hostname !== "substack-post-media.s3.amazonaws.com" ||
      target.search || target.hash || !/^\/public\/images\/[0-9a-f-]{36}(?:_\d+x\d+)?\.(?:png|jpe?g|gif|webp|avif)$/i.test(target.pathname)) return
  return target.href
}

function quad9Image(src: string, articleURL: string): string | undefined {
  const article = publicUrl(articleURL)
  const target = publicUrl(src, articleURL)
  if (article?.origin !== "https://quad9.net" || target?.origin !== article.origin ||
      !/^\/news\/(?:blog|press)\/[^/]+\/?$/.test(article.pathname) ||
      target.search || target.hash || !/\.(?:png|jpe?g|gif|webp|avif|svg)$/i.test(target.pathname)) return
  const directory = article.pathname.replace(/\/?$/, "/")
  if (!target.pathname.startsWith(directory) && !target.pathname.startsWith("/images/")) return
  return target.href
}

export function cleanNode(node: HtmlNode, base: string, depth: number, newsletterImages = false, articleURL = ""): string {
  if (node.type === "text") return escapeHtml(node.data)
  if (node.type !== "tag" || depth > 64 || removeSubtree.has(node.name)) return ""
  if (node.name === "img") {
    const dimensions = [node.attribs.width, node.attribs.height]
    if (dimensions.some(value => value && /^\d+$/.test(value) && Number(value) <= 32)) return ""
    const src = newsletterImages ? newsletterImage(node.attribs.src ?? "") : quad9Image(node.attribs.src ?? "", articleURL)
    if (!src) return ""
    return `<img src="${escapeHtml(src)}" alt="${escapeHtml(node.attribs.alt ?? "")}" loading="lazy" referrerpolicy="no-referrer">`
  }
  const inner = node.children.map(child => cleanNode(child, base, depth + 1, newsletterImages, articleURL)).join("")
  if (!readable.has(node.name)) return inner
  if (voidElement.has(node.name)) return `<${node.name}>`
  const href = node.name === "a" ? publicUrl(node.attribs.href, base) : undefined
  const attributes = href ? ` href="${escapeHtml(href.href)}" rel="noopener noreferrer" target="_blank"` : ""
  return `<${node.name}${attributes}>${inner}</${node.name}>`
}

const teaserLink = /<p>\s*<a href="([^"]+)" rel="noopener noreferrer" target="_blank">\s*Read more\s*<\/a>\s*<\/p>$/u

const page = (value: string) => {
  const url = publicUrl(value)
  if (url) url.search = url.hash = ""
  return url?.href
}

/** True when an article's feed version is only a preview ending in a link to the full page. */
export function isTeaser(html: string, url: string): boolean {
  const href = teaserLink.exec(html.trim())?.[1]
  const target = href ? page(href) : undefined
  return Boolean(target) && target === page(url)
}

function articleHtml(content: XmlNode | undefined, atom: boolean, articleURL: string): string {
  if (!content) return ""
  const text = nodeText(content)
  let html: string
  if (children(content).length) {
    html = content.parts.map(part => typeof part === "string" ? escapeHtml(part) : serializeXml(part)).join("")
  } else if (atom && !["html", "xhtml"].includes(content.attributes.type)) {
    html = `<p>${escapeHtml(text.slice(0, MAX_ARTICLE)).replaceAll("\n", "<br>")}</p>`
  } else {
    html = text
  }
  const doc = parseDocument(html.slice(0, MAX_ARTICLE))
  return doc.children.map(node => cleanNode(node, content.base, 0, false, articleURL)).join("").slice(0, MAX_ARTICLE).trim()
}

function htmlLink(node: XmlNode): string {
  const link = children(node, "link", "atom:link")
    .find(link => (!link.attributes.rel || link.attributes.rel === "alternate") &&
      (!link.attributes.type || link.attributes.type === "text/html" || link.attributes.type === "application/xhtml+xml"))
  return link ? publicUrl(link.attributes.href || nodeText(link).trim(), link.base)?.href ?? "" : ""
}

function declaredImage(src: string, articleURL: string): string | undefined {
  const article = publicUrl(articleURL)
  const target = publicUrl(src)
  if (article?.origin === "https://quad9.net") return quad9Image(src, articleURL)
  if (target?.protocol !== "https:" || target.search || target.hash) return
  if (article?.origin === "https://www.youtube.com") {
    const video = article.pathname === "/watch" ? article.searchParams.get("v") ?? "" : /^\/(?:shorts|live)\/([A-Za-z0-9_-]{11})$/.exec(article.pathname)?.[1] ?? ""
    if (/^[A-Za-z0-9_-]{11}$/.test(video) && /^i(?:[1-4])?\.ytimg\.com$/.test(target.hostname) &&
        target.pathname.startsWith("/vi/" + video + "/") &&
        /^\/vi\/[A-Za-z0-9_-]{11}\/[a-z0-9_]+\.jpg$/i.test(target.pathname)) return target.href
  }
  return
}

function mediaFields(row: XmlNode, articleURL: string): { description: string; images: string[]; attachments: string[]; enclosures: Enclosure[] } {
  const groups = [row, ...children(row, "media:group")]
  const media = groups.flatMap(group => children(group, "media:content"))
  const containers = [...groups, ...media]
  const description = containers.map(group => child(group, "media:description")).find(Boolean)
  const thumbnails = containers.flatMap(group => children(group, "media:thumbnail"))
  const enclosureNodes = [...children(row, "enclosure"), ...children(row, "link").filter(node => node.attributes.rel === "enclosure"), ...media]
  const enclosures: Enclosure[] = []
  const imageSources = [...thumbnails, ...enclosureNodes.filter(node => node.attributes.type?.startsWith("image/") || node.attributes.medium === "image")]
  const images = new Set<string>()
  const attachments = new Set<string>()
  for (const node of imageSources) {
    const dims = [node.attributes.width, node.attributes.height]
    if (dims.some(value => value && /^\d+$/.test(value) && Number(value) <= 32)) continue
    const href = publicUrl(node.attributes.url || node.attributes.href || "", node.base)
    if (href?.protocol !== "https:") continue
    const image = declaredImage(href.href, articleURL)
    if (image) images.add(image)
    // Do not load arbitrary third-party images automatically. Explicitly declared images remain accessible by link.
    else if (node.name !== "media:thumbnail" && !/pixel|beacon|tracking|1x1/i.test(href.pathname)) attachments.add(href.href)
    if (images.size >= 4 || attachments.size >= 8) break
  }
  for (const node of enclosureNodes) {
    const href = publicUrl(node.attributes.url || node.attributes.href || "", node.base)
    const type = (node.attributes.type ?? "").split(";")[0].toLowerCase()
    if (href?.protocol !== "https:") continue
    if (!/^(?:audio|video|image)\/[a-z0-9.+-]+$/.test(type)) {
      if (node.name === "enclosure" || node.name === "link") {
        if (attachments.size < 8) attachments.add(href.href)
      }
      continue
    }
    if (type.startsWith("image/") && !images.has(href.href)) continue
    if (enclosures.some(item => item.href === href.href)) continue
    const length = Number(node.attributes.length ?? node.attributes.filesize)
    enclosures.push({ href: href.href, type, ...(Number.isSafeInteger(length) && length >= 0 ? { length } : {}) })
    if (!type.startsWith("image/") && attachments.size < 8) attachments.add(href.href)
    if (enclosures.length >= 8) break
  }
  const html = description ? (description.attributes.type === "html"
    ? articleHtml(description, false, articleURL)
    : articleHtml(description, true, articleURL)) : ""
  return { description: html, images: [...images], attachments: [...attachments], enclosures }
}

async function parseFeed(xml: string, url: string): Promise<Metadata> {
  const root = xmlTree(xml, url)
  const atom = root?.name === "feed"
  const channel = atom ? root : root?.name === "rss" || root?.name === "rdf:rdf" ? child(root, "channel") : undefined
  if (!channel) throw new Error("The URL did not return an RSS or Atom feed.")
  const entries: Entry[] = []
  const seen = new Set<string>()
  const rows = root.name === "rdf:rdf" ? children(root, "item") : children(channel, atom ? "entry" : "item")
  for (const row of rows.slice(0, MAX_ENTRIES)) {
    const title = titleText(child(row, "title"))
    const guidNode = child(row, "guid")
    const guidLink = guidNode && guidNode.attributes.isPermaLink?.toLowerCase() !== "false" ? publicUrl(nodeText(guidNode).trim())?.href : undefined
    const url = htmlLink(row) || (!atom ? guidLink ?? "" : "")
    const rawDate = nodeText(child(row, "pubdate", "published", "date", "dc:date") ?? child(row, "updated")).trim()
    const parsedDate = Date.parse(rawDate)
    const published = Number.isFinite(parsedDate) && parsedDate >= 0 ? Math.floor(parsedDate / 1000) : null
    const authorNode = child(row, "author", "dc:creator", "creator") ?? (atom ? child(channel, "author") : undefined)
    const author = authorNode ? titleText(child(authorNode, "name") ?? authorNode) : ""
    const rawGuid = nodeText(child(row, atom ? "id" : "guid")).trim()
    const guid = rawGuid.length > 1_500 ? `hash:${await hexHash(rawGuid)}`
      : rawGuid ? `id:${rawGuid}`
      : url ? `url:${url}`
      : `fallback:${await hexHash(JSON.stringify([title, rawDate, author, nodeText(child(row, "description", "summary")).slice(0, 500)]))}`
    if (seen.has(guid)) continue
    seen.add(guid)
    const content = atom ? child(row, "content") : child(row, "content:encoded", "encoded")
    const fallback = child(row, "description", "summary")
    const body = articleHtml(content, atom, url) || articleHtml(fallback, atom, url)
    const media = mediaFields(row, url)
    const main = body || media.description
    const graphics = media.images.filter(src => !main.includes(escapeHtml(src))).map(src => `<img src="${escapeHtml(src)}" alt="" loading="lazy" referrerpolicy="no-referrer">`).join("")
    const links = media.attachments.filter(src => !main.includes(escapeHtml(src))).map(src => `<p><a href="${escapeHtml(src)}" rel="noopener noreferrer" target="_blank">Open attachment</a></p>`).join("")
    const html = graphics + main + links
    entries.push({ guid, title: title || "Untitled", url, author, published, html: html.slice(0, MAX_ARTICLE), enclosures: media.enclosures })
  }
  const iconNode = atom ? child(channel, "icon", "logo") : child(child(channel, "image") ?? channel, "url")
  const icon = publicUrl(nodeText(iconNode).trim(), iconNode?.base ?? url)
  return { title: titleText(child(channel, "title")) || new URL(url).hostname, site: htmlLink(channel),
    icon: icon?.protocol === "https:" ? icon.href : "", entries, complete: rows.length <= MAX_ENTRIES }
}

export async function fetchFeed(url: string, etag?: string | null, modified?: string | null): Promise<Snapshot> {
  const headers = new Headers({
    accept: "application/atom+xml, application/rss+xml, application/xml, text/xml, */*;q=0.1",
    "user-agent": "PrivateRSSReader/1.0",
  })
  if (etag) headers.set("if-none-match", etag)
  if (modified) headers.set("if-modified-since", modified)
  const signal = AbortSignal.timeout(8_000)
  let target = feedUrl(url)
  for (let hop = 0; hop <= 3; hop++) {
    const response = await fetch(target, { headers, signal, redirect: "manual" })
    if (response.status === 304 && (etag || modified)) return { status: "unchanged" }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const redirect = publicUrl(response.headers.get("location") ?? "", target)
      await response.body?.cancel()
      if (redirect?.protocol !== "https:" || hop === 3) throw new Error("Feed redirect was rejected.")
      redirect.hash = ""
      target = redirect.href
      continue
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`Feed returned HTTP ${response.status}.`)
    }
    const xml = await boundedText(response, MAX_FEED_BYTES, "Feed is larger than 10 MiB.")
    return {
      status: "updated",
      ...await parseFeed(xml, target),
      etag: response.headers.get("etag")?.slice(0, 1_024) ?? null,
      modified: response.headers.get("last-modified")?.slice(0, 256) ?? null,
    }
  }
  throw new Error("Too many feed redirects.")
}

const MAX_ICON_PAGE = 256 * 1024
const MAX_ICON_BYTES = 64 * 1024
const redirects = new Set([301, 302, 303, 307, 308])
export interface FeedIcon {
  type: string
  data: ArrayBuffer
}

function sniffImage(bytes: Uint8Array): string | undefined {
  const ascii = (start: number, length: number) => String.fromCharCode(...bytes.subarray(start, start + length))
  if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") return "image/webp"
  if (ascii(0, 8) === "\u0089PNG\r\n\u001a\n") return "image/png"
  if (ascii(0, 3) === "\u00ff\u00d8\u00ff") return "image/jpeg"
  if (["GIF87a", "GIF89a"].includes(ascii(0, 6))) return "image/gif"
}

function iconLinks(html: string, base: string): string[] {
  const links = DomUtils.findAll(node => node.type === "tag" && node.name === "link", parseDocument(html).children)
  const candidates = links.flatMap(link => {
    const rel = (link.attribs.rel ?? "").toLowerCase().split(/\s+/)
    if (!rel.some(name => name.includes("icon")) || rel.includes("mask-icon")) return []
    const sizes = Array.from((link.attribs.sizes ?? "").matchAll(/(\d+)x(\d+)/g), match => Math.max(Number(match[1]), Number(match[2])))
    const rank = Math.max(0, ...sizes) || (rel.some(name => name.startsWith("apple-touch-icon")) ? 180 : 32)
    return link.attribs.href ? [{ href: link.attribs.href, rank }] : []
  })
  return candidates.sort((a, b) => b.rank - a.rank)
    .map(candidate => publicUrl(candidate.href, base)?.href).filter((href): href is string => Boolean(href))
}

const channelPath = /^\/channel\/UC[A-Za-z0-9_-]{22}\/?$/
const avatarHosts = new Set(["yt3.googleusercontent.com", "yt3.ggpht.com"])

function youtubeChannelAvatar(html: string, page: URL): string | undefined {
  const document = parseDocument(html).children
  const meta = DomUtils.findAll(node => node.type === "tag" && node.name === "meta", document)
  const canonical = meta.find(el => el.attribs.property === "og:url")?.attribs.content
  const canonicalURL = publicUrl(canonical ?? "")
  if (canonicalURL?.origin !== page.origin || canonicalURL.pathname.replace(/\/$/, "") !== page.pathname.replace(/\/$/, "")) return
  const image = publicUrl(meta.find(el => el.attribs.property === "og:image")?.attribs.content ?? "")
  if (image?.protocol !== "https:" || !avatarHosts.has(image.hostname) || image.search || image.hash ||
      !/^\/(?:ytc\/|a-\/)?[A-Za-z0-9_-]+(?:=s\d+[A-Za-z0-9_-]*)?$/.test(image.pathname)) return
  image.pathname = image.pathname.replace(/=s\d+[A-Za-z0-9_-]*$/, "") + "=s96-c-k-c0x00ffffff-no-rj"
  return image.href
}

async function download(target: string, accept: string, limit: number): Promise<{ url: string; bytes: Uint8Array }> {
  for (let hop = 0; hop <= 3; hop++) {
    const response = await fetch(target, {
      headers: { accept, "user-agent": "PrivateRSSReader/1.0" },
      signal: AbortSignal.timeout(8_000),
      redirect: "manual",
    })
    if (redirects.has(response.status)) {
      const redirect = publicUrl(response.headers.get("location") ?? "", target)
      await response.body?.cancel()
      if (redirect?.protocol !== "https:") throw new Error("Icon redirect was rejected.")
      redirect.hash = ""
      target = redirect.href
      continue
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`Icon host returned HTTP ${response.status}.`)
    }
    return { url: target, bytes: new Uint8Array(await boundedBytes(response, limit, "Icon response is too large.")) }
  }
  throw new Error("Too many icon redirects.")
}

async function downloadIcon(link: string, allowedHosts?: Set<string>): Promise<FeedIcon | undefined> {
  const target = publicUrl(link)
  if (target?.protocol !== "https:") return
  try {
    const { url, bytes } = await download(target.href, "image/png,image/jpeg,image/webp,image/gif", MAX_ICON_BYTES)
    if (allowedHosts && !allowedHosts.has(new URL(url).hostname)) return
    const type = sniffImage(bytes)
    if (type) return { type, data: bytes.buffer as ArrayBuffer }
  } catch {}
}

export async function fetchIcon(site: string, declared = ""): Promise<FeedIcon | undefined> {
  if (declared) {
    const icon = await downloadIcon(declared)
    if (icon) return icon
  }
  const page = publicUrl(site)
  if (!page) return
  let links: string[]
  const youtube = page.origin === "https://www.youtube.com" && channelPath.test(page.pathname)
  try {
    // Official YouTube channel pages are larger than ordinary favicon pages.
    const { url, bytes } = await download(page.href, "text/html", youtube ? 4 * 1024 * 1024 : MAX_ICON_PAGE)
    const html = new TextDecoder().decode(bytes)
    if (youtube && new URL(url).origin === page.origin) {
      const avatar = youtubeChannelAvatar(html, page)
      const icon = avatar ? await downloadIcon(avatar, avatarHosts) : undefined
      if (icon) return icon
    }
    links = iconLinks(html, url)
  } catch {
    return
  }
  for (const link of links) {
    const icon = await downloadIcon(link)
    if (icon) return icon
  }
}
