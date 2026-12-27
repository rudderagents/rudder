import { randomBytes } from "node:crypto"
import { isBinaryFrame } from "../binary-frame"
import { DEFLATE, SecureChannel } from "./frame"
import { closePayload, encodeMux, type OpenInfo, RelayClose } from "./mux"
import { NoiseHandshake, pairingPsk, relayPrologue, relayPsk } from "./noise"
import type { Lane, SocketPriorityQueue } from "./priority-queue"
import type { WatchHttpFrame, WatchHttpResult, WatchPairFrame, WatchPairResult } from "../watch/relay-envelope"

/**
 * After msg2 the phone must show it holds the session keys (a transport message that decrypts) within this long.
 * msg1 carries no timestamp, so a recorded one replays to a valid msg2; only the real phone can follow it up.
 */
export const CONFIRM_MS = 15_000

/** Fields the server reads from any client socket, direct or relayed. */
export type ClientData = {
  /** The device's session key; empty on a relay pairing connection. */
  key: string
  via: "direct" | "relay"
  /** Relay tier from the access token; null on a direct socket. */
  tier: "pro" | "free" | null
  /** A relay connection keyed with the pairing token: only `pair.redeem` is allowed. */
  pairing: boolean
  /** The relay node this phone arrived through; set by the link, logged when it attaches. */
  relayBase?: string
  /** A direct socket whose phone sent `X-Rudder-Chunks: 1`: large frames go as binary chunks (`ws-send.ts`). */
  chunked?: boolean
  /** The phone's last hello negotiated `deflate`: large allowlisted frames go as raw DEFLATE (`ws-send.ts`). */
  deflate?: boolean
  /** The phone negotiated `binaryFrames` over a relay or chunked direct socket (`binary-frame.ts`). */
  binaryFrames?: boolean
  /** The phone negotiated `muxLanes` over a relay connection (`priority-queue.ts`). */
  muxLanes?: boolean
  /** True when a direct socket's peer IP is loopback, RFC 1918, link-local, or non-Tailscale IPv6 ULA. */
  lan?: boolean
}

/** What a relay connection needs from the server. */
export type RelayConnHost = {
  /** The session key of a paired device, or null when it is unknown or revoked. */
  deviceKey(deviceId: string): string | null
  /** The pairing token the QR code carries right now, or null. */
  pairingToken(): string | null
  introductionTokens?(): string[]
  /** The phone proved its keys (its first transport message decrypted): the connection now sends and receives app frames. */
  ready(conn: RelayConn): void
  text(conn: RelayConn, raw: string): void
  /** A binary `\0RB1` attachment frame from a negotiated client. */
  binary?(conn: RelayConn, raw: Uint8Array): void
  /** Called once, only for a connection that reached `ready`. */
  closed(conn: RelayConn): void
  /** A watch's sealed HTTP request (`watch.http` text frame); `signal` aborts when the link drops. */
  watchHttp?(frame: WatchHttpFrame, signal: AbortSignal): Promise<WatchHttpResult>
  /** A watch redeeming a watch introduction token (`watch.pair` text frame); `signal` aborts when the link drops. */
  watchPair?(frame: WatchPairFrame, signal: AbortSignal): Promise<WatchPairResult>
  log?(line: string): void
}

const pairingPskCache = new Map<string, Buffer>()

function cachedPairingPsk(token: string): Buffer | null {
  if (!/^[0-9a-fA-F]{32}$/.test(token)) return null
  const normalized = token.toLowerCase()
  const hit = pairingPskCache.get(normalized)
  if (hit) return hit
  const derived = pairingPsk(normalized)
  pairingPskCache.set(normalized, derived)
  if (pairingPskCache.size > 32) pairingPskCache.delete(pairingPskCache.keys().next().value as string)
  return derived
}

/** Default replay drain ceiling matching `RelayLink`'s 1 MiB per-conn / 2 MiB link backpressure limits. */
const DEFAULT_REPLAY_HIGH_WATER_BYTES = 1 * 1024 * 1024

export type RelayConnReplayLimits = {
  replayHighWaterBytes?: number
  replayResumeBytes?: number
}

/**
 * One phone behind the relay: a virtual socket with the same `send` / `close` / `data` a Bun WebSocket has, so the
 * event and perf hubs treat it like any other. Everything it sends leaves as Noise ciphertext.
 */
export class RelayConn {
  readonly data: ClientData
  /** Effective replay drain ceiling derived from the parent `RelayLink`'s backpressure caps. */
  readonly replayHighWaterBytes: number
  /** Effective replay drain-resume threshold derived from `replayHighWaterBytes`. */
  readonly replayResumeBytes: number
  private handshake: NoiseHandshake | null = null
  private channel: SecureChannel | null = null
  private muxQueue: SocketPriorityQueue | null = null
  /** The phone's first transport message decrypted; until then this is a handshake anyone could have replayed. */
  private confirmed = false
  private confirmTimer: ReturnType<typeof setTimeout> | null = null
  private finished = false
  /** No paired device has this id: the handshake runs on a throwaway key and always fails. */
  private readonly unknownDevice: boolean
  /** The pairing token a pairing connection's handshake was keyed with; null for a device connection. */
  pairingToken: string | null = null
  private readonly pairingPrologue: Buffer | null
  /** Last close code and reason, for the daemon disconnect log. */
  closeCode?: number
  closeReason?: string

  constructor(
    readonly connId: number,
    readonly info: OpenInfo,
    slotId: string,
    /** False when the link refused a data frame because its send buffer is full. */
    private readonly out: (frame: Buffer) => boolean,
    private readonly host: RelayConnHost,
    private readonly buffered: () => number = () => 0,
    replayLimits?: RelayConnReplayLimits,
  ) {
    const highWater = Math.max(1, Math.floor(replayLimits?.replayHighWaterBytes ?? DEFAULT_REPLAY_HIGH_WATER_BYTES))
    this.replayHighWaterBytes = highWater
    this.replayResumeBytes = Math.max(0, Math.min(highWater, Math.floor(replayLimits?.replayResumeBytes ?? Math.floor(highWater / 2))))
    const pairing = info.deviceId === ""
    const key = pairing ? "" : (host.deviceKey(info.deviceId) ?? "")
    this.data = { key, via: "relay", tier: info.tier, pairing }
    // An unknown or revoked device id must look exactly like a wrong key (same 4003, after the phone's first message),
    // or any relay token holder could ask the slot which device ids are paired. A device revoked while connected still
    // gets 4001: that phone has already proved its key.
    this.unknownDevice = !pairing && !key
    this.pairingPrologue = pairing ? relayPrologue(slotId, info.deviceId) : null
    this.confirmTimer = setTimeout(() => this.close(RelayClose.handshake, "handshake not started"), CONFIRM_MS)
    this.confirmTimer.unref?.()
    if (pairing) return
    try {
      this.handshake = new NoiseHandshake("responder", {
        psk: relayPsk(this.unknownDevice ? randomBytes(32).toString("hex") : key),
        prologue: relayPrologue(slotId, info.deviceId),
      })
    } catch (error) {
      this.close(RelayClose.handshake, String(error))
    }
  }

  private readHandshake(message: Buffer): NoiseHandshake {
    if (this.pairingPrologue) {
      if (message.byteLength > 1024) throw new Error("pairing handshake frame is too large")
      // The QR and short-lived introductions share the unchanged pairing wire format. The first Noise message
      // is authenticated, so try the bounded active tokens and keep only the matching handshake.
      const tokens = [this.host.pairingToken(), ...(this.host.introductionTokens?.() ?? [])]
      for (const token of tokens) {
        if (!token) continue
        const psk = cachedPairingPsk(token)
        if (!psk) continue
        const candidate = new NoiseHandshake("responder", { psk, prologue: this.pairingPrologue })
        try {
          candidate.readMessage(message)
          this.pairingToken = token
          return candidate
        } catch {
          candidate.close()
          // This message was authenticated with a different token.
        }
      }
      throw new Error("invalid pairing handshake")
    }
    if (!this.handshake) throw new Error("missing handshake")
    this.handshake.readMessage(message)
    return this.handshake
  }

  get isReady(): boolean {
    return this.channel !== null && this.confirmed && !this.finished
  }

  getBufferedAmount(): number {
    return this.buffered()
  }

  get isClosed(): boolean {
    return this.finished
  }

  /** One DATA payload from the relay: the handshake's first message, then transport messages. */
  receive(message: Buffer): void {
    if (this.finished) return
    if (!this.channel) {
      let handshake: NoiseHandshake | null = null
      let channel: SecureChannel | null = null
      try {
        handshake = this.readHandshake(message)
        if (this.unknownDevice) throw new Error("unknown device")
        const reply = handshake.writeMessage()
        const { send, receive } = handshake.split()
        channel = new SecureChannel(send, receive)
        if (this.out(encodeMux("data", this.connId, reply)) === false) throw new Error("send buffer full")
        this.channel = channel
        channel = null
      } catch {
        channel?.close()
        this.close(RelayClose.handshake, "handshake failed")
        return
      } finally {
        handshake?.close()
        this.handshake = null
      }
      // A replayed msg1 gets this far too (audit P3). The phone always speaks first (hello / pair.redeem), so the
      // connection is attached only once that first message proves the phone holds the keys.
      if (this.confirmTimer) clearTimeout(this.confirmTimer)
      this.confirmTimer = setTimeout(() => this.close(RelayClose.handshake, "handshake not confirmed"), CONFIRM_MS)
      this.confirmTimer.unref?.()
      return
    }
    let frame: Buffer | null
    try {
      frame = this.channel.open(message)
    } catch {
      this.close(RelayClose.protocol, "bad message")
      return
    }
    if (!this.confirmed) {
      this.confirmed = true
      if (this.confirmTimer) clearTimeout(this.confirmTimer)
      this.confirmTimer = null
      this.host.ready(this)
    }
    if (frame) {
      if (this.host.binary && isBinaryFrame(frame)) this.host.binary(this, frame)
      else this.host.text(this, frame.toString("utf8"))
    }
  }

  send(raw: string): number {
    return this.sealAndSend(raw, 0)
  }

  /** One whole `\0RB1` binary attachment frame for a relayed socket (`RelaySocket` opens the inner frame directly). */
  sendBinaryFrame(bytes: Buffer): number {
    return this.sealAndSend(bytes, 0)
  }

  /** One frame already raw-DEFLATEd (`deflateFrame`), sealed with the DEFLATE flag on every chunk. */
  sendDeflated(bytes: Buffer): number {
    return this.sealAndSend(bytes, DEFLATE)
  }

  /** Attaches the 3-lane priority queue once `hello` negotiates `muxLanes`. */
  attachMuxQueue(queue: SocketPriorityQueue | null): void {
    this.muxQueue = queue
  }

  /** Enqueues plaintext bytes on a negotiated `muxLanes` queue without pre-encrypting. */
  sendMux(bytes: Buffer, flags: number, lane: Lane): boolean {
    if (!this.isReady || !this.muxQueue || this.muxQueue.isDropped) return false
    void this.muxQueue.enqueue(bytes, flags, lane)
    return !this.muxQueue.isDropped
  }

  /** Seals and emits one pre-flagged plaintext chunk strictly in nonce order (`SocketPriorityQueue`). */
  sendPlaintextChunk(chunk: Buffer): boolean {
    if (!this.isReady) return false
    let accepted: boolean
    try {
      const message = this.channel!.sealChunk(chunk)
      accepted = this.out(encodeMux("data", this.connId, message))
    } catch {
      this.close(RelayClose.backpressure, "send failed")
      return false
    }
    if (accepted === false) {
      this.close(RelayClose.backpressure, "send buffer full")
      return false
    }
    return true
  }

  private sealAndSend(frame: string | Buffer, flags: number): number {
    if (!this.isReady) return 0
    let sent = 0
    for (const message of this.channel!.seal(frame, flags)) {
      if (this.finished) return 0
      // A skipped message breaks the Noise nonce sequence and the event order, so this phone starts over instead.
      let accepted: boolean
      try {
        accepted = this.out(encodeMux("data", this.connId, message))
      } catch {
        this.close(RelayClose.backpressure, "send failed")
        return 0
      }
      if (accepted === false) {
        this.close(RelayClose.backpressure, "send buffer full")
        return 0
      }
      sent += message.byteLength
    }
    return sent
  }

  /** Closes this phone's connection; the relay closes the phone's socket with `code`. */
  close(code: number = RelayClose.normal, reason = ""): void {
    if (this.finished) return
    this.finished = true
    this.recordClose(code, reason)
    try {
      this.out(encodeMux("close", this.connId, closePayload(code, reason)))
    } catch {
      // Best-effort close frame; local teardown must still finish.
    }
    this.end()
  }

  /** The relay closed it (the phone left, a limit, or the daemon link dropped). */
  remoteClosed(code: number = RelayClose.normal, reason = ""): void {
    if (this.finished) return
    this.finished = true
    this.recordClose(code, reason)
    this.end()
  }

  private recordClose(code: number, reason: string): void {
    if (this.closeCode !== undefined) return
    this.closeCode = code
    this.closeReason = reason
  }

  private end(): void {
    const wasReady = this.confirmed
    this.confirmed = false
    if (this.confirmTimer) clearTimeout(this.confirmTimer)
    this.confirmTimer = null
    this.finished = true
    this.muxQueue?.drop()
    this.muxQueue = null
    this.channel?.close()
    this.channel = null
    this.handshake?.close()
    this.handshake = null
    if (wasReady) this.host.closed(this)
  }
}
