import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { base64UrlDecode } from "./claim"
import { keyIdFor, LetterError, newLetterKey, openLetter, sealLetter } from "./letter"

const FIXTURE = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/letter-vector.json"), "utf8")) as {
  recipientPrivateKey: string
  senderPublicKey: string
  letter: string
  plaintext: string
}

test("a sealed letter opens for its recipient and names its sender", async () => {
  const sender = await newLetterKey()
  const recipient = await newLetterKey()
  const letter = await sealLetter(sender, recipient.publicKey, "rudder://pair?host=10.0.0.5:7749&fp=ab&token=t")
  const opened = await openLetter(recipient, letter)
  expect(opened).toEqual({ senderPublicKey: sender.publicKey, plaintext: "rudder://pair?host=10.0.0.5:7749&fp=ab&token=t" })
})

test("serverCannotReadLetters", async () => {
  const sender = await newLetterKey()
  const recipient = await newLetterKey()
  const letter = await sealLetter(sender, recipient.publicKey, "token=secret-token-value")
  expect(new TextDecoder().decode(base64UrlDecode(letter))).not.toContain("secret-token-value")
  const stranger = await newLetterKey()
  await expect(openLetter(stranger, letter)).rejects.toThrow(LetterError)
})

test("a letter whose sender key was swapped does not open", async () => {
  const sender = await newLetterKey()
  const recipient = await newLetterKey()
  const bytes = base64UrlDecode(await sealLetter(sender, recipient.publicKey, "hello"))
  const forged = (await newLetterKey()).publicKey
  bytes.set(base64UrlDecode(forged), 33)
  await expect(openLetter(recipient, Buffer.from(bytes).toString("base64url"))).rejects.toThrow(LetterError)
})

test("the shared letter vector opens here as it does in the app", async () => {
  const recipient = { privateKey: FIXTURE.recipientPrivateKey, publicKey: "" }
  const opened = await openLetter(recipient, FIXTURE.letter)
  expect(opened).toEqual({ senderPublicKey: FIXTURE.senderPublicKey, plaintext: FIXTURE.plaintext })
})

test("a key id is a short hash of the key, the same in every client", async () => {
  expect(await keyIdFor("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")).toMatch(/^[A-Za-z0-9_-]{22}$/)
})
