/**
 * A stand-in for the iOS approver app (assistant/ios) and for Apple's push
 * service, for tests and the smoke run: the phone pairs from a QR's text,
 * syncs, and answers with a software P-256 key in place of the Secure
 * Enclave's; the fake APNs is a plain HTTP/2 server that records pushes.
 * The protocol is docs/assistant-security.md, "The protocol (v1)".
 */
import { generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto"
import { createServer, type Http2Server } from "node:http2"
import { approvalMessage, b64url, boxKey, fromB64url, open, seal } from "../src/security/phone/crypto.ts"

export interface Qr {
  v: number
  core: string
  name: string
  urls: string[]
  code: string
  secret: string
  exp: number
}

export function parseQr(text: string): Qr {
  const m = /^assistant-approver:\/\/pair\?p=([A-Za-z0-9_-]+)$/.exec(text)
  if (!m) throw new Error(`not a pairing QR: ${text.slice(0, 60)}`)
  return JSON.parse(fromB64url(m[1]).toString("utf8"))
}

export function softwareKey(): { privateKey: KeyObject; publicX963: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" })
  const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string }
  return { privateKey, publicX963: b64url(Buffer.concat([Buffer.from([4]), fromB64url(jwk.x), fromB64url(jwk.y)])) }
}

export interface PendingRequest {
  rid: string
  nonce: string
  action: string
  tool: string
  at: number
  expiresAt: number
}

export class FakePhone {
  key = softwareKey()
  deviceId = ""
  private secret: Buffer
  private url: string

  constructor(readonly qr: Qr) {
    this.secret = fromB64url(qr.secret)
    this.url = qr.urls[0]
  }

  static fromQr(text: string): FakePhone {
    return new FakePhone(parseQr(text))
  }

  /** Posts one sealed request; returns the HTTP status and the opened reply (or the plain error). */
  async raw(op: string, body: Record<string, unknown>, opts: { id?: string; secret?: Buffer; n?: string; ts?: number } = {}): Promise<{ status: number; reply: any }> {
    const key = boxKey(opts.secret ?? this.secret)
    const plain = { ts: opts.ts ?? Date.now(), n: opts.n ?? b64url(randomBytes(16)), ...body }
    const res = await fetch(`${this.url}/v1/${op}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: opts.id ?? (op === "pair" ? this.qr.code : this.deviceId), box: seal(key, op, plain) }),
      signal: AbortSignal.timeout(5000),
    })
    const j: any = await res.json()
    return { status: res.status, reply: res.status === 200 ? open(key, `${op}/reply`, j.box) : j }
  }

  async pair(device: { name?: string; apnsToken?: string; apnsEnv?: "development" | "production" } = {}) {
    const r = await this.raw("pair", { device: { name: device.name ?? "Test iPhone", publicKey: this.key.publicX963, apnsToken: device.apnsToken ?? "ab".repeat(32), apnsEnv: device.apnsEnv ?? "development" } })
    if (r.status !== 200 || !r.reply.ok) throw new Error(`pair failed: ${r.status} ${JSON.stringify(r.reply)}`)
    this.deviceId = r.reply.deviceId
    return r.reply
  }

  async sync(apnsToken?: string): Promise<{ pending: PendingRequest[]; history: any[]; name: string }> {
    const r = await this.raw("sync", apnsToken ? { apnsToken } : {})
    if (r.status !== 200) throw new Error(`sync failed: ${r.status} ${JSON.stringify(r.reply)}`)
    return r.reply
  }

  signature(p: PendingRequest, key: KeyObject = this.key.privateKey): string {
    const msg = approvalMessage({ core: this.qr.core, device: this.deviceId, rid: p.rid, nonce: p.nonce, expiresAt: p.expiresAt, action: p.action })
    return b64url(sign("sha256", msg, { key, dsaEncoding: "der" }))
  }

  async approve(p: PendingRequest, key?: KeyObject) {
    return (await this.raw("answer", { rid: p.rid, decision: "approved", signature: this.signature(p, key) })).reply
  }

  async deny(p: PendingRequest) {
    return (await this.raw("answer", { rid: p.rid, decision: "denied" })).reply
  }

  async unpair() {
    return this.raw("unpair", {})
  }
}

export interface PushSeen {
  path: string
  headers: Record<string, string | string[] | undefined>
  payload: any
}

/** Apple's push service, faked: records each push and answers 200 (or `status`). */
export class FakeApns {
  pushes: PushSeen[] = []
  status = 200
  private waiters: ((p: PushSeen) => void)[] = []

  private constructor(private server: Http2Server, readonly origin: string) {}

  static async start(): Promise<FakeApns> {
    const server = createServer()
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const a = server.address()
    const apns = new FakeApns(server, `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}`)
    server.on("stream", (stream, headers) => {
      let body = ""
      stream.setEncoding("utf8")
      stream.on("data", (d) => (body += d))
      stream.on("end", () => {
        const push: PushSeen = { path: String(headers[":path"]), headers, payload: JSON.parse(body || "null") }
        apns.pushes.push(push)
        stream.respond({ ":status": apns.status, "content-type": "application/json" })
        stream.end(apns.status === 200 ? "" : JSON.stringify({ reason: "BadDeviceToken" }))
        for (const w of apns.waiters.splice(0)) w(push)
      })
    })
    return apns
  }

  next(timeoutMs = 10_000): Promise<PushSeen> {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("no push")), timeoutMs)
      this.waiters.push((p) => {
        clearTimeout(t)
        resolve(p)
      })
    })
  }

  close() {
    this.server.close()
  }
}

/** An APNs key like Apple's .p8 (a PKCS#8 P-256 key), and its public half to check the JWT with. */
export function apnsTestKey(): { pem: string; publicKey: KeyObject } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" })
  return { pem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(), publicKey }
}
