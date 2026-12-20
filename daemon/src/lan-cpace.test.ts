import { expect, test } from "bun:test"
import vectors from "./fixtures/vectors/lan-cpace.json"
import {
  CPACE_DRAFT,
  calculateGenerator,
  cpaceIsk,
  decodeShare,
  deriveElement,
  generatorString,
  lanTags,
  lvCat,
  publicShare,
  scalarFromLE,
  scalarMultVfy,
} from "./lan-cpace"

const hex = (s: string) => Buffer.from(s, "hex")
const toHex = (b: Uint8Array) => Buffer.from(b).toString("hex")
const utf8 = (s: string) => Buffer.from(s, "utf8")

test("vectorsNameTheDraftTheyFollow", () => {
  expect(vectors.draft).toBe(CPACE_DRAFT)
  expect(CPACE_DRAFT).toBe("draft-irtf-cfrg-cpace-21")
})

test("lvCatMatchesTheDraft", () => {
  // draft-irtf-cfrg-cpace-21 A.1.4
  expect(toHex(lvCat(utf8("1234"), utf8("5"), utf8(""), utf8("678")))).toBe("043132333401350003363738")
  // Lengths of 128 and more take two LEB128 bytes.
  expect(toHex(lvCat(new Uint8Array(200)).subarray(0, 2))).toBe("c801")
})

test("draftRistrettoVectorReproducesExactly", () => {
  const d = vectors.draftRistretto255
  const genStr = generatorString(utf8("CPaceRistretto255"), hex(d.PRS), hex(d.CI), hex(d.sid), 128)
  expect(toHex(genStr)).toBe(d.generatorString)
  const g = calculateGenerator(hex(d.PRS), hex(d.CI), hex(d.sid))
  expect(toHex(g.toBytes())).toBe(d.g)
  const ya = scalarFromLE(hex(d.ya))
  const yb = scalarFromLE(hex(d.yb))
  expect(toHex(publicShare(ya, g))).toBe(d.Ya)
  expect(toHex(publicShare(yb, g))).toBe(d.Yb)
  const Ka = scalarMultVfy(ya, hex(d.Yb))!
  expect(toHex(Ka)).toBe(d.K)
  expect(toHex(scalarMultVfy(yb, hex(d.Ya))!)).toBe(d.K)
  expect(toHex(cpaceIsk(hex(d.sid), Ka, hex(d.Ya), hex(d.Yb), hex(d.ADa), hex(d.ADb)))).toBe(d.ISK_ir)
})

test("rfc9496ElementDerivationVectors", () => {
  expect(vectors.rfc9496ElementDerivation.length).toBeGreaterThanOrEqual(2)
  for (const v of vectors.rfc9496ElementDerivation) expect(toHex(deriveElement(hex(v.input)).toBytes())).toBe(v.element)
})

test("invalidAndIdentityPointsAreRefused", () => {
  const d = vectors.draftRistretto255
  const s = scalarFromLE(hex(d.ya))
  // draft B.3.11's two, then RFC 9496 appendix A.2's twenty-nine bad encodings.
  expect(vectors.invalidPoints.slice(0, 2)).toEqual(["2b3c6b8c4f3800e7aef6864025b4ed79bd599117e427c41bd47d93d654b4a51c", "0".repeat(64)])
  expect(vectors.invalidPoints.length).toBe(31)
  expect(new Set(vectors.invalidPoints).size).toBe(31)
  expect(vectors.invalidPoints).toContain("ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f")
  for (const bad of vectors.invalidPoints) {
    expect(scalarMultVfy(s, hex(bad))).toBeNull()
    expect(decodeShare(hex(bad))).toBeNull()
  }
  expect(scalarMultVfy(s, new Uint8Array(31))).toBeNull()
  expect(decodeShare(new Uint8Array(33))).toBeNull()
  expect(decodeShare(hex(d.Ya))).not.toBeNull()
})

test("sharedCasesReproduce", () => {
  expect(vectors.cases.length).toBeGreaterThanOrEqual(3)
  expect(vectors.cases.some((v) => v.K.startsWith("0"))).toBe(true)
  for (const v of vectors.cases) {
    expect(v.K).toMatch(/^\d{6}$/)
    expect(hex(v.F).length).toBe(32)
    expect(hex(v.sid).length).toBe(16)
    const g = calculateGenerator(utf8(v.K), hex(v.F), hex(v.sid))
    expect(toHex(g.toBytes())).toBe(v.g)
    const ya = scalarFromLE(hex(v.ya))
    const yb = scalarFromLE(hex(v.yb))
    expect(toHex(publicShare(ya, g))).toBe(v.Ya)
    expect(toHex(publicShare(yb, g))).toBe(v.Yb)
    const Kab = scalarMultVfy(yb, hex(v.Ya))!
    expect(toHex(scalarMultVfy(ya, hex(v.Yb))!)).toBe(toHex(Kab))
    const isk = cpaceIsk(hex(v.sid), Kab, hex(v.Ya), hex(v.Yb))
    expect(toHex(isk)).toBe(v.ISK)
    const tags = lanTags(isk)
    expect(toHex(tags.tagC)).toBe(v.tagC)
    expect(toHex(tags.tagP)).toBe(v.tagP)
  }
})

test("aDifferentCodeOrCertificateGivesADifferentGenerator", () => {
  const v = vectors.cases[0]!
  const g = toHex(calculateGenerator(utf8(v.K), hex(v.F), hex(v.sid)).toBytes())
  const otherCode = v.K === "000000" ? "000001" : "000000"
  expect(toHex(calculateGenerator(utf8(otherCode), hex(v.F), hex(v.sid)).toBytes())).not.toBe(g)
  const F = hex(v.F)
  F[0]! ^= 1
  expect(toHex(calculateGenerator(utf8(v.K), F, hex(v.sid)).toBytes())).not.toBe(g)
})
