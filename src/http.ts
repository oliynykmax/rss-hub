export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message)
  }
}

export const plain = (body: string, status = 200, headers?: HeadersInit) => {
  const result = new Headers(headers)
  result.set("content-type", "text/plain; charset=utf-8")
  return new Response(body, { status, headers: result })
}

export const json = (body: unknown, status = 200) => Response.json(body, { status })

export async function boundedText(
  input: Request | Response,
  limit: number,
  message = "Request is too large.",
): Promise<string> {
  const stream = input.body
  if (Number(input.headers.get("content-length")) > limit) {
    await stream?.cancel()
    throw new HttpError(413, message)
  }
  if (!stream) return ""
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let size = 0
  let text = ""
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return text + decoder.decode()
      size += value.byteLength
      if (size > limit) {
        await reader.cancel()
        throw new HttpError(413, message)
      }
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    reader.releaseLock()
  }
}

export async function boundedBytes(input: Response, limit: number, message = "Response is too large."): Promise<ArrayBuffer> {
  if (Number(input.headers.get("content-length")) > limit) {
    await input.body?.cancel()
    throw new HttpError(413, message)
  }
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of input.body ?? []) {
    size += chunk.byteLength
    if (size > limit) {
      await input.body?.cancel()
      throw new HttpError(413, message)
    }
    chunks.push(chunk)
  }
  const bytes = new Uint8Array(size)
  for (let offset = 0, index = 0; index < chunks.length; index++) {
    bytes.set(chunks[index], offset)
    offset += chunks[index].byteLength
  }
  return bytes.buffer
}

export function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;")
}

export function encodeHex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("")
}

export async function hexHash(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))
  return encodeHex(new Uint8Array(digest))
}
