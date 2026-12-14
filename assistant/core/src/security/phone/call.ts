import { randomBytes } from "node:crypto"
import type { IncomingMessage } from "node:http"
import type { Duplex } from "node:stream"
import { b64url, boxKey, CALL_DOWN, CALL_UP, callKey, callMessage, fromB64url, KIND_AUDIO, KIND_CONTROL, open, openFrame, seal, sealFrame, verifyApproval } from "./crypto.ts"
import { acceptUpgrade, refuseUpgrade, type WsConn } from "./ws.ts"

/**
 * Calls from his iPhone (docs/assistant-call.md): the call socket on the
 * phone port. A WebSocket per leg; the first messages are the hello and
 * the Face ID-signed start, sealed with the pairing key, then every frame
 * is sealed with the leg's own key. This class owns the socket, the crypto
 * and liveness; what a call means to her conversation is the hooks'
 * (src/call.ts).
 */
export const UP_RATE = 16_000
export const DOWN_RATE = 24_000
export const FRAME_MS = 20
/** No frame from the phone for this long: the link is lost. */
export const LOST_MS = 2_000
/** A lost call waits this long for the phone to resume it. */
export const GRACE_MS = 20_000
/** The phone has this long after the hello to start. */
export const HELLO_MS = 30_000
const PING_MS = 5_000
const TICK_MS = 250

export type EndReason = "hangup" | "bye" | "lost" | "replaced" | "unpaired" | "off" | "app" | "quit"
export type Refusal = { error: string; reason?: string }

export interface CallDevice {
  id: string
  name: string
  publicKey: string
  secret: string
}

export interface CallHooks {
  log: (line: string) => void
  /** A new call wants to start: null to take it, or why not (asks the App, so it may wait). */
  begin: (call: { id: string; device: string }) => Promise<Refusal | null>
  /** It started (the phone was told). */
  started: (call: { id: string; device: string }) => void
  /** His audio: mono s16le at UP_RATE. */
  audio: (pcm: Buffer) => void
  /** The leg dropped: the call waits GRACE_MS for a new one. */
  lost: () => void
  resumed: () => void
  ended: (reason: EndReason) => void
}

export interface CallOptions {
  core: () => string
  device: () => CallDevice | undefined
  name: () => string
  /** The approver's freshness check (`ts` and the one-time `n`): null when fresh. */
  fresh: (body: any) => string | null
  hooks: () => CallHooks | undefined
  now?: () => number
  /** File-only `security.approval.phone.call` (tests shorten them). */
  timing?: () => { lostSeconds?: number; graceSeconds?: number } | undefined
}

interface Leg {
  ws: WsConn
  key: Buffer
  up: bigint
  down: bigint
  lastAt: number
}

interface Call {
  id: string
  device: string
  startedAt: number
  leg: Leg | null
  lostAt: number
}

export class PhoneCalls {
  call: Call | null = null
  private timer: NodeJS.Timeout | null = null
  private lastPing = 0
  private now: () => number
  /** A new call between its start and the App's answer: nothing else may start. */
  private starting = false

  constructor(private o: CallOptions) {
    this.now = o.now ?? Date.now
  }

  get active(): boolean {
    return !!this.call
  }

  private log(line: string) {
    this.o.hooks()?.log(`call: ${line}`)
  }

  /** An upgrade on the phone port: `/v1/call?id=<deviceId>`. */
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const url = new URL(req.url ?? "/", "http://phone")
    if (url.pathname !== "/v1/call") return refuseUpgrade(socket, 404, { error: "not found" })
    const d = this.o.device()
    if (!d || url.searchParams.get("id") !== d.id) return refuseUpgrade(socket, 410, { error: "unpaired" })
    const ws = acceptUpgrade(req, socket, head)
    if (!ws) return
    const secret = fromB64url(d.secret)
    const box = boxKey(secret)
    const hello = { ts: this.now(), callId: randomBytes(8).toString("hex"), nonce: b64url(randomBytes(16)), expiresAt: this.now() + HELLO_MS }
    ws.sendText(JSON.stringify({ box: seal(box, "call/hello", hello) }))
    const timeout = setTimeout(() => {
      this.log(`a socket from ${ws.remote} never started; closed`)
      ws.close(1008, "no start")
    }, HELLO_MS)
    timeout.unref?.()
    ws.on("close", () => clearTimeout(timeout))
    ws.once("binary", () => ws.close(1002, "start first"))
    ws.once("text", (text: string) => {
      clearTimeout(timeout)
      ws.removeAllListeners("binary")
      void this.start(ws, d, secret, box, hello, text).catch((err) => {
        this.log(`start failed: ${err.message}`)
        ws.close(1011, "internal")
      })
    })
  }

  private async start(ws: WsConn, d: CallDevice, secret: Buffer, box: Buffer, hello: { callId: string; nonce: string; expiresAt: number }, text: string) {
    const refuse = (error: string, reason?: string) => {
      this.log(`refused a call from ${ws.remote}: ${error}${reason ? ` (${reason})` : ""}`)
      ws.sendText(JSON.stringify({ box: seal(box, "call/start/reply", { ts: this.now(), ok: false, error, ...(reason ? { reason } : {}) }) }))
      ws.close(1000, error)
    }
    let body: any
    try {
      body = open(box, "call/start", JSON.parse(text).box)
    } catch {
      this.log(`a start from ${ws.remote} that didn't open (wrong key); closed`)
      return ws.close(1008, "bad box")
    }
    if (this.o.fresh(body)) return refuse("bad request")
    if (body.nonce !== hello.nonce) return refuse("bad request")
    if (this.now() > hello.expiresAt) return refuse("expired")
    const accept = (callId: string) => {
      const leg: Leg = { ws, key: callKey(secret, callId, hello.nonce), up: 0n, down: 0n, lastAt: this.now() }
      ws.sendText(JSON.stringify({ box: seal(box, "call/start/reply", { ts: this.now(), ok: true, callId, name: this.o.name(), up: { rate: UP_RATE, format: "s16le" }, down: { rate: DOWN_RATE, format: "s16le" }, frameMs: FRAME_MS }) }))
      return leg
    }

    if (typeof body.resume === "string") {
      const c = this.call
      if (!c || c.id !== body.resume || c.device !== d.id) return refuse("unknown call")
      if (c.leg) this.dropLeg(c, "a new leg replaced it")
      c.leg = accept(c.id)
      this.watch(c, c.leg)
      this.log(`${c.id} resumed from ${ws.remote}`)
      this.o.hooks()?.resumed()
      return
    }

    if (body.callId !== hello.callId) return refuse("bad request")
    const msg = callMessage({ core: this.o.core(), device: d.id, callId: hello.callId, nonce: hello.nonce, expiresAt: hello.expiresAt })
    if (typeof body.signature !== "string" || !verifyApproval(d.publicKey, msg, body.signature)) return refuse("bad signature")
    if (this.starting || this.call?.leg) return refuse("busy")
    const hooks = this.o.hooks()
    if (!hooks) return refuse("not ready", "She isn't running yet.")
    // A call in its grace (its leg dropped): the phone's new call replaces it.
    if (this.call) this.end("replaced")
    this.starting = true
    let no: Refusal | null
    try {
      no = await hooks.begin({ id: hello.callId, device: d.name })
    } finally {
      this.starting = false
    }
    if (no) return refuse(no.error, no.reason)
    if (ws.closed) {
      this.log(`${hello.callId}: the phone went away while it started`)
      this.call = { id: hello.callId, device: d.id, startedAt: this.now(), leg: null, lostAt: this.now() }
      hooks.started({ id: hello.callId, device: d.name })
      this.lostLeg(this.call)
      this.tick()
      return
    }
    const c: Call = { id: hello.callId, device: d.id, startedAt: this.now(), leg: null, lostAt: 0 }
    this.call = c
    c.leg = accept(c.id)
    this.watch(c, c.leg)
    this.log(`${c.id} started from ${d.name} at ${ws.remote}`)
    hooks.started({ id: c.id, device: d.name })
    this.tick()
  }

  private watch(c: Call, leg: Leg) {
    leg.ws.on("binary", (data: Buffer) => {
      if (c.leg !== leg) return
      let f: ReturnType<typeof openFrame>
      try {
        f = openFrame(leg.key, CALL_UP, data)
      } catch {
        this.dropLeg(c, "a frame that didn't open")
        return
      }
      if (f.seq !== leg.up) {
        this.dropLeg(c, `frame ${f.seq} where ${leg.up} was due`)
        return
      }
      leg.up++
      leg.lastAt = this.now()
      if (f.kind === KIND_AUDIO) this.o.hooks()?.audio(f.body)
      else if (f.kind === KIND_CONTROL) this.control(c, f.body)
    })
    leg.ws.on("text", () => this.dropLeg(c, "text after the start"))
    leg.ws.on("close", () => {
      if (c.leg === leg) this.lostLeg(c, "the socket closed")
    })
  }

  private control(c: Call, body: Buffer) {
    let m: any
    try {
      m = JSON.parse(body.toString("utf8"))
    } catch {
      return
    }
    switch (m?.t) {
      case "hangup":
        this.log(`${c.id}: he hung up`)
        this.end("hangup")
        break
      case "mute":
        this.log(`${c.id}: ${m.on ? "muted" : "unmuted"} on the phone`)
        break
    }
  }

  /** Her audio for the phone: mono s16le at DOWN_RATE; `flush` first drops what the phone has buffered. */
  sendAudio(pcm: Buffer, flush = false) {
    const leg = this.call?.leg
    if (!leg) return
    if (flush) this.send(leg, KIND_CONTROL, Buffer.from(JSON.stringify({ t: "flush" })))
    if (pcm.length) this.send(leg, KIND_AUDIO, pcm)
  }

  sendControl(m: { t: string; [k: string]: unknown }) {
    const leg = this.call?.leg
    if (leg) this.send(leg, KIND_CONTROL, Buffer.from(JSON.stringify(m)))
  }

  private send(leg: Leg, kind: number, body: Buffer) {
    leg.ws.sendBinary(sealFrame(leg.key, CALL_DOWN, leg.down++, kind, body))
  }

  /** Ends the call from her side (or after the grace); the phone is told why. */
  end(reason: EndReason) {
    const c = this.call
    if (!c) return
    this.call = null
    if (c.leg) {
      this.send(c.leg, KIND_CONTROL, Buffer.from(JSON.stringify({ t: "end", reason })))
      c.leg.ws.close(1000, reason)
      c.leg = null
    }
    this.log(`${c.id} ended (${reason}) after ${Math.round((this.now() - c.startedAt) / 1000)} s`)
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.o.hooks()?.ended(reason)
  }

  private dropLeg(c: Call, why: string) {
    const leg = c.leg
    if (!leg) return
    leg.ws.destroy()
    this.lostLeg(c, why)
  }

  private lostLeg(c: Call, why = "") {
    if (this.call !== c) return
    if (c.leg) {
      const ws = c.leg.ws
      c.leg = null
      if (!ws.closed) ws.destroy()
    }
    c.lostAt = this.now()
    this.log(`${c.id}: the link is lost${why ? ` (${why})` : ""}; waiting ${this.o.timing?.()?.graceSeconds ?? GRACE_MS / 1000} s for the phone`)
    this.o.hooks()?.lost()
  }

  /** Liveness: lost after LOST_MS without a frame, over after GRACE_MS lost; pings while up. */
  private tick() {
    if (this.timer) return
    this.timer = setInterval(() => {
      const c = this.call
      if (!c) {
        if (this.timer) clearInterval(this.timer)
        this.timer = null
        return
      }
      const now = this.now()
      const t = this.o.timing?.() ?? {}
      const lostMs = (t.lostSeconds ?? LOST_MS / 1000) * 1000
      if (c.leg && now - c.leg.lastAt > lostMs) this.dropLeg(c, `nothing for ${lostMs / 1000} s`)
      else if (!c.leg && now - c.lostAt > (t.graceSeconds ?? GRACE_MS / 1000) * 1000) this.end("lost")
      else if (c.leg && now - this.lastPing > PING_MS) {
        this.lastPing = now
        c.leg.ws.ping()
      }
    }, TICK_MS)
    this.timer.unref?.()
  }
}
