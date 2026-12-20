// Small request bodies read with a byte cap, for routes that must never buffer up to the server-wide limit.

/**
 * The body as raw bytes, or undefined once it passes `limit` bytes. Reads the stream itself, so a chunked body with no
 * Content-Length is cut off at the limit instead of buffered up to the server-wide cap.
 */
export async function readBodyBytesCapped(request: Request, limit: number): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (!request.body) return new Uint8Array(0)
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > limit) {
        await reader.cancel().catch(() => {})
        return undefined
      }
      if (value.byteLength > 0) chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const out = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

const bodyDecoder = new TextDecoder()

export async function readBodyCapped(request: Request, limit: number): Promise<string | undefined> {
  const bytes = await readBodyBytesCapped(request, limit)
  return bytes === undefined ? undefined : bodyDecoder.decode(bytes)
}
