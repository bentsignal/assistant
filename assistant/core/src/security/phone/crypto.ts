import { createCipheriv, createDecipheriv, createHash, createPublicKey, hkdfSync, randomBytes, verify, type KeyObject } from "node:crypto"

/**
 * The phone approver's wire crypto (docs/assistant-security.md, "The phone
 * approver"). Mirrored in the iOS app (assistant/ios); the test vectors in
 * test/phone.test.ts pin both sides to the same bytes.
 *
 * - Every body between the app and Core is sealed with AES-256-GCM under a
 *   key derived (HKDF-SHA256) from the pairing secret the QR code carried:
 *   only the paired phone and Core can read or forge one, without TLS or
 *   certificates. The sealed box is CryptoKit's `combined` layout:
 *   nonce (12) || ciphertext || tag (16), base64url. The AAD names the
 *   operation, so a box for one can't be replayed as another.
 * - An approval is also signed by the app's Secure Enclave key (P-256,
 *   usable only after Face ID): the shared secret alone can't approve.
 */

export const PROTOCOL = 1

export function b64url(buf: Uint8Array): string {
  return Buffer.from(buf).toString("base64url")
}

export function fromB64url(s: string): Buffer {
  return Buffer.from(s, "base64url")
}

/** The AES key for a pairing secret (32 random bytes). */
export function boxKey(secret: Uint8Array): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, Buffer.from("assistant-approver"), Buffer.from("v1 box"), 32))
}

export function aad(op: string): Buffer {
  return Buffer.from(`assistant-approver/v1/${op}`)
}

export function seal(key: Uint8Array, op: string, plaintext: unknown, nonce: Uint8Array = randomBytes(12)): string {
  const c = createCipheriv("aes-256-gcm", key, nonce)
  c.setAAD(aad(op))
  const body = Buffer.concat([c.update(Buffer.from(JSON.stringify(plaintext), "utf8")), c.final()])
  return b64url(Buffer.concat([nonce, body, c.getAuthTag()]))
}

/** Opens a box; throws when it wasn't sealed with this key for this operation. */
export function open(key: Uint8Array, op: string, box: string): any {
  const raw = fromB64url(box)
  if (raw.length < 12 + 16) throw new Error("box too short")
  const d = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12))
  d.setAAD(aad(op))
  d.setAuthTag(raw.subarray(raw.length - 16))
  const text = Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]).toString("utf8")
  return JSON.parse(text)
}

export function sha256hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

/**
 * The bytes an approval signs: what would run (its hash), which request
 * (and its one-time nonce), on which Core and phone, and until when.
 */
export function approvalMessage(m: { core: string; device: string; rid: string; nonce: string; expiresAt: number; action: string }): Buffer {
  return Buffer.from(["assistant-approval/v1", m.core, m.device, m.rid, m.nonce, String(m.expiresAt), sha256hex(m.action)].join("\n"), "utf8")
}

/** A P-256 public key from its X9.63 bytes (0x04 || X || Y, CryptoKit's `x963Representation`). */
export function p256FromX963(raw: Uint8Array): KeyObject {
  if (raw.length !== 65 || raw[0] !== 4) throw new Error("not an uncompressed P-256 key")
  const x = b64url(raw.subarray(1, 33))
  const y = b64url(raw.subarray(33, 65))
  return createPublicKey({ key: { kty: "EC", crv: "P-256", x, y }, format: "jwk" })
}

/** Verifies an ECDSA P-256 / SHA-256 signature in DER (CryptoKit's `derRepresentation`). */
export function verifyApproval(publicKeyX963: string, message: Buffer, signature: string): boolean {
  try {
    return verify("sha256", message, { key: p256FromX963(fromB64url(publicKeyX963)), dsaEncoding: "der" }, fromB64url(signature))
  } catch {
    return false
  }
}

// ---- calls (docs/assistant-call.md) -------------------------------------------

/** Direction tags: the first 4 bytes of a call frame's AES-GCM nonce. */
export const CALL_UP = 1
export const CALL_DOWN = 2
export const CALL_AAD = Buffer.from("assistant-call/v1")
/** A call frame's plaintext starts with its kind. */
export const KIND_AUDIO = 1
export const KIND_CONTROL = 2

/** The AES key for one leg of a call: the pairing secret, the call's id and the leg's hello nonce. */
export function callKey(secret: Uint8Array, callId: string, nonce: string): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, Buffer.from("assistant-call"), Buffer.from(`v1 call\n${callId}\n${nonce}`, "utf8"), 32))
}

function callNonce(dir: number, seq: bigint): Buffer {
  const n = Buffer.alloc(12)
  n.writeUInt32BE(dir, 0)
  n.writeBigUInt64BE(seq, 4)
  return n
}

/** One call frame (a WebSocket binary message): seq (8, big-endian) || ciphertext || tag (16). */
export function sealFrame(key: Uint8Array, dir: number, seq: bigint, kind: number, body: Uint8Array): Buffer {
  const c = createCipheriv("aes-256-gcm", key, callNonce(dir, seq))
  c.setAAD(CALL_AAD)
  const head = Buffer.alloc(8)
  head.writeBigUInt64BE(seq)
  const ct = Buffer.concat([c.update(Buffer.from([kind])), c.update(body), c.final()])
  return Buffer.concat([head, ct, c.getAuthTag()])
}

/** Opens a call frame; throws when it wasn't sealed with this key in this direction. */
export function openFrame(key: Uint8Array, dir: number, frame: Uint8Array): { seq: bigint; kind: number; body: Buffer } {
  const raw = Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength)
  if (raw.length < 8 + 1 + 16) throw new Error("frame too short")
  const seq = raw.readBigUInt64BE(0)
  const d = createDecipheriv("aes-256-gcm", key, callNonce(dir, seq))
  d.setAAD(CALL_AAD)
  d.setAuthTag(raw.subarray(raw.length - 16))
  const plain = Buffer.concat([d.update(raw.subarray(8, raw.length - 16)), d.final()])
  return { seq, kind: plain[0], body: plain.subarray(1) }
}

/** The bytes the phone signs to start a call (Face ID): which call, its one-time nonce, on which Core and phone, until when. */
export function callMessage(m: { core: string; device: string; callId: string; nonce: string; expiresAt: number }): Buffer {
  return Buffer.from(["assistant-call/v1", m.core, m.device, m.callId, m.nonce, String(m.expiresAt)].join("\n"), "utf8")
}
