/**
 * A stand-in for the iOS approver app (assistant/ios) and for Apple's push
 * service, for tests and the smoke run: the phone pairs from a QR's text,
 * syncs, and answers with a software P-256 key in place of the Secure
 * Enclave's; the fake APNs is a plain HTTP/2 server that records pushes.
 * The protocol is docs/assistant-security.md, "The protocol (v1)".
 * It also calls her (FakeCall): docs/assistant-call.md.
 */
import { generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto"
import { createServer, type Http2Server } from "node:http2"
import { approvalMessage, b64url, boxKey, CALL_DOWN, CALL_UP, callKey, callMessage, fromB64url, KIND_AUDIO, KIND_CONTROL, open, openFrame, seal, sealFrame } from "../src/security/phone/crypto.ts"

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

  /** Calls her (docs/assistant-call.md): resolves once she answers, rejects with her refusal. */
  call(opts: CallOptions = {}): Promise<FakeCall> {
    return FakeCall.start(this, this.secret, opts)
  }
}

export interface CallOptions {
  /** Resume this call (after a drop) instead of starting one. */
  resume?: string
  /** Sign with another key (it must be refused). */
  key?: KeyObject
  /** Change what's signed (it must be refused). */
  tamper?: boolean
}

/** A refused call: Core's `error` and `reason`. */
export class CallRefused extends Error {
  constructor(readonly error: string, readonly reason?: string) {
    super(`call refused: ${error}${reason ? ` (${reason})` : ""}`)
  }
}

const SAMPLE_UP = 16_000

/**
 * The phone's side of a call: the Face ID-signed start (a software key
 * here), then 20 ms frames of his audio up, continuously (silence when
 * nothing is queued), and her audio and controls down.
 */
export class FakeCall {
  callId = ""
  /** Her audio as it came: mono s16le at `downRate`, in order, with when each frame arrived. */
  down: { at: number; pcm: Buffer }[] = []
  controls: any[] = []
  downRate = 24_000
  ended: string | null = null
  closed = false
  private upSeq = 0n
  private downSeq = 0n
  private queue: Buffer[] = []
  private pump: NodeJS.Timeout | null = null
  private paused = false
  private waiters: (() => void)[] = []

  private constructor(
    private ws: WebSocket,
    private key: Buffer,
  ) {}

  static async start(phone: FakePhone, secret: Buffer, opts: CallOptions = {}): Promise<FakeCall> {
    const url = phone.qr.urls[0].replace(/^http/, "ws") + `/v1/call?id=${phone.deviceId}`
    const ws = new WebSocket(url)
    ws.binaryType = "arraybuffer"
    const box = boxKey(secret)
    const texts: string[] = []
    let wake: (() => void) | null = null
    let closed = false
    ws.addEventListener("message", (ev) => {
      if (typeof ev.data === "string") texts.push(ev.data)
      wake?.()
    })
    ws.addEventListener("close", () => {
      closed = true
      wake?.()
    })
    ws.addEventListener("error", () => {
      closed = true
      wake?.()
    })
    const nextText = async (): Promise<string> => {
      const deadline = Date.now() + 10_000
      while (!texts.length) {
        if (closed) throw new Error("the call socket closed")
        if (Date.now() > deadline) throw new Error("no message from Core")
        await new Promise<void>((r) => {
          wake = r
          setTimeout(r, 200)
        })
      }
      return texts.shift()!
    }
    const hello = open(box, "call/hello", JSON.parse(await nextText()).box)
    const body: Record<string, unknown> = { ts: Date.now(), n: b64url(randomBytes(16)), nonce: hello.nonce }
    if (opts.resume) body.resume = opts.resume
    else {
      const msg = callMessage({ core: phone.qr.core, device: phone.deviceId, callId: hello.callId, nonce: opts.tamper ? "tampered" : hello.nonce, expiresAt: hello.expiresAt })
      body.callId = hello.callId
      body.signature = b64url(sign("sha256", msg, { key: opts.key ?? phone.key.privateKey, dsaEncoding: "der" }))
    }
    ws.send(JSON.stringify({ box: seal(box, "call/start", body) }))
    const reply = open(box, "call/start/reply", JSON.parse(await nextText()).box)
    if (!reply.ok) {
      ws.close()
      throw new CallRefused(reply.error, reply.reason)
    }
    const call = new FakeCall(ws, callKey(secret, reply.callId, hello.nonce))
    call.callId = reply.callId
    call.downRate = reply.down?.rate ?? 24_000
    ws.addEventListener("message", (ev) => {
      if (typeof ev.data === "string") return
      call.frame(Buffer.from(ev.data as ArrayBuffer))
    })
    ws.addEventListener("close", () => {
      call.closed = true
      call.stopPump()
      call.notify()
    })
    call.startPump()
    return call
  }

  private frame(data: Buffer) {
    const f = openFrame(this.key, CALL_DOWN, data)
    if (f.seq !== this.downSeq) throw new Error(`down frame ${f.seq} where ${this.downSeq} was due`)
    this.downSeq++
    if (f.kind === KIND_AUDIO) this.down.push({ at: Date.now(), pcm: f.body })
    else if (f.kind === KIND_CONTROL) {
      const m = JSON.parse(f.body.toString("utf8"))
      this.controls.push({ ...m, at: Date.now() })
      if (m.t === "end") this.ended = m.reason
    }
    this.notify()
  }

  private notify() {
    for (const w of this.waiters.splice(0)) w()
  }

  private send(kind: number, body: Buffer) {
    if (this.closed) return
    this.ws.send(sealFrame(this.key, CALL_UP, this.upSeq++, kind, body))
  }

  /** 20 ms frames in real time: his queued audio, else silence. */
  private startPump() {
    const t0 = Date.now()
    let sent = 0
    this.pump = setInterval(() => {
      const due = Math.floor((Date.now() - t0) / 20)
      for (; sent < due; sent++) {
        if (this.paused) continue
        const head = this.queue.shift()
        this.send(KIND_AUDIO, head ?? Buffer.alloc((SAMPLE_UP / 50) * 2))
      }
    }, 5)
  }

  private stopPump() {
    if (this.pump) clearInterval(this.pump)
    this.pump = null
  }

  /** Queues his voice: mono f32 or s16le at 16 kHz, sent in real time. Resolves when it has all gone. */
  async say(samples: Float32Array | Buffer): Promise<void> {
    const pcm = Buffer.isBuffer(samples) ? samples : toS16(samples as Float32Array)
    const frame = (SAMPLE_UP / 50) * 2
    for (let i = 0; i < pcm.length; i += frame) {
      const f = Buffer.alloc(frame)
      pcm.copy(f, 0, i, Math.min(pcm.length, i + frame))
      this.queue.push(f)
    }
    while (this.queue.length && !this.closed) await sleep(20)
  }

  control(m: Record<string, unknown>) {
    this.send(KIND_CONTROL, Buffer.from(JSON.stringify(m)))
  }

  hangup() {
    this.control({ t: "hangup" })
  }

  /** Stops sending (the network went quiet) without closing; `resumeSending` picks up again. */
  pauseSending() {
    this.paused = true
  }

  resumeSending() {
    this.paused = false
  }

  /** Drops the socket without a word (the network died). */
  drop() {
    this.stopPump()
    this.closed = true
    this.ws.close()
  }

  /** Waits until `pred` holds (checked on every frame), or throws after `timeoutMs`. */
  async waitFor(pred: (c: FakeCall) => boolean, timeoutMs = 20_000, what = "the call"): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!pred(this)) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
      await new Promise<void>((r) => {
        this.waiters.push(r)
        setTimeout(r, 100)
      })
    }
  }

  /** Milliseconds of her audio louder than -50 dBFS (20 ms frames), since index `from`. */
  voicedMs(from = 0): number {
    let ms = 0
    for (const { pcm } of this.down.slice(from)) {
      let sum = 0
      const n = pcm.length >> 1
      for (let i = 0; i < n; i++) sum += pcm.readInt16LE(i * 2) ** 2
      const rms = Math.sqrt(sum / Math.max(1, n)) / 32768
      if (rms > 0.00316) ms += (n / this.downRate) * 1000
    }
    return Math.round(ms)
  }
}

export function toS16(samples: Float32Array): Buffer {
  const out = Buffer.alloc(samples.length * 2)
  for (let i = 0; i < samples.length; i++) out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32767))), i * 2)
  return out
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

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
