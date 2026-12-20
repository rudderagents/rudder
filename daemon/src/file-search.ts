/**
 * Whether the bytes of `stream` contain `needle` (UTF-8), reading one chunk at a time: only the chunk and the tail of
 * the one before it (a needle can straddle the cut) are held, never the whole input.
 */
export async function streamContains(stream: AsyncIterable<Uint8Array>, needle: string): Promise<boolean> {
  const target = Buffer.from(needle, "utf8")
  if (target.length === 0) return true
  const overlap = target.length - 1
  let carry = Buffer.alloc(0)
  for await (const chunk of stream) {
    if (chunk.byteLength === 0) continue
    const view = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    if (carry.length > 0) {
      const head = view.subarray(0, Math.min(view.length, overlap))
      if (Buffer.concat([carry, head]).indexOf(target) !== -1) return true
    }
    if (view.indexOf(target) !== -1) return true
    if (overlap === 0) continue
    if (view.length >= overlap) {
      carry = Buffer.from(view.subarray(view.length - overlap))
    } else {
      const joined = Buffer.concat([carry, view])
      carry = joined.length > overlap ? Buffer.from(joined.subarray(joined.length - overlap)) : joined
    }
  }
  return false
}

/** `streamContains` over the file at `path`; false when it can't be read (said in the log, review3-1117). */
export async function fileContains(path: string, needle: string): Promise<boolean> {
  const file = Bun.file(path)
  if (!(await file.exists())) return false
  try {
    return await streamContains(file.stream(), needle)
  } catch (error) {
    console.warn(`rudderd: searching ${path} failed:`, error instanceof Error ? error.message : error)
    return false
  }
}
