export async function relayNewsletter(from: string, raw: Uint8Array<ArrayBuffer>, secret?: string, send: typeof fetch = fetch): Promise<void> {
  if (!secret) throw new Error("Newsletter relay not configured")
  const response = await send("https://rss.oliinyk.dev/internal/newsletter-delivery", {
    method: "POST",
    redirect: "error",
    headers: {
      authorization: "Bearer " + secret,
      "content-type": "message/rfc822",
      "x-rss-envelope-from": encodeURIComponent(from),
    },
    body: raw,
  })
  if (response.status !== 204) throw new Error("Newsletter relay temporarily unavailable")
}
