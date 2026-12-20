import { base64UrlDecode, base64UrlEncode, type ComputerKey } from "./claim"

/**
 * A sealed letter between two account devices, carried by the account mailbox that cannot read it. X25519 twice, from
 * a fresh key and from the sender's own, so only the recipient opens it and the opened letter proves which key sent
 * it; HKDF-SHA256 then AES-256-GCM. Layout: version (1) ‖ ephemeral public (32) ‖ sender public (32) ‖ iv (12) ‖ data.
 * RudderKit's AccountLetter opens and seals the same bytes; fixtures/letter-vector.json pins them.
 */
const VERSION = 1
const INFO = new TextEncoder().encode("rudder letter v1")

export class LetterError extends Error {}

export type LetterKey = { publicKey: string; privateKey: string }

export async function newLetterKey(): Promise<LetterKey> {
  const pair = (await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"])) as unknown as CryptoKeyPair
  return {
    publicKey: base64UrlEncode(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))),
    privateKey: base64UrlEncode(new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey))),
  }
}

/** The mailbox address of a key: base64url of its SHA-256, first 22 characters. */
export async function keyIdFor(publicKey: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", base64UrlDecode(publicKey) as Uint8Array<ArrayBuffer>))
  return base64UrlEncode(digest).slice(0, 22)
}

const bytes = (value: Uint8Array) => value as Uint8Array<ArrayBuffer>
const importPrivate = (pkcs8: string) => crypto.subtle.importKey("pkcs8", bytes(base64UrlDecode(pkcs8)), { name: "X25519" }, false, ["deriveBits"])
const importPublic = (raw: Uint8Array) => crypto.subtle.importKey("raw", bytes(raw), { name: "X25519" }, false, [])
const dh = async (privateKey: CryptoKey, publicKey: Uint8Array) =>
  new Uint8Array(await crypto.subtle.deriveBits({ name: "X25519", public: await importPublic(publicKey) }, privateKey, 256))
const concat = (...parts: Uint8Array[]) => Uint8Array.from(parts.flatMap((part) => [...part]))

async function letterKey(ikm: Uint8Array, salt: Uint8Array): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", bytes(ikm), "HKDF", false, ["deriveKey"])
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: bytes(salt), info: INFO }, base, { name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ])
}

export async function sealLetter(sender: LetterKey | ComputerKey, recipientPublicKey: string, plaintext: string): Promise<string> {
  const recipient = base64UrlDecode(recipientPublicKey)
  const senderPublic = base64UrlDecode(sender.publicKey)
  const ephemeral = await newLetterKey()
  const ephemeralPublic = base64UrlDecode(ephemeral.publicKey)
  const ikm = concat(await dh(await importPrivate(ephemeral.privateKey), recipient), await dh(await importPrivate(sender.privateKey), recipient))
  const key = await letterKey(ikm, concat(ephemeralPublic, senderPublic, recipient))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(plaintext)))
  return base64UrlEncode(concat(Uint8Array.of(VERSION), ephemeralPublic, senderPublic, iv, sealed))
}

/** The plaintext and the key that sent it; the caller checks that key is the one it expects. */
export async function openLetter(recipient: { privateKey: string; publicKey: string }, letter: string): Promise<{ senderPublicKey: string; plaintext: string }> {
  const raw = base64UrlDecode(letter)
  if (raw.byteLength < 1 + 32 + 32 + 12 + 16 || raw[0] !== VERSION) throw new LetterError("not a Rudder letter")
  const ephemeralPublic = raw.slice(1, 33)
  const senderPublic = raw.slice(33, 65)
  const iv = raw.slice(65, 77)
  const privateKey = await importPrivate(recipient.privateKey)
  const recipientPublic = recipient.publicKey
    ? base64UrlDecode(recipient.publicKey)
    : new Uint8Array(await crypto.subtle.exportKey("raw", await derivePublic(recipient.privateKey)))
  try {
    const ikm = concat(await dh(privateKey, ephemeralPublic), await dh(privateKey, senderPublic))
    const key = await letterKey(ikm, concat(ephemeralPublic, senderPublic, recipientPublic))
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes(iv) }, key, bytes(raw.slice(77)))
    return { senderPublicKey: base64UrlEncode(senderPublic), plaintext: new TextDecoder().decode(plain) }
  } catch {
    throw new LetterError("this letter is not for this key, or was changed on the way")
  }
}

/** The public half of a stored private key (JWK export carries `x`). */
async function derivePublic(pkcs8: string): Promise<CryptoKey> {
  const extractable = await crypto.subtle.importKey("pkcs8", bytes(base64UrlDecode(pkcs8)), { name: "X25519" }, true, ["deriveBits"])
  const jwk = await crypto.subtle.exportKey("jwk", extractable)
  return crypto.subtle.importKey("jwk", { kty: "OKP", crv: "X25519", x: jwk.x }, { name: "X25519" }, true, [])
}
