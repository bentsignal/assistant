/**
 * Calling her from the iPhone (docs/assistant-call.md): the wire's shared
 * vectors, the call socket on the phone port, and the call in her
 * conversation.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { boxKey, CALL_DOWN, CALL_UP, callKey, callMessage, fromB64url, KIND_AUDIO, KIND_CONTROL, open, openFrame, seal, sealFrame, verifyApproval } from "../src/security/phone/crypto.ts"

// The vectors the iOS app's tests use too (docs/assistant-call.md, "Test vectors").
const CV = {
  secret: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",
  callId: "0011223344556677",
  nonce: "bm9uY2Vub25jZW5vbmNl",
  key: "44d2a5af0581e5ee77b3ddf480fc9269bb42047d3175a3ed7b9924a42e90afd9",
  pcm: "0000e80318fcff7f",
  up0: "0000000000000000190c31ee8a1cd62d07a6ad7ff57016c19a7e184d61bae79b05",
  down5: "00000000000000056af0d3fdb40fdd3e83023483fc171dc264b70c29c0d303de9ad03c8a78db",
  hello: "oKGio6SlpqeoqaqroivUVEHUY77JXbSqT3DFr4toDOYeZ1Al6zDZDNOO7Le1B-d5QUu-dxgzxyBNNV_fEO5IGE1cLnVOhVVWJQHwcF-jDFnquGkVQD513rzvYN9iNfbxre_Pc34is06f5EU64AOeEdORhlNX3IeMKbI8gWdA3OUKytMLWQ",
  helloPlain: { ts: 1765650000000, callId: "0011223344556677", nonce: "bm9uY2Vub25jZW5vbmNl", expiresAt: 1765650030000 },
  msgText: "assistant-call/v1\nc0ffee0123456789\nd1d2d3d4d5d6d7d8\n0011223344556677\nbm9uY2Vub25jZW5vbmNl\n1765650030000",
  pub: "BCULJl2X0j-3yNC3b0XVQRlyG8CEq8tHob_DmrMXM88XTQkT5_ohDf85FH-FOUdV4oGUM_VADE0niHjZOMyqqgg",
  sig: "MEYCIQDEqzrrPs8gdIscjlNKxsxv3PxGBhHNZvW4CsEpXRs46gIhAOfx_nhsN4kut4yr2vGsls96U1YCMQfW9Ghn1fHe_jYk",
}

test("call crypto: the shared vectors (leg key, frames, hello, start message, signature)", () => {
  const secret = fromB64url(CV.secret)
  const key = callKey(secret, CV.callId, CV.nonce)
  assert.equal(key.toString("hex"), CV.key)
  const pcm = Buffer.from(CV.pcm, "hex")
  assert.equal(sealFrame(key, CALL_UP, 0n, KIND_AUDIO, pcm).toString("hex"), CV.up0)
  assert.equal(sealFrame(key, CALL_DOWN, 5n, KIND_CONTROL, Buffer.from('{"t":"flush"}')).toString("hex"), CV.down5)
  const up = openFrame(key, CALL_UP, Buffer.from(CV.up0, "hex"))
  assert.deepEqual([up.seq, up.kind, up.body.toString("hex")], [0n, KIND_AUDIO, CV.pcm])
  assert.throws(() => openFrame(key, CALL_DOWN, Buffer.from(CV.up0, "hex")), "the direction is bound in")
  assert.throws(() => openFrame(callKey(secret, CV.callId, "other"), CALL_UP, Buffer.from(CV.up0, "hex")), "each leg has its own key")
  const moved = Buffer.from(CV.up0, "hex")
  moved[7] = 1 // claims seq 1
  assert.throws(() => openFrame(key, CALL_UP, moved), "the seq is bound in")
  assert.deepEqual(open(boxKey(secret), "call/hello", CV.hello), CV.helloPlain)
  assert.equal(seal(boxKey(secret), "call/hello", CV.helloPlain, Buffer.from("a0a1a2a3a4a5a6a7a8a9aaab", "hex")), CV.hello)
  const msg = callMessage({ core: "c0ffee0123456789", device: "d1d2d3d4d5d6d7d8", callId: CV.callId, nonce: CV.nonce, expiresAt: 1765650030000 })
  assert.equal(msg.toString("utf8"), CV.msgText)
  assert.ok(verifyApproval(CV.pub, msg, CV.sig))
  assert.ok(!verifyApproval(CV.pub, callMessage({ core: "c0ffee0123456789", device: "d1d2d3d4d5d6d7d8", callId: CV.callId, nonce: "other", expiresAt: 1765650030000 }), CV.sig), "the nonce is signed")
})
