/**
 * The call socket for fake-core.ts: just enough of Core's side of
 * docs/assistant-call.md to call the app in the simulator. It checks the
 * signed start, resumes a dropped leg within 20 s, logs his audio's level
 * once a second, and sends her side as silence (nothing plays out loud), with
 * the control frames on demand. A minimal RFC 6455 server (no extensions).
 */
import { createHash, randomBytes } from "node:crypto"
import type { IncomingMessage, Server } from "node:http"
import type { Duplex } from "node:stream"
import { b64url, boxKey, CALL_DOWN, CALL_UP, callKey, callMessage, fromB64url, KIND_AUDIO, KIND_CONTROL, open, openFrame, seal, sealFrame, verifyApproval } from "../../core/src/security/phone/crypto.ts"

export interface CallDevice {
  id: string
  publicKey: string
  secret: string
}

interface Call {
  id: string
  leg: Leg | null
  lostAt: number
  frames: number
  sum: number
}

const GRACE_MS = 20_000

export class FakeCalls {
  call: Call | null = null

  constructor(
    private core: () => string,
    private device: () => CallDevice | undefined,
    private name: string,
    private log: (line: string) => void,
  ) {}

  attach(server: Server) {
    if ((server as any).__fakeCalls) return
    ;(server as any).__fakeCalls = true
    server.on("upgrade", (req: IncomingMessage, socket: Duplex) => this.upgrade(req, socket))
  }

  private upgrade(req: IncomingMessage, socket: Duplex) {
    const url = new URL(req.url ?? "/", "http://x")
    const device = this.device()
    if (url.pathname !== "/v1/call") return socket.destroy()
    if (!device || url.searchParams.get("id") !== device.id) {
      const body = '{"error":"unpaired"}'
      socket.end(`HTTP/1.1 410 Gone\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`)
      return
    }
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64")
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    new Leg(this, socket, device)
  }

  // ---- the control port ----------------------------------------------------------

  control(t: string, extra: Record<string, unknown> = {}) {
    const leg = this.call?.leg
    if (!leg) return false
    leg.control({ t, ...extra })
    if (t === "end") {
      leg.close()
      this.call = null
    }
    return true
  }

  /** Drops the socket without an `end`: the phone should resume. */
  drop() {
    const leg = this.call?.leg
    if (!leg) return false
    leg.socket.destroy()
    return true
  }

  // ---- for Leg ---------------------------------------------------------------------

  start(leg: Leg, body: any): { ok: true; callId: string } | { ok: false; error: string } {
    const device = leg.device
    if (body.resume) {
      const c = this.call
      if (!c || c.id !== body.resume || (c.leg && c.leg !== leg && !c.leg.closed)) return { ok: false, error: "unknown call" }
      if (c.leg === null && Date.now() - c.lostAt > GRACE_MS) return { ok: false, error: "unknown call" }
      c.leg = leg
      this.log(`call ${c.id}: resumed`)
      return { ok: true, callId: c.id }
    }
    if (body.callId !== leg.callId || body.nonce !== leg.nonce) return { ok: false, error: "bad request" }
    if (Date.now() > leg.expiresAt) return { ok: false, error: "expired" }
    const msg = callMessage({ core: this.core(), device: device.id, callId: leg.callId, nonce: leg.nonce, expiresAt: leg.expiresAt })
    if (!verifyApproval(device.publicKey, msg, body.signature ?? "")) return { ok: false, error: "bad signature" }
    if (this.call?.leg && !this.call.leg.closed) return { ok: false, error: "busy" }
    this.call = { id: leg.callId, leg, lostAt: 0, frames: 0, sum: 0 }
    this.log(`call ${leg.callId}: started (signature checks out)`)
    return { ok: true, callId: leg.callId }
  }

  legClosed(leg: Leg, clean: boolean) {
    const c = this.call
    if (!c || c.leg !== leg) return
    if (clean) {
      this.log(`call ${c.id}: ended`)
      this.call = null
    } else {
      this.log(`call ${c.id}: leg lost; waiting ${GRACE_MS / 1000} s`)
      c.leg = null
      c.lostAt = Date.now()
    }
  }

  audio(pcm: Buffer) {
    const c = this.call
    if (!c) return
    for (let i = 0; i + 1 < pcm.length; i += 2) {
      const s = pcm.readInt16LE(i) / 32768
      c.sum += s * s
    }
    c.frames++
    if (c.frames % 50 === 0) {
      const rms = Math.sqrt(c.sum / (50 * (pcm.length / 2)))
      this.log(`call ${c.id}: ${c.frames} frames up, level ${(20 * Math.log10(rms + 1e-9)).toFixed(0)} dBFS`)
      c.sum = 0
    }
  }

  get herName() {
    return this.name
  }
}

class Leg {
  callId: string
  nonce = b64url(randomBytes(16))
  expiresAt = Date.now() + 30_000
  started = false
  closed = false
  key: Buffer | null = null
  private upSeq = 0n
  private downSeq = 0n
  private buf = Buffer.alloc(0)
  private timer: NodeJS.Timeout | null = null
  private ping: NodeJS.Timeout
  private ended = false

  constructor(
    private calls: FakeCalls,
    readonly socket: Duplex,
    readonly device: CallDevice,
  ) {
    this.callId = randomBytes(8).toString("hex")
    socket.on("data", (d: Buffer) => this.data(d))
    socket.on("close", () => this.gone())
    socket.on("error", () => this.gone())
    this.text({ box: seal(boxKey(fromB64url(device.secret)), "call/hello", { ts: Date.now(), callId: this.callId, nonce: this.nonce, expiresAt: this.expiresAt }) })
    this.ping = setInterval(() => this.frame(9, Buffer.alloc(0)), 5000)
  }

  private gone() {
    if (this.closed) return
    this.closed = true
    clearInterval(this.ping)
    if (this.timer) clearInterval(this.timer)
    if (this.started) this.calls.legClosed(this, this.ended)
  }

  close() {
    this.ended = true
    this.frame(8, Buffer.from([0x03, 0xe8]))
    this.socket.end()
  }

  control(json: Record<string, unknown>) {
    this.send(KIND_CONTROL, Buffer.from(JSON.stringify(json)))
  }

  private send(kind: number, body: Buffer) {
    if (!this.key || this.closed) return
    this.frame(2, sealFrame(this.key, CALL_DOWN, this.downSeq++, kind, body))
  }

  private text(json: unknown) {
    this.frame(1, Buffer.from(JSON.stringify(json)))
  }

  private frame(opcode: number, payload: Buffer) {
    if (this.closed) return
    const n = payload.length
    const head = n < 126 ? Buffer.from([0x80 | opcode, n]) : n < 65536 ? Buffer.from([0x80 | opcode, 126, n >> 8, n & 255]) : Buffer.concat([Buffer.from([0x80 | opcode, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b })()])
    this.socket.write(Buffer.concat([head, payload]))
  }

  private data(d: Buffer) {
    this.buf = Buffer.concat([this.buf, d])
    for (;;) {
      if (this.buf.length < 2) return
      const opcode = this.buf[0] & 15
      const masked = (this.buf[1] & 128) !== 0
      let len = this.buf[1] & 127
      let off = 2
      if (len === 126) {
        if (this.buf.length < 4) return
        len = this.buf.readUInt16BE(2)
        off = 4
      } else if (len === 127) {
        if (this.buf.length < 10) return
        len = Number(this.buf.readBigUInt64BE(2))
        off = 10
      }
      const maskAt = off
      if (masked) off += 4
      if (this.buf.length < off + len) return
      const payload = Buffer.from(this.buf.subarray(off, off + len))
      if (masked) for (let i = 0; i < len; i++) payload[i] ^= this.buf[maskAt + (i % 4)]
      this.buf = this.buf.subarray(off + len)
      this.message(opcode, payload)
    }
  }

  private message(opcode: number, payload: Buffer) {
    if (opcode === 8) return this.socket.end()
    if (opcode === 9) return this.frame(10, payload)
    if (opcode === 1 && !this.started) return this.start(payload)
    if (opcode === 2 && this.key) {
      let f
      try {
        f = openFrame(this.key, CALL_UP, payload)
      } catch {
        this.calls["log"]("call: an up frame didn't open; closing the leg")
        return this.socket.destroy()
      }
      if (f.seq !== this.upSeq++) {
        this.calls["log"](`call: up frame ${f.seq} out of order; closing the leg`)
        return this.socket.destroy()
      }
      if (f.kind === KIND_AUDIO) this.calls.audio(f.body)
      else if (f.kind === KIND_CONTROL) {
        const c = JSON.parse(f.body.toString("utf8"))
        this.calls["log"](`call: ${JSON.stringify(c)} from the phone`)
        if (c.t === "hangup") {
          this.control({ t: "end", reason: "hangup" })
          this.close()
        }
      }
    }
  }

  private start(payload: Buffer) {
    const key = boxKey(fromB64url(this.device.secret))
    let body: any
    try {
      body = open(key, "call/start", JSON.parse(payload.toString("utf8")).box)
    } catch {
      return this.socket.destroy()
    }
    if (Math.abs(body.ts - Date.now()) > 120_000) return this.refuse("bad request")
    const r = this.calls.start(this, body)
    if (!r.ok) return this.refuse(r.error)
    this.started = true
    this.text({ box: seal(key, "call/start/reply", { ts: Date.now(), ok: true, callId: r.callId, name: this.calls.herName, up: { rate: 16000, format: "s16le" }, down: { rate: 24000, format: "s16le" }, frameMs: 20 }) })
    this.key = callKey(fromB64url(this.device.secret), r.callId, this.nonce)
    // Her side: silence every 20 ms (the stream never pauses).
    const silence = Buffer.alloc(480 * 2)
    this.timer = setInterval(() => this.send(KIND_AUDIO, silence), 20)
    this.control({ t: "state", state: "listening" })
  }

  private refuse(error: string) {
    this.calls["log"](`call: refused (${error})`)
    this.text({ box: seal(boxKey(fromB64url(this.device.secret)), "call/start/reply", { ts: Date.now(), ok: false, error }) })
    this.socket.end()
  }
}
