import { describe, expect, test } from "bun:test"
import { DEFLATE, FLAG_LANE_MASK, FLAG_LANE_SHIFT, MUX_CHUNK_BYTES, Reassembler, chunkFrame } from "./frame"
import { LANE_P0, LANE_P1, LANE_P2, SocketPriorityQueue, eventPriority, rpcPriority } from "./priority-queue"

describe("priority-queue", () => {
  test("classifies RPC and event lanes", () => {
    expect(rpcPriority("hello")).toBe(LANE_P0)
    expect(rpcPriority("interest.set")).toBe(LANE_P0)
    expect(rpcPriority("session.open")).toBe(LANE_P0)
    expect(rpcPriority("events.replay")).toBe(LANE_P1)
    expect(rpcPriority("session.directorySync")).toBe(LANE_P1)
    expect(rpcPriority("message.changes")).toBe(LANE_P2)
    expect(rpcPriority("file.read")).toBe(LANE_P2)
    expect(eventPriority("session.upsert")).toBe(LANE_P1)
    expect(eventPriority("permission.ask")).toBe(LANE_P1)
    expect(eventPriority("message.append")).toBe(LANE_P1)
    expect(eventPriority("session.tail")).toBe(LANE_P1)
  })

  test("P0 preempts a 200 KiB P1 frame at the next 16 KiB boundary while keeping nonce order", async () => {
    const emitted: Array<{ nonce: number; lane: number; fin: boolean; bytes: number }> = []
    let nonce = 0
    const ticks: Array<() => void> = []
    let queue!: SocketPriorityQueue

    const p1Payload = Buffer.alloc(200 * 1024, 0x41)
    const p0Payload = Buffer.from('{"v":1,"id":"open-1","type":"result"}', "utf8")
    const reassembler = new Reassembler()
    const completed: Buffer[] = []
    let p0Injected = false

    queue = new SocketPriorityQueue(
      {
        sendPlaintextChunk(chunk: Buffer) {
          const flags = chunk[0]!
          const lane = (flags & FLAG_LANE_MASK) >>> FLAG_LANE_SHIFT
          const fin = (flags & 0x01) !== 0
          emitted.push({ nonce, lane, fin, bytes: chunk.byteLength - 1 })
          nonce += 1
          const frame = reassembler.push(chunk)
          if (frame) completed.push(frame)
          if (!p0Injected && emitted.length === 2) {
            p0Injected = true
            void queue.enqueue(p0Payload, 0, LANE_P0)
          }
          return true
        },
        getBufferedAmount() {
          return 0
        },
      },
      {
        scheduleTick: (fn) => ticks.push(fn),
      },
    )

    const p1Done = queue.enqueue(p1Payload, 0, LANE_P1, MUX_CHUNK_BYTES)
    while (ticks.length > 0) {
      ticks.shift()!()
      await Promise.resolve()
    }
    expect(await p1Done).toBe(true)
    expect(emitted.map((e) => e.nonce)).toEqual(Array.from({ length: emitted.length }, (_, i) => i))

    const p0Idx = emitted.findIndex((e) => e.lane === LANE_P0)
    expect(p0Idx).toBe(2)
    expect(emitted[0]!.lane).toBe(LANE_P1)
    expect(emitted[0]!.bytes).toBe(MUX_CHUNK_BYTES)
    expect(emitted[1]!.lane).toBe(LANE_P1)
    expect(completed[0]!.equals(p0Payload)).toBe(true)
    expect(completed[1]!.equals(p1Payload)).toBe(true)
  })

  test("reassembler rejects lane 3, DEFLATE from client, and enforces shared cap", () => {
    expect(() => chunkFrame(Buffer.from("x"), 16, 3 << FLAG_LANE_SHIFT)).toThrow()
    expect(chunkFrame(Buffer.from("x"), 16, DEFLATE | (LANE_P2 << FLAG_LANE_SHIFT))[0]![0]).toBe(
      0x01 | DEFLATE | (LANE_P2 << FLAG_LANE_SHIFT),
    )

    const r = new Reassembler()
    expect(() => r.push(Buffer.from([0x0C | 0x01, 0x61]))).toThrow()
    expect(() => r.push(Buffer.from([DEFLATE | 0x01, 0x61]))).toThrow()
  })

  test("300 queued P1 replay frames stay strictly FIFO without overflow while P0 preempts", async () => {
    const ticks: Array<() => void> = []
    const reassembler = new Reassembler()
    const order: string[] = []
    const queue = new SocketPriorityQueue(
      {
        sendPlaintextChunk(chunk: Buffer) {
          const frame = reassembler.push(chunk)
          if (frame) order.push(frame.toString("utf8"))
          return true
        },
        getBufferedAmount: () => 0,
      },
      {
        maxDepth: 4096,
        scheduleTick: (fn) => ticks.push(fn),
      },
    )

    const promises: Array<Promise<boolean>> = []
    for (let i = 0; i < 300; i += 1) {
      promises.push(queue.enqueue(Buffer.from(`ev:${i}`, "utf8"), 0, LANE_P1))
    }
    promises.push(queue.enqueue(Buffer.from("rpc:open", "utf8"), 0, LANE_P0))

    while (ticks.length > 0) {
      ticks.shift()!()
      await Promise.resolve()
    }
    const results = await Promise.all(promises)
    expect(results.every(Boolean)).toBe(true)
    expect(order[0]).toBe("rpc:open")
    expect(order.slice(1)).toEqual(Array.from({ length: 300 }, (_, i) => `ev:${i}`))
  })
})
