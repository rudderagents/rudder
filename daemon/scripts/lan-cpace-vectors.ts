// Regenerates contracts/vectors/lan-cpace.json (shared by rudderd, RudderKit, Android). Run from the repo root.
import { createHash } from "node:crypto"
import { writeFileSync } from "node:fs"
import { CPACE_DRAFT, calculateGenerator, cpaceIsk, lanTags, publicShare, scalarFromLE, scalarMultVfy } from "../src/lan-cpace"

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest()
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex")

/** A deterministic scalar the way draft §8.3 samples one: 32 bytes, bits above 252 cleared, little endian. */
function scalar(label: string): Buffer {
  const bytes = sha(label)
  bytes[31]! &= 0x0f
  return bytes
}

function vector(i: number, K: string) {
  const F = sha(`rudder lan cpace vector F ${i}`)
  const sid = sha(`rudder lan cpace vector sid ${i}`).subarray(0, 16)
  const ya = scalar(`rudder lan cpace vector ya ${i}`)
  const yb = scalar(`rudder lan cpace vector yb ${i}`)
  const g = calculateGenerator(Buffer.from(K, "utf8"), F, sid)
  const Ya = publicShare(scalarFromLE(ya), g)
  const Yb = publicShare(scalarFromLE(yb), g)
  const Kab = scalarMultVfy(scalarFromLE(yb), Ya)!
  const ISK = cpaceIsk(sid, Kab, Ya, Yb)
  const { tagC, tagP } = lanTags(ISK)
  return { K, F: hex(F), sid: hex(sid), ya: hex(ya), yb: hex(yb), g: hex(g.toBytes()), Ya: hex(Ya), Yb: hex(Yb), ISK: hex(ISK), tagC: hex(tagC), tagP: hex(tagP) }
}

// RFC 9496 appendix A.2: encodings every ristretto255 decoder must refuse, verbatim and in the RFC's order.
const rfc9496BadEncodings = [
  // Non-canonical field encodings.
  "00ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
  "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "f3ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  // Negative field elements.
  "0100000000000000000000000000000000000000000000000000000000000000",
  "01ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "ed57ffd8c914fb201471d1c3d245ce3c746fcbe63a3679d51b6a516ebebe0e20",
  "c34c4e1826e5d403b78e246e88aa051c36ccf0aafebffe137d148a2bf9104562",
  "c940e5a4404157cfb1628b108db051a8d439e1a421394ec4ebccb9ec92a8ac78",
  "47cfc5497c53dc8e61c91d17fd626ffb1c49e2bca94eed052281b510b1117a24",
  "f1c6165d33367351b0da8f6e4511010c68174a03b6581212c71c0e1d026c3c72",
  "87260f7a2f12495118360f02c26a470f450dadf34a413d21042b43b9d93e1309",
  // Non-square x^2.
  "26948d35ca62e643e26a83177332e6b6afeb9d08e4268b650f1f5bbd8d81d371",
  "4eac077a713c57b4f4397629a4145982c661f48044dd3f96427d40b147d9742f",
  "de6a7b00deadc788eb6b6c8d20c0ae96c2f2019078fa604fee5b87d6e989ad7b",
  "bcab477be20861e01e4a0e295284146a510150d9817763caf1a6f4b422d67042",
  "2a292df7e32cababbd9de088d1d1abec9fc0440f637ed2fba145094dc14bea08",
  "f4a9e534fc0d216c44b218fa0c42d99635a0127ee2e53c712f70609649fdff22",
  "8268436f8c4126196cf64b3c7ddbda90746a378625f9813dd9b8457077256731",
  "2810e5cbc2cc4d4eece54f61c6f69758e289aa7ab440b3cbeaa21995c2f4232b",
  // Negative x * y value.
  "3eb858e78f5a7254d8c9731174a94f76755fd3941c0ac93735c07ba14579630e",
  "a45fdc55c76448c049a1ab33f17023edfb2be3581e9c7aade8a6125215e04220",
  "d483fe813c6ba647ebbfd3ec41adca1c6130c2beeee9d9bf065c8d151c5f396e",
  "8a2e1d30050198c65a54483123960ccc38aef6848e1ec8f5f780e8523769ba32",
  "32888462f8b486c68ad7dd9610be5192bbeaf3b443951ac1a8118419d9fa097b",
  "227142501b9d4355ccba290404bde41575b037693cef1f438c47f8fbf35d1165",
  "5c37cc491da847cfeb9281d407efc41e15144c876e0170b499a96a22ed31e01e",
  "445425117cb8c90edcbc7c1cc0e74f747f2c1efa5630a967c64f287792a48a4b",
  // s = -1, which causes y = 0.
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
]

const out = {
  draft: CPACE_DRAFT,
  suite: "CPaceRistretto255 + SHA-512 (s_in_bytes 128); initiator (phone) / responder (computer); ADa = ADb = empty",
  encoding:
    "All values hex. Scalars ya/yb are little endian. PRS = utf8(K), CI = F (SHA-256 of the computer's leaf certificate DER), sid = 16 bytes. ISK = SHA-512(lv_cat(b'CPaceRistretto255_ISK', sid, Kab) || lv_cat(Ya, b'') || lv_cat(Yb, b'')). tagC = HMAC-SHA-256(ISK, 'rudder lan cpace v2 computer'), tagP = HMAC-SHA-256(ISK, 'rudder lan cpace v2 phone'). On the wire sid, Ya, Yb, tagC, tagP are base64url without padding.",
  cases: [vector(0, "482913"), vector(1, "007351"), vector(2, "999999"), vector(3, "000000")],
  // RFC 9496 appendix A.3, element derivation from 64 uniform bytes (the map behind calculate_generator).
  rfc9496ElementDerivation: [
    {
      input: "5d1be09e3d0c82fc538112490e35701979d99e06ca3e2b5b54bffe8b4dc772c14d98b696a1bbfb5ca32c436cc61c16563790306c79eaca7705668b47dffe5bb6",
      element: "3066f82a1a747d45120d1740f14358531a8f04bbffe6a819f86dfe50f44a0a46",
    },
    {
      input: "f116b34b8f17ceb56e8732a60d913dd10cce47a6d53bee9204be8b44f6678b270102a56902e2488c46120e9276cfe54638286b9e4b3cdb470b542d46c2068d38",
      element: "f26e5b6f7d362d2d2a94c5d0e7602cb4773c95a2e5c31a64f133189fa76ed61b",
    },
  ],
  // draft-irtf-cfrg-cpace-21 appendix B.3 (ristretto255, SHA-512), verbatim. Note it uses non-empty ADa / ADb.
  draftRistretto255: {
    PRS: "50617373776f7264",
    CI: "0b415f696e69746961746f720b425f726573706f6e646572",
    sid: "7e4b4791d6a8ef019b936c79fb7f2c57",
    ADa: "414461",
    ADb: "414462",
    generatorString: `11435061636552697374726574746f3235350850617373776f726464${"00".repeat(100)}180b415f696e69746961746f720b425f726573706f6e646572107e4b4791d6a8ef019b936c79fb7f2c57`,
    g: "222b6b195fe84b1652badb6f6a3ae3d24341e7306967f0b8115b40d5698c7e56",
    ya: "da3d23700a9e5699258aef94dc060dfda5ebb61f02a5ea77fad53f4ff0976d08",
    yb: "d2316b454718c35362d83d69df6320f38578ed5984651435e2949762d900b80d",
    Ya: "d6bac480f2c386c394efc7c47adb9925dcd2630b64f240c50f8d0eec482b9157",
    Yb: "3ea7e0b19560d7c0b0f5734f63b955286dfa8232b5ebe63324e2d9e7433f7258",
    K: "80b69a8a76457ab6a4d7f887a4bf6b55a2f80ac19c333f917a05fc9887c8b40f",
    ISK_ir:
      "b69effbf61b51d56401c0f65601abe428de8206feaaf0e32198896dcae7b35cd2b38950a39dfd5d4a79164614c2984f7daa460b588c1e80c3fa2068af7900447",
  },
  // draft-irtf-cfrg-cpace-21 B.3.11: an encoding that does not decode, and the identity; then RFC 9496 A.2's bad
  // encodings (non-canonical, negative, non-square, negative x*y, s = -1). Every one must be refused.
  invalidPoints: [
    "2b3c6b8c4f3800e7aef6864025b4ed79bd599117e427c41bd47d93d654b4a51c",
    "0000000000000000000000000000000000000000000000000000000000000000",
    ...rfc9496BadEncodings,
  ],
}

const path = new URL("../../contracts/vectors/lan-cpace.json", import.meta.url)
writeFileSync(path, `${JSON.stringify(out, null, 2)}\n`)
console.log(`wrote ${out.cases.length} cases to ${path.pathname}`)
