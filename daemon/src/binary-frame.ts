export const BINARY_FRAME_MAGIC = Buffer.from([0x00, 0x52, 0x42, 0x31]) // "\0RB1"
export const MAX_BINARY_HEADER_BYTES = 64 * 1024

export const BINARY_PAYLOAD = Symbol("rudder.binaryPayload")

export function attachBinaryPayload<T extends object>(value: T, payload: Uint8Array): T {
  (value as Record<symbol, unknown>)[BINARY_PAYLOAD] = payload
  return value
}

export function takeBinaryPayload(value: unknown): Uint8Array | undefined {
  if (!value || typeof value !== "object") return undefined
  const bag = value as Record<symbol, unknown>
  const payload = bag[BINARY_PAYLOAD]
  if (payload === undefined) return undefined
  delete bag[BINARY_PAYLOAD]
  return payload instanceof Uint8Array ? payload : undefined
}

export function isBinaryFrame(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === BINARY_FRAME_MAGIC[0] &&
    bytes[1] === BINARY_FRAME_MAGIC[1] &&
    bytes[2] === BINARY_FRAME_MAGIC[2] &&
    bytes[3] === BINARY_FRAME_MAGIC[3]
  )
}

export function encodeBinaryFrame(header: unknown, payload: Uint8Array): Buffer {
  const headerBytes = Buffer.from(JSON.stringify(header), "utf8")
  if (headerBytes.byteLength === 0 || headerBytes.byteLength > MAX_BINARY_HEADER_BYTES) {
    throw new Error(`binary frame header size ${headerBytes.byteLength} out of range`)
  }
  const out = Buffer.allocUnsafe(8 + headerBytes.byteLength + payload.byteLength)
  BINARY_FRAME_MAGIC.copy(out, 0)
  out.writeUInt32BE(headerBytes.byteLength, 4)
  headerBytes.copy(out, 8)
  Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).copy(out, 8 + headerBytes.byteLength)
  return out
}

export function decodeBinaryFrame(bytes: Uint8Array): { headerText: string; payload: Uint8Array } {
  if (bytes.byteLength < 8 || !isBinaryFrame(bytes)) {
    throw new Error("not a binary attachment frame")
  }
  const headerLen = Buffer.from(bytes.buffer, bytes.byteOffset, 8).readUInt32BE(4)
  if (headerLen === 0 || headerLen > MAX_BINARY_HEADER_BYTES || 8 + headerLen > bytes.byteLength) {
    throw new Error(`binary frame header length ${headerLen} out of range`)
  }
  const headerText = Buffer.from(bytes.buffer, bytes.byteOffset + 8, headerLen).toString("utf8")
  const payload = bytes.subarray(8 + headerLen)
  return { headerText, payload }
}
