import { expect, test } from "bun:test"
import { calculateGenerator, cpaceIsk, cpaceShare, generateCode, lanTags, scalarMultVfy } from "./lan-cpace"
import { CODE_TRIES, CODE_TTL_MS, CodePairing, INVALID_POINTS, WINDOW_ATTEMPTS } from "./pair-code"
import { PairEvents } from "./pair-events"
import { PairWindow } from "./pair-window"

function machine(fingerprint: string | null = "ab".repeat(32)) {
  let now = 5_000
  const events = new PairEvents()
  const window = new PairWindow({ events, now: () => now, schedule: () => () => {} })
  const generators: Uint8Array[] = []
  const timers: { fn: () => void; ms: number; cancelled: boolean }[] = []
  const pairing = new CodePairing({
    fingerprint,
    window,
    events,
    now: () => now,
    generator: (prs, ci, sid) => {
      generators.push(prs)
      return calculateGenerator(prs, ci, sid)
    },
    schedule: (fn, ms) => {
      const timer = { fn, ms, cancelled: false }
      timers.push(timer)
      return () => {
        timer.cancelled = true
      }
    },
  })
  return { events, window, pairing, generators, timers, F: Buffer.from(fingerprint ?? "", "hex"), advance: (ms: number) => (now += ms) }
}

type Machine = ReturnType<typeof machine>
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url")
const IDENTITY = b64(new Uint8Array(32))

function begin(m: Machine) {
  m.window.open("terminal")
  const since = m.events.latest
  const started = m.pairing.start({ deviceName: "p" })
  if ("error" in started) throw new Error(started.error)
  const K = m.events.after(since).find((event) => event.kind === "code")!.digits!
  return { ...started, K, sidBytes: Buffer.from(started.sid, "base64url"), since }
}

/** A base64url text for the same 32 bytes that is not the canonical one: the last character's two spare bits set. */
function nonCanonical(text: string): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
  const last = alphabet.indexOf(text.at(-1)!)
  return text.slice(0, -1) + alphabet[last | 1]!
}

const codeShown = (m: Machine) => m.events.after(0).filter((event) => event.kind === "code")

test("limitsMatchTheContract", () => {
  expect([CODE_TTL_MS, CODE_TRIES, WINDOW_ATTEMPTS]).toEqual([120_000, 3, 10])
})

test("codesAreSixDigitsAndRejectTheBiasedTail", () => {
  // 4_294_000_000 is the first 32-bit value the rejection step throws away; the next draw is used instead.
  const draws = [Buffer.from([0xff, 0xf3, 0xb5, 0x80]), Buffer.from([0, 0, 0, 7])]
  expect(generateCode(() => draws.shift()!)).toBe("000007")
  for (let i = 0; i < 50; i++) expect(generateCode()).toMatch(/^\d{6}$/)
})

test("aFailedDeviceWriteSpendsTheAttemptWithoutSayingPaired", () => {
  const { window, pairing, events, F } = machine()
  window.open("terminal")
  const since = events.latest
  const started = pairing.start({ deviceName: "p" })
  if ("error" in started) throw new Error(started.error)
  const K = events.after(since).find((event) => event.kind === "code")!.digits!
  const sid = Buffer.from(started.sid, "base64url")
  const own = cpaceShare(K, F, sid)
  const answer = pairing.exchange({ attempt: started.attempt, Ya: Buffer.from(own.Y).toString("base64url") })
  if ("error" in answer) throw new Error(answer.error)
  const Yb = Buffer.from(answer.Yb, "base64url")
  const tags = lanTags(cpaceIsk(sid, scalarMultVfy(own.y, Yb)!, own.Y, Yb))
  expect(tags.tagC.toString("base64url")).toBe(answer.tagC)
  const tagP = tags.tagP.toString("base64url")
  expect(() =>
    pairing.finish({ attempt: started.attempt, tagP }, () => {
      throw new Error("disk full")
    }),
  ).toThrow("disk full")
  expect(events.after(since).filter((event) => event.kind === "codeDone").map((event) => [event.ok, event.reason])).toEqual([[false, "failed"]])
  expect(pairing.finish({ attempt: started.attempt, tagP })).toEqual({ error: "not_found", status: 404 })
})

test("noFingerprintMeansNoCodes", () => {
  const { window, pairing, events } = machine(null)
  window.open("terminal")
  const since = events.latest
  expect(pairing.start({ deviceName: "p" })).toEqual({ error: "tls_required", status: 409 })
  expect(events.after(since)).toEqual([])
})

test("theGeneratorIsDerivedOnceAtStartAndNeverPerRequest", () => {
  const m = machine()
  const a = begin(m)
  expect(m.generators.map((prs) => Buffer.from(prs).toString("utf8"))).toEqual([a.K])
  // Invalid points are refused before anything that depends on the code.
  expect(m.pairing.exchange({ attempt: a.attempt, Ya: IDENTITY })).toEqual({ error: "invalid_point", status: 400 })
  const own = cpaceShare(a.K, m.F, a.sidBytes)
  const answer = m.pairing.exchange({ attempt: a.attempt, Ya: b64(own.Y) })
  expect("error" in answer).toBe(false)
  const second = m.pairing.exchange({ attempt: a.attempt, Ya: b64(own.Y) })
  expect("error" in second).toBe(false)
  expect(m.generators.length).toBe(1)
})

test("invalidPointsEndTheAttemptAfterThree", () => {
  expect(INVALID_POINTS).toBe(3)
  const m = machine()
  const a = begin(m)
  const own = cpaceShare(a.K, m.F, a.sidBytes)
  const notAPoint = b64(Buffer.from("2b3c6b8c4f3800e7aef6864025b4ed79bd599117e427c41bd47d93d654b4a51c", "hex"))
  for (const Ya of [IDENTITY, notAPoint, "short"]) expect(m.pairing.exchange({ attempt: a.attempt, Ya })).toEqual({ error: "invalid_point", status: 400 })
  // The fourth request, even a valid one, ends the attempt.
  expect(m.pairing.exchange({ attempt: a.attempt, Ya: b64(own.Y) })).toEqual({ error: "exchange_limit", status: 429 })
  expect(m.pairing.exchange({ attempt: a.attempt, Ya: b64(own.Y) })).toEqual({ error: "not_found", status: 404 })
  expect(m.events.after(a.since).filter((event) => event.kind === "codeDone").map((event) => [event.ok, event.reason, event.attemptsLeft])).toEqual([[false, "used_up", 0]])
})

test("sharesAndTagsMustBeCanonicalBase64url", () => {
  const m = machine()
  const a = begin(m)
  const own = cpaceShare(a.K, m.F, a.sidBytes)
  const Ya = b64(own.Y)
  expect(nonCanonical(Ya)).not.toBe(Ya)
  expect(Buffer.from(nonCanonical(Ya), "base64url").equals(Buffer.from(own.Y))).toBe(true)
  expect(m.pairing.exchange({ attempt: a.attempt, Ya: nonCanonical(Ya) })).toEqual({ error: "invalid_point", status: 400 })
  expect(m.pairing.exchange({ attempt: a.attempt, Ya: `${Ya}=` })).toEqual({ error: "invalid_point", status: 400 })
  const answer = m.pairing.exchange({ attempt: a.attempt, Ya })
  if ("error" in answer) throw new Error(answer.error)
  const Yb = Buffer.from(answer.Yb, "base64url")
  const tagP = b64(lanTags(cpaceIsk(a.sidBytes, scalarMultVfy(own.y, Yb)!, own.Y, Yb)).tagP)
  // A tag in a non-canonical text form is a malformed body, and does not spend the exchange's tag.
  expect(m.pairing.finish({ attempt: a.attempt, tagP: nonCanonical(tagP) })).toEqual({ error: "body", status: 400 })
  expect(m.pairing.finish({ attempt: a.attempt, tagP: tagP.slice(1) })).toEqual({ error: "body", status: 400 })
  expect(m.pairing.finish({ attempt: a.attempt.toUpperCase(), tagP })).toEqual({ error: "not_found", status: 404 })
  expect(m.pairing.finish({ attempt: a.attempt, tagP })).toEqual({ deviceName: "p" })
})

test("finishChecksExpiryBeforeTheTag", () => {
  const m = machine()
  const a = begin(m)
  m.advance(CODE_TTL_MS)
  expect(m.pairing.finish({ attempt: a.attempt, tagP: "A".repeat(43) })).toEqual({ error: "code_expired", status: 410 })
  expect(m.events.after(a.since).filter((event) => event.kind === "codeDone").map((event) => [event.ok, event.reason])).toEqual([[false, "code_expired"]])
})

test("theShownCodeLeavesTheEventRingWhenItsAttemptEnds", () => {
  // Paired.
  let m = machine()
  let a = begin(m)
  const own = cpaceShare(a.K, m.F, a.sidBytes)
  const answer = m.pairing.exchange({ attempt: a.attempt, Ya: b64(own.Y) })
  if ("error" in answer) throw new Error(answer.error)
  const Yb = Buffer.from(answer.Yb, "base64url")
  const tagP = b64(lanTags(cpaceIsk(a.sidBytes, scalarMultVfy(own.y, Yb)!, own.Y, Yb)).tagP)
  expect(codeShown(m)[0]!.digits).toBe(a.K)
  expect(m.pairing.finish({ attempt: a.attempt, tagP })).toEqual({ deviceName: "p" })
  expect(codeShown(m).map((event) => event.digits)).toEqual([undefined])
  expect(codeShown(m)[0]).toMatchObject({ kind: "code", device: "p", expiresAt: a.expiresAt })

  // Cancelled.
  m = machine()
  a = begin(m)
  expect(m.pairing.cancel({ attempt: a.attempt })).toBe(true)
  expect(codeShown(m).map((event) => event.digits)).toEqual([undefined])

  // Replaced by a new start: only the new code stays.
  m = machine()
  a = begin(m)
  const next = m.pairing.start({ deviceName: "q" })
  if ("error" in next) throw new Error(next.error)
  expect(codeShown(m).map((event) => event.digits === undefined)).toEqual([true, false])

  // Expired with nobody asking: the timer set at start forgets it.
  m = machine()
  a = begin(m)
  const timer = m.timers.find((t) => t.ms === CODE_TTL_MS)!
  expect(timer.cancelled).toBe(false)
  timer.fn()
  expect(codeShown(m).map((event) => event.digits)).toEqual([undefined])

  // The window closed under it.
  m = machine()
  a = begin(m)
  m.window.close("expired")
  expect(codeShown(m).map((event) => event.digits)).toEqual([undefined])
})
