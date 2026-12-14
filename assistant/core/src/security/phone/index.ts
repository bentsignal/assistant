import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { hostname, networkInterfaces } from "node:os"
import { dirname, join } from "node:path"
import type { ApprovalRequest, Approver, Decision } from "../approvals.ts"
import { Apns, type ApnsEnv, type ApnsKey } from "./apns.ts"
import { approvalMessage, b64url, boxKey, fromB64url, open, p256FromX963, PROTOCOL, seal, verifyApproval } from "./crypto.ts"
import { PhoneCalls, type CallHooks } from "./call.ts"

/**
 * The phone approver (docs/assistant-security.md, "The phone approver"):
 * Shawn's iPhone approves sensitive actions with Face ID. Core pairs with
 * the app through a QR code, wakes it through APNs, and answers it on its
 * own port (`port`, every interface, only while a phone is paired or a QR
 * is showing). Every body is sealed with the pairing secret; an approval
 * is also signed by the app's Secure Enclave key.
 */
export const BUNDLE_ID = "com.bentsignal.assistant.approver"
export const PAIRING_MS = 5 * 60_000
/** How far a request's clock may be from Core's. */
const SKEW_MS = 120_000
const HISTORY = 20

export interface PhoneSettings {
  /** The port the phone reaches Core on. */
  port: number
  /** File-only: the interface to listen on (tests use 127.0.0.1); the QR then lists only it. */
  host?: string
  /** File-only `origin`: another APNs host (tests run a fake one). */
  apns?: { keyId?: string; teamId?: string; keyFile?: string; topic?: string; origin?: string }
  /** File-only: a call's liveness (docs/assistant-call.md; tests shorten it). */
  call?: { lostSeconds?: number; graceSeconds?: number }
}

export interface Device {
  id: string
  name: string
  /** The Secure Enclave key, X9.63, base64url. */
  publicKey: string
  apnsToken: string
  apnsEnv: ApnsEnv
  /** The pairing secret, base64url: the sealing key comes from it. */
  secret: string
  pairedAt: string
}

export type Outcome = "approved" | "denied" | "timeout" | "unavailable"

export interface HistoryEntry {
  rid: string
  action: string
  decision: Outcome
  at: number
}

interface Store {
  version: 1
  /** This Core's id: the app tells Cores apart by it. */
  core: string
  device?: Device
  history: HistoryEntry[]
}

interface Pending {
  req: ApprovalRequest
  nonce: string
  expiresAt: number
  resolve: (d: Decision) => void
  reject: (err: Error) => void
}

/** What Settings shows (Core sends it to the App as `{"cmd":"phone", …}`). */
export type PhoneState =
  | { state: "unpaired" }
  | { state: "pairing"; qr: string; expiresAt: number }
  | { state: "paired"; device: string; pairedAt: string; push: boolean }

export interface PhoneHooks {
  log: (line: string) => void
  /** Settings' view changed. */
  changed: (s: PhoneState) => void
  /** A phone paired (from Settings' QR). */
  paired: (device: Device) => void
  /** The app unpaired itself. */
  unpairedByPhone: () => void
}

export interface PhoneOptions {
  file: string
  /** Where APNs keys live (`~/.assistant/apns`). */
  apnsDir: string
  settings: () => PhoneSettings
  /** Her name, for the push and the app. */
  name: () => string
  /** How long an approval lasts, for the app to show. */
  minutes: () => number
  hooks: PhoneHooks
  apns?: Apns
  now?: () => number
  /** Lets the port through the firewall before a QR shows (src/security/phone/firewall.ts). */
  firewall?: (port: number) => Promise<unknown>
  /** What a call from the phone means to her (docs/assistant-call.md); without it calls are refused. */
  calls?: () => CallHooks | undefined
}

export class PhoneApprover implements Approver {
  readonly name = "phone"
  private store: Store
  private pairing: { code: string; secret: Buffer; expiresAt: number; timer: NodeJS.Timeout } | null = null
  private pending = new Map<string, Pending>()
  private seen = new Map<string, number>()
  private server: Server | null = null
  private listening: Promise<number> | null = null
  private apns: Apns
  private now: () => number
  /** Calls from the phone, on the same port (docs/assistant-call.md). */
  readonly calls: PhoneCalls

  constructor(private o: PhoneOptions) {
    this.now = o.now ?? Date.now
    this.apns = o.apns ?? new Apns(() => this.o.settings().apns?.origin)
    this.store = this.load()
    this.calls = new PhoneCalls({
      core: () => this.store.core,
      device: () => this.store.device,
      name: () => this.o.name(),
      fresh: (body) => this.fresh(body),
      hooks: () => this.o.calls?.(),
      now: this.now,
      timing: () => this.o.settings().call,
    })
    if (this.store.device) void this.listen().catch(() => {})
  }

  // ---- state ------------------------------------------------------------------

  get device(): Device | undefined {
    return this.store.device
  }

  get history(): HistoryEntry[] {
    return this.store.history
  }

  get port(): number | null {
    const a = this.server?.address()
    return a && typeof a === "object" ? a.port : null
  }

  view(): PhoneState {
    if (this.pairing) return { state: "pairing", qr: this.qr(), expiresAt: this.pairing.expiresAt }
    const d = this.store.device
    if (d) return { state: "paired", device: d.name, pairedAt: d.pairedAt, push: !!d.apnsToken && !!this.apnsKey() }
    return { state: "unpaired" }
  }

  private load(): Store {
    try {
      const j = JSON.parse(readFileSync(this.o.file, "utf8"))
      if (j?.version === 1 && typeof j.core === "string") return { version: 1, core: j.core, device: j.device, history: Array.isArray(j.history) ? j.history : [] }
    } catch {}
    return { version: 1, core: randomBytes(8).toString("hex"), history: [] }
  }

  private save() {
    mkdirSync(dirname(this.o.file), { recursive: true })
    const tmp = `${this.o.file}.tmp`
    writeFileSync(tmp, JSON.stringify(this.store, null, 2) + "\n", { mode: 0o600 })
    renameSync(tmp, this.o.file)
  }

  private changed() {
    this.o.hooks.changed(this.view())
  }

  // ---- pairing ----------------------------------------------------------------

  /** Shows a QR for five minutes (Settings › Phone › Pair iPhone). Resolves once the port is open. */
  async startPairing(): Promise<PhoneState> {
    this.cancelPairing(false)
    const timer = setTimeout(() => {
      this.o.hooks.log("phone: the pairing code ran out")
      this.cancelPairing()
    }, PAIRING_MS)
    timer.unref?.()
    this.pairing = { code: randomBytes(8).toString("hex"), secret: randomBytes(32), expiresAt: this.now() + PAIRING_MS, timer }
    try {
      const s = this.o.settings()
      if (this.o.firewall && (!s.host || s.host === "0.0.0.0")) await this.o.firewall(s.port)
      await this.listen()
    } catch (err: any) {
      this.cancelPairing(false)
      this.o.hooks.log(`phone: can't open port ${this.o.settings().port}: ${err.message}`)
      throw err
    }
    this.o.hooks.log(`phone: pairing open on port ${this.port} (${this.addresses().join(", ")})`)
    this.changed()
    return this.view()
  }

  cancelPairing(notify = true) {
    if (!this.pairing) return
    clearTimeout(this.pairing.timer)
    this.pairing = null
    if (!this.store.device) this.stopListening()
    if (notify) this.changed()
  }

  /** The QR's text: assistant-approver://pair?p=<base64url JSON>. */
  qr(): string {
    const p = this.pairing
    if (!p) return ""
    const port = this.port ?? this.o.settings().port
    const json = { v: PROTOCOL, core: this.store.core, name: this.o.name(), urls: this.addresses().map((a) => `http://${a}:${port}`), code: p.code, secret: b64url(p.secret), exp: p.expiresAt }
    return `assistant-approver://pair?p=${b64url(Buffer.from(JSON.stringify(json)))}`
  }

  /** Every address the phone might reach this machine on: LAN first, then Tailscale, then mDNS. */
  addresses(): string[] {
    const bound = this.o.settings().host
    if (bound && bound !== "0.0.0.0") return [bound]
    const lan: string[] = []
    const tailnet: string[] = []
    for (const list of Object.values(networkInterfaces())) {
      for (const a of list ?? []) {
        if (a.internal || a.family !== "IPv4" || a.address.startsWith("169.254.")) continue
        const [x, y] = a.address.split(".").map(Number)
        if (x === 100 && y >= 64 && y < 128) tailnet.push(a.address)
        else if (x === 10 || (x === 192 && y === 168) || (x === 172 && y >= 16 && y < 32)) lan.push(a.address)
      }
    }
    const host = hostname().toLowerCase().replace(/[^a-z0-9-]/g, "")
    return [...lan.slice(0, 4), ...tailnet.slice(0, 2), ...(host ? [`${host}.local`] : [])]
  }

  /** Forgets the phone (Settings › Phone › Unpair, or the app's own unpair). */
  unpair(why: string): boolean {
    const had = !!this.store.device
    this.calls.end("unpaired")
    delete this.store.device
    this.save()
    for (const p of this.pending.values()) p.reject(new Error("the phone was unpaired"))
    this.pending.clear()
    if (!this.pairing) this.stopListening()
    if (had) this.o.hooks.log(`phone: unpaired (${why})`)
    this.changed()
    return had
  }

  // ---- the approver -----------------------------------------------------------

  async request(req: ApprovalRequest, signal: AbortSignal): Promise<Decision> {
    const d = this.store.device
    if (!d) throw new Error("no phone is paired (Settings › Phone)")
    await this.listen()
    const nonce = b64url(randomBytes(16))
    const expiresAt = req.expiresAt ?? this.now() + 120_000
    return new Promise<Decision>((resolve, reject) => {
      const p: Pending = { req, nonce, expiresAt, resolve, reject }
      this.pending.set(req.id, p)
      signal.addEventListener(
        "abort",
        () => {
          if (this.pending.get(req.id) === p) this.pending.delete(req.id)
          reject(new Error("aborted"))
        },
        { once: true },
      )
      void this.push(d, req, expiresAt)
    })
  }

  /** How a request ended (Approvals tells every approver); kept for the app's history. */
  done(req: ApprovalRequest, outcome: Outcome) {
    this.pending.delete(req.id)
    if (!this.store.device && outcome !== "approved" && outcome !== "denied") return
    this.store.history = [{ rid: req.id, action: req.action, decision: outcome, at: this.now() }, ...this.store.history.filter((h) => h.rid !== req.id)].slice(0, HISTORY)
    this.save()
  }

  private apnsKey(): ApnsKey | null {
    const a = this.o.settings().apns ?? {}
    if (!a.keyId || !a.teamId) return null
    let file = a.keyFile
    if (!file) {
      const want = `AuthKey_${a.keyId}.p8`.toLowerCase()
      try {
        const f = readdirSync(this.o.apnsDir).find((n) => n.toLowerCase() === want)
        if (f) file = join(this.o.apnsDir, f)
      } catch {}
    }
    if (!file || !existsSync(file)) return null
    try {
      return { keyId: a.keyId, teamId: a.teamId, pem: readFileSync(file, "utf8") }
    } catch {
      return null
    }
  }

  private async push(d: Device, req: ApprovalRequest, expiresAt: number) {
    if (!d.apnsToken) {
      this.o.hooks.log("phone: no push token (notifications are off on the phone); waiting for the app to be opened")
      return
    }
    const key = this.apnsKey()
    if (!key) {
      this.o.hooks.log("phone: no APNs key set up (security.approval.phone.apns), so no push; waiting for the app to be opened")
      return
    }
    try {
      const r = await this.apns.send(key, {
        token: d.apnsToken,
        env: d.apnsEnv,
        topic: this.o.settings().apns?.topic || BUNDLE_ID,
        expiresAt,
        collapseId: req.id,
        payload: { aps: { alert: { title: this.o.name(), body: "Needs your OK." }, sound: "default", category: "APPROVAL" }, core: this.store.core, rid: req.id },
      })
      if (r.status === 200) this.o.hooks.log(`phone: push sent for ${req.id}`)
      else this.o.hooks.log(`phone: APNs refused the push for ${req.id}: ${r.status} ${r.reason ?? ""}`.trim())
    } catch (err: any) {
      this.o.hooks.log(`phone: couldn't reach APNs for ${req.id}: ${err.message}`)
    }
  }

  // ---- the port ---------------------------------------------------------------

  private listen(): Promise<number> {
    if (this.listening) return this.listening
    const server = createServer((req, res) => {
      this.handle(req, res).catch((err) => {
        this.o.hooks.log(`phone: ${req.url} failed: ${err.message}`)
        if (!res.headersSent) reply(res, 500, { error: "internal" })
      })
    })
    server.on("upgrade", (req, socket, head) => this.calls.upgrade(req, socket, head))
    this.listening = new Promise<number>((resolve, reject) => {
      server.once("error", (err) => {
        this.listening = null
        this.server = null
        reject(err)
      })
      server.listen(this.o.settings().port, this.o.settings().host || "0.0.0.0", () => {
        this.server = server
        const a = server.address()
        resolve(a && typeof a === "object" ? a.port : 0)
      })
    })
    return this.listening
  }

  private stopListening() {
    const s = this.server
    this.server = null
    this.listening = null
    s?.close()
    s?.closeAllConnections?.()
  }

  close() {
    this.calls.end("quit")
    if (this.pairing) clearTimeout(this.pairing.timer)
    this.pairing = null
    this.stopListening()
  }

  private fresh(body: any): string | null {
    const now = this.now()
    if (typeof body?.ts !== "number" || Math.abs(now - body.ts) > SKEW_MS) return "stale"
    if (typeof body.n !== "string" || body.n.length < 16) return "stale"
    for (const [n, at] of this.seen) if (now - at > 2 * SKEW_MS) this.seen.delete(n)
    if (this.seen.has(body.n)) return "replayed"
    this.seen.set(body.n, now)
    return null
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const m = /^\/v1\/(pair|sync|answer|unpair)$/.exec(req.url ?? "")
    if (req.method !== "POST" || !m) return reply(res, 404, { error: "not found" })
    const op = m[1]
    let env: any
    try {
      env = JSON.parse(await readBody(req))
    } catch {
      return reply(res, 400, { error: "bad request" })
    }
    if (typeof env?.id !== "string" || typeof env?.box !== "string") return reply(res, 400, { error: "bad request" })

    let key: Buffer
    if (op === "pair") {
      const p = this.pairing
      if (!p || env.id !== p.code || this.now() > p.expiresAt) return reply(res, 410, { error: "pairing code expired" })
      key = boxKey(p.secret)
    } else {
      const d = this.store.device
      if (!d || env.id !== d.id) return reply(res, 410, { error: "unpaired" })
      key = boxKey(fromB64url(d.secret))
    }
    let body: any
    try {
      body = open(key, op, env.box)
    } catch {
      this.o.hooks.log(`phone: a ${op} that didn't open (wrong key) from ${req.socket.remoteAddress}`)
      return reply(res, 400, { error: "bad box" })
    }
    const stale = this.fresh(body)
    if (stale) return reply(res, 409, { error: stale })
    const answer = (out: Record<string, unknown>) => reply(res, 200, { box: seal(key, `${op}/reply`, { ts: this.now(), ...out }) })

    switch (op) {
      case "pair": {
        const dev = body.device ?? {}
        try {
          p256FromX963(fromB64url(String(dev.publicKey ?? "")))
        } catch {
          return answer({ ok: false, error: "bad public key" })
        }
        const device: Device = {
          id: randomBytes(8).toString("hex"),
          name: String(dev.name || "iPhone").slice(0, 60),
          publicKey: String(dev.publicKey),
          apnsToken: /^[0-9a-f]*$/i.test(String(dev.apnsToken ?? "")) ? String(dev.apnsToken ?? "") : "",
          apnsEnv: dev.apnsEnv === "production" ? "production" : "development",
          secret: b64url(this.pairing!.secret),
          pairedAt: new Date(this.now()).toISOString(),
        }
        clearTimeout(this.pairing!.timer)
        this.pairing = null
        this.store.device = device
        this.store.history = []
        this.save()
        this.o.hooks.log(`phone: paired with ${device.name} (${device.id}; push ${device.apnsToken ? device.apnsEnv : "off"})`)
        answer({ ok: true, deviceId: device.id, core: this.store.core, name: this.o.name() })
        this.o.hooks.paired(device)
        this.changed()
        return
      }
      case "sync": {
        const d = this.store.device!
        if (typeof body.apnsToken === "string" && /^[0-9a-f]+$/i.test(body.apnsToken) && body.apnsToken !== d.apnsToken) {
          d.apnsToken = body.apnsToken
          this.save()
          this.o.hooks.log("phone: new push token")
        }
        const now = this.now()
        const pending = [...this.pending.values()]
          .filter((p) => p.expiresAt > now)
          .map((p) => ({ rid: p.req.id, nonce: p.nonce, action: p.req.action, tool: p.req.tool, at: p.req.at, expiresAt: p.expiresAt }))
        return answer({ ok: true, name: this.o.name(), pending, history: this.store.history })
      }
      case "answer": {
        const d = this.store.device!
        const p = typeof body.rid === "string" ? this.pending.get(body.rid) : undefined
        if (!p) return answer({ ok: false, error: this.store.history.some((h) => h.rid === body.rid) ? "expired" : "unknown request" })
        if (this.now() > p.expiresAt) return answer({ ok: false, error: "expired" })
        if (body.decision === "denied") {
          this.pending.delete(p.req.id)
          p.resolve("denied")
          return answer({ ok: true, decision: "denied" })
        }
        if (body.decision !== "approved") return answer({ ok: false, error: "bad decision" })
        const msg = approvalMessage({ core: this.store.core, device: d.id, rid: p.req.id, nonce: p.nonce, expiresAt: p.expiresAt, action: p.req.action })
        if (typeof body.signature !== "string" || !verifyApproval(d.publicKey, msg, body.signature)) {
          this.o.hooks.log(`phone: an approval for ${p.req.id} with a bad signature; refused`)
          return answer({ ok: false, error: "bad signature" })
        }
        this.pending.delete(p.req.id)
        p.resolve("approved")
        return answer({ ok: true, decision: "approved", until: this.now() + Math.max(0, this.o.minutes()) * 60_000 })
      }
      case "unpair": {
        answer({ ok: true })
        this.unpair("the phone unpaired")
        this.o.hooks.unpairedByPhone()
        return
      }
    }
  }
}

function reply(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" })
  res.end(JSON.stringify(body))
}

function readBody(req: IncomingMessage, limit = 64_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on("data", (c: Buffer) => {
      size += c.length
      if (size > limit) {
        reject(new Error("too large"))
        req.destroy()
      } else chunks.push(c)
    })
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", reject)
  })
}
