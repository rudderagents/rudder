import { type CipherState, NoiseError } from "./noise"

/**
 * Inner framing (the relay design notes): one app frame (the JSON text of /v1/ws) becomes one or more Noise
 * transport messages. Each plaintext is a flag byte (bit 0 = FIN, last chunk) followed by at most CHUNK_BYTES of the
 * frame's UTF-8. 1 + 65,000 + 16-byte tag stays under Noise's 65,535-byte message cap.
 *
 * Bit 1 (DEFLATE) marks every chunk of a frame whose bytes are raw DEFLATE of the JSON text. The daemon sends it only
 * to a phone whose hello negotiated `deflate`; phones never send it, so the daemon's Reassembler still refuses it.
 */
export const CHUNK_BYTES = 65_000
export const MAX_FRAME_BYTES = 16 * 1024 * 1024
const FIN = 0x01
export const DEFLATE = 0x02
export const FLAG_LANE_SHIFT = 2
export const FLAG_LANE_MASK = 0x0C
export const LANE_COUNT = 3
export const MUX_CHUNK_BYTES = 16 * 1024
const VALID_EXTRA_FLAGS = DEFLATE | FLAG_LANE_MASK
const EMPTY = Buffer.alloc(0)

function assertLane(flags: number): number {
  const lane = (flags & FLAG_LANE_MASK) >>> FLAG_LANE_SHIFT
  if (lane >= LANE_COUNT) throw new NoiseError(`invalid chunk lane ${lane}`)
  return lane
}

/** Plaintext chunks for one frame, before encryption; `flags` is set on every chunk, FIN only on the last. */
export function chunkFrame(frame: Buffer, chunkBytes = CHUNK_BYTES, flags = 0): Buffer[] {
  if (!Number.isInteger(chunkBytes) || chunkBytes < 1 || chunkBytes > CHUNK_BYTES) {
    throw new NoiseError(`invalid chunkBytes ${chunkBytes}; expected 1..=${CHUNK_BYTES}`)
  }
  if ((flags & ~VALID_EXTRA_FLAGS) !== 0) throw new NoiseError(`invalid chunk flags ${flags}`)
  assertLane(flags)
  if (frame.byteLength > MAX_FRAME_BYTES) throw new NoiseError(`frame is ${frame.byteLength} bytes, over ${MAX_FRAME_BYTES}`)
  const chunks: Buffer[] = []
  let offset = 0
  do {
    const end = Math.min(frame.byteLength, offset + chunkBytes)
    chunks.push(Buffer.concat([Buffer.from([flags | (end === frame.byteLength ? FIN : 0)]), frame.subarray(offset, end)]))
    offset = end
  } while (offset < frame.byteLength)
  return chunks
}

type LaneSlot = { parts: Buffer[]; size: number }

/** Rejoins chunks into frames across 3 lanes; refuses a frame that grows past MAX_FRAME_BYTES or a chunk without its flag byte. */
export class Reassembler {
  private readonly lanes: [LaneSlot, LaneSlot, LaneSlot] = [
    { parts: [], size: 0 },
    { parts: [], size: 0 },
    { parts: [], size: 0 },
  ]
  private totalSize = 0

  private resetAll(): void {
    for (const lane of this.lanes) {
      lane.parts = []
      lane.size = 0
    }
    this.totalSize = 0
  }

  push(chunk: Buffer): Buffer | null {
    if (chunk.byteLength < 1) {
      this.resetAll()
      throw new NoiseError("chunk without its flag byte")
    }
    const flags = chunk[0]!
    if ((flags & ~(FIN | FLAG_LANE_MASK)) !== 0) {
      this.resetAll()
      throw new NoiseError(`unknown chunk flags ${flags}`)
    }
    let laneIdx: number
    try {
      laneIdx = assertLane(flags)
    } catch (error) {
      this.resetAll()
      throw error
    }
    const slot = this.lanes[laneIdx]!
    const body = chunk.subarray(1)
    if ((flags & FIN) !== 0 && slot.parts.length === 0) {
      if (this.totalSize + body.byteLength > MAX_FRAME_BYTES) {
        this.resetAll()
        throw new NoiseError(`frame over ${MAX_FRAME_BYTES} bytes`)
      }
      return body
    }
    this.totalSize += body.byteLength
    slot.size += body.byteLength
    if (this.totalSize > MAX_FRAME_BYTES) {
      this.resetAll()
      throw new NoiseError(`frame over ${MAX_FRAME_BYTES} bytes`)
    }
    slot.parts.push(Buffer.from(body))
    if ((flags & FIN) === 0) return null
    const frame = Buffer.concat(slot.parts)
    this.totalSize = Math.max(0, this.totalSize - slot.size)
    slot.parts = []
    slot.size = 0
    return frame
  }
}

/** An established channel: seals frames into Noise messages and opens messages back into frames. */
export class SecureChannel {
  private readonly reassembler = new Reassembler()

  constructor(
    private readonly sendCipher: CipherState,
    private readonly receiveCipher: CipherState,
  ) {}

  seal(frame: string | Buffer, flags = 0): Buffer[] {
    const bytes = typeof frame === "string" ? Buffer.from(frame, "utf8") : frame
    const batched = this.sendCipher.sealChunksNative(bytes, CHUNK_BYTES, flags)
    if (batched) return batched
    return chunkFrame(bytes, CHUNK_BYTES, flags).map((chunk) => this.sendCipher.encrypt(EMPTY, chunk))
  }

  /** Seals one plaintext chunk (already prefixed with flag byte) right at send time so nonces match wire order. */
  sealChunk(chunk: Buffer): Buffer {
    return this.sendCipher.encrypt(EMPTY, chunk)
  }

  /** The whole frame once its FIN chunk arrives, else null. Throws on a message that does not authenticate. */
  open(message: Buffer): Buffer | null {
    return this.reassembler.push(this.receiveCipher.decrypt(EMPTY, message))
  }

  close(): void {
    this.sendCipher.close()
    this.receiveCipher.close()
  }
}
