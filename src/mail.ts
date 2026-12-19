import { DomUtils, parseDocument } from "htmlparser2"
import PostalMime from "postal-mime"
import { cleanNode, MAX_ARTICLE, publicUrl } from "./feed"

export const MAX_RAW_BYTES = 2 * 1024 * 1024
const MAX_LINKS = 60

export interface MailArticle {
  key: string
  title: string
  html: string
  published: number | null
  links: string[]
}

const decode = (content: unknown) =>
  typeof content === "string" ? content : content instanceof ArrayBuffer ? new TextDecoder().decode(content)
  : ArrayBuffer.isView(content) ? new TextDecoder().decode(content) : ""

function base64JSON(token: string): unknown {
  const base64 = token.replaceAll("-", "+").replaceAll("_", "/").padEnd(Math.ceil(token.length / 4) * 4, "=")
  try {
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(base64), char => char.charCodeAt(0))))
  } catch {
    return
  }
}

function redirectTarget(href: string): string | undefined {
  let url: URL
  try {
    url = new URL(href)
  } catch {
    return
  }
  if (url.hostname !== "substack.com" || !url.pathname.startsWith("/redirect/")) return
  const tokens = [url.pathname.split("/")[3]?.split(".")[0], url.searchParams.get("j")]
  for (const token of tokens.filter((value): value is string => Boolean(value))) {
    const data = base64JSON(token)
    const target = data && typeof data === "object" ? (data as Record<string, unknown>).e : undefined
    if (typeof target === "string" && target.startsWith("https://")) return target
  }
}

function articleLinks(doc: ReturnType<typeof parseDocument>): string[] {
  const links: string[] = []
  const add = (value: string | undefined) => {
    const url = publicUrl(value ?? "")
    if (url) {
      url.search = ""
      url.hash = ""
      if (!links.includes(url.href) && links.length < MAX_LINKS) links.push(url.href)
    }
  }
  const canonical = DomUtils.findOne(node => node.type === "tag" && node.name === "link" &&
    (node.attribs.rel ?? "").toLowerCase().split(/\s+/).includes("canonical"), doc.children)
  add(canonical?.attribs.href ?? "")
  for (const anchor of DomUtils.findAll(node => node.type === "tag" && node.name === "a", doc.children).slice(0, 400)) {
    add(redirectTarget(anchor.attribs.href ?? ""))
    add(anchor.attribs.href ?? "")
  }
  return links
}

// Newsletter mail uses tables for padding and columns. Keep data tables with
// explicit headers, but render layout rows/cells as normal flowing blocks.
function mailBody(doc: ReturnType<typeof parseDocument>, base: string): string {
  const layouts = new Set(DomUtils.findAll(node => node.name === "table", doc.children).filter(table => {
    const role = table.attribs.role?.toLowerCase()
    return role === "presentation" || role === "none" ||
      Boolean(DomUtils.findOne(node => node.name === "table", table.children)) ||
      !DomUtils.findOne(node => node.name === "th" || node.name === "caption", table.children)
  }))
  const tableParts = new Set(["table", "thead", "tbody", "tfoot", "tr", "td", "th", "caption"])
  for (const node of DomUtils.findAll(node => tableParts.has(node.name) || node.name === "blockquote", doc.children).reverse()) {
    if (node.name === "blockquote") {
      if ((node.attribs.class ?? "").split(/\s+/u).includes("gmail_quote") || node.attribs.type === "cite") node.name = "div"
      continue
    }
    let table = node
    while (table.name !== "table" && table.parent?.type === "tag") table = table.parent
    if (layouts.has(table)) node.name = "div"
  }
  const hasClasses = (node: { attribs?: Record<string, string> }, ...classes: string[]) =>
    classes.every(name => (node.attribs?.class ?? "").split(/\s+/u).includes(name))
  const articleBodies = DomUtils.findAll(node => {
    if (!hasClasses(node, "body", "markup")) return false
    for (let parent = node.parent; parent?.type === "tag"; parent = parent.parent) {
      if (hasClasses(parent, "post", "typography")) return true
    }
    return false
  }, doc.children)
  const article = articleBodies.sort((a, b) => DomUtils.textContent(b).length - DomUtils.textContent(a).length)[0]
  const nodes = article ? article.children : doc.children
  return nodes.map(node => cleanNode(node, base, 0, true)).join("").slice(0, MAX_ARTICLE).trim()
}

export function normalizeStoredMail(html: string, url: string): string {
  return mailBody(parseDocument(html), url)
}

export async function mailArticle(raw: ArrayBuffer | string): Promise<MailArticle | undefined> {
  let email = await PostalMime.parse(raw)
  if (!email.html) {
    const forwarded = email.attachments.find(attachment => attachment.mimeType === "message/rfc822")
    if (forwarded) email = await PostalMime.parse(decode(forwarded.content))
  }
  const html = email.html
  if (!html) return
  const doc = parseDocument(html)
  const links = articleLinks(doc)
  const time = Date.parse(email.date ?? "")
  return {
    key: email.messageId ? `email:${email.messageId}` : "",
    title: (email.subject ?? "").replace(/^(?:(?:fwd|re|fw)\s*:\s*)+/giu, "").replace(/\s+/gu, " ").trim().slice(0, 500) || "Untitled",
    html: mailBody(doc, links[0] ?? ""),
    published: Number.isFinite(time) && time > 0 ? Math.floor(time / 1000) : null,
    links,
  }
}
