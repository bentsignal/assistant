/**
 * A fake Vera bot API (the vera repo's docs/bot-api.md), for the tests and
 * the smoke run (scripts/smoke-core.ts --vera): `GET /me`, the `GET
 * /updates` long poll, `POST /messages` (idempotent by messageId),
 * `POST /typing`, bearer-token checks, and the error shapes. Its own
 * methods play his side: `deliver` is a message to the bot, `sent` what
 * the bot sent, `failNext` makes the next calls fail.
 *
 * With `control: true` it also answers `POST /_control/deliver {from?, body}`
 * and `GET /_control/sent` on the same port (no token), for a smoke run in
 * another process.
 */
import { randomUUID } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"

export interface FakeVeraOptions {
  token?: string
  bot?: string
  owner?: string
  /** Accounts besides the owner the bot may message (`allowed`). */
  allowed?: string[]
  /** Updates already there before the program starts (they're old: /me's cursor is past them). */
  backlog?: number
  control?: boolean
}

export interface SentMessage {
  conversationId: string
  messageId: string
  to?: string
  body: string
  threadId?: string | null
  sentAt: number
}

interface Update {
  id: number
  type: "message"
  message: { conversationId: string; messageId: string; from: string; body: string; sentAt: number; threadId: string | null; attachments: { kind: string; url: string; name: string | null }[] }
}

export class FakeVera {
  readonly token: string
  readonly bot: string
  readonly owner: string
  readonly allowed: string[]
  updates: Update[] = []
  sent: SentMessage[] = []
  typing: { conversationId: string; typing: boolean; at: number }[] = []
  /** Every request, method and path (no headers). */
  requests: { method: string; path: string; at: number }[] = []
  private fails: { status: number; code: string; retryAfterMs?: number; path?: RegExp }[] = []
  private pollers = new Set<() => void>()
  private server!: Server
  url = ""
  /** The bot API's base, `<url>/bots/v1`. */
  base = ""
  private seq = 0

  private constructor(private opts: FakeVeraOptions) {
    this.token = opts.token ?? `vbot_${randomUUID().replace(/-/g, "")}`
    this.bot = opts.bot ?? "assistant_bot@vera.test"
    this.owner = opts.owner ?? "shawn@vera.test"
    this.allowed = [this.owner, ...(opts.allowed ?? [])]
    for (let i = 0; i < (opts.backlog ?? 0); i++) this.deliver(`old message ${i + 1}`)
  }

  static async start(opts: FakeVeraOptions = {}): Promise<FakeVera> {
    const v = new FakeVera(opts)
    v.server = createServer((req, res) => void v.handle(req, res))
    await new Promise<void>((r) => v.server.listen(0, "127.0.0.1", r))
    const a = v.server.address()
    v.url = `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}`
    v.base = `${v.url}/bots/v1`
    return v
  }

  close(): Promise<void> {
    for (const p of this.pollers) p()
    this.server.closeAllConnections?.()
    return new Promise((r) => this.server.close(() => r()))
  }

  get cursor(): number {
    return this.updates.at(-1)?.id ?? 0
  }

  conversationWith(address: string): string {
    return `direct:${this.bot}:${address}`
  }

  /** A message to the bot from `from` (default: the owner). */
  deliver(body: string, opts: { from?: string; threadId?: string; attachments?: Update["message"]["attachments"] } = {}): Update {
    const from = opts.from ?? this.owner
    const u: Update = {
      id: ++this.seq,
      type: "message",
      message: { conversationId: this.conversationWith(from), messageId: randomUUID(), from, body, sentAt: Date.now(), threadId: opts.threadId ?? null, attachments: opts.attachments ?? [] },
    }
    this.updates.push(u)
    for (const p of [...this.pollers]) p()
    return u
  }

  /** The next call (to a path matching `path`, if given) fails with this status. */
  failNext(status: number, code: string, opts: { retryAfterMs?: number; path?: RegExp; times?: number } = {}) {
    for (let i = 0; i < (opts.times ?? 1); i++) this.fails.push({ status, code, retryAfterMs: opts.retryAfterMs, path: opts.path })
  }

  /** Resolves once `pred` holds for what was sent (polls every 50 ms). */
  async waitSent(pred: (m: SentMessage) => boolean, ms = 10_000): Promise<SentMessage> {
    const t0 = Date.now()
    for (;;) {
      const m = this.sent.find(pred)
      if (m) return m
      if (Date.now() - t0 > ms) throw new Error(`no matching message sent in ${ms} ms; sent: ${JSON.stringify(this.sent.map((s) => s.body))}`)
      await new Promise((r) => setTimeout(r, 50))
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const u = new URL(req.url ?? "/", "http://x")
    const json = (status: number, body: unknown) => {
      if (res.destroyed) return
      res.writeHead(status, { "content-type": "application/json" })
      res.end(JSON.stringify(body))
    }
    const error = (status: number, code: string, message: string, retryAfterMs?: number) =>
      json(status, { error: { code, message, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) } })
    let raw = ""
    for await (const c of req) raw += c
    let body: any = {}
    if (raw) {
      try {
        body = JSON.parse(raw)
      } catch {
        return error(400, "INVALID_REQUEST", "not JSON")
      }
    }
    if (this.opts.control && u.pathname.startsWith("/_control/")) {
      if (u.pathname === "/_control/deliver" && req.method === "POST") return json(200, this.deliver(String(body.body ?? ""), { from: body.from }))
      if (u.pathname === "/_control/sent") return json(200, { sent: this.sent, typing: this.typing.length })
      return error(404, "NOT_FOUND", "no such control")
    }
    this.requests.push({ method: req.method ?? "", path: u.pathname, at: Date.now() })
    if (!u.pathname.startsWith("/bots/v1/")) return error(404, "NOT_FOUND", "no such endpoint")
    const path = u.pathname.slice("/bots/v1".length)
    const fail = this.fails.findIndex((f) => !f.path || f.path.test(path))
    if (fail >= 0) {
      const f = this.fails.splice(fail, 1)[0]
      return error(f.status, f.code, "injected failure", f.retryAfterMs)
    }
    if (req.headers.authorization !== `Bearer ${this.token}`) return error(401, "TOKEN_INVALID", "no token, or revoked")
    if (path === "/me" && req.method === "GET") {
      return json(200, { address: this.bot, displayName: "Assistant", owner: this.owner, access: "allowed", allowed: this.allowed, cursor: this.cursor })
    }
    if (path === "/updates" && req.method === "GET") {
      const after = Number(u.searchParams.get("after") ?? 0)
      const wait = Math.min(25, Math.max(0, Number(u.searchParams.get("wait") ?? 25)))
      const pending = () => this.updates.filter((x) => x.id > after).slice(0, 100)
      if (!pending().length && wait > 0) {
        await new Promise<void>((r) => {
          const done = () => {
            clearTimeout(t)
            this.pollers.delete(done)
            r()
          }
          const t = setTimeout(done, wait * 1000)
          this.pollers.add(done)
          req.on("close", done)
        })
      }
      const list = pending()
      return json(200, { updates: list, cursor: list.at(-1)?.id ?? Math.max(after, 0) })
    }
    if (path === "/messages" && req.method === "POST") {
      const text = body.body
      if (typeof text !== "string" || text.length < 1 || text.length > 4000) return error(400, "INVALID_REQUEST", "body is 1 to 4,000 characters")
      let conversationId: string
      if (typeof body.conversationId === "string") {
        if (!body.conversationId.startsWith(`direct:${this.bot}:`)) return error(404, "CONVERSATION_NOT_FOUND", "no such conversation")
        conversationId = body.conversationId
      } else if (typeof body.to === "string") {
        if (!this.allowed.includes(body.to)) return error(403, "NOT_ALLOWED", "the bot may not write to that account")
        conversationId = this.conversationWith(body.to)
      } else return error(400, "INVALID_REQUEST", "to or conversationId")
      const messageId = typeof body.messageId === "string" ? body.messageId : randomUUID()
      const again = this.sent.find((m) => m.messageId === messageId)
      if (again) return json(200, { conversationId: again.conversationId, messageId, sentAt: again.sentAt })
      const m: SentMessage = { conversationId, messageId, to: body.to, body: text, threadId: body.threadId ?? null, sentAt: Date.now() }
      this.sent.push(m)
      return json(200, { conversationId, messageId, sentAt: m.sentAt })
    }
    if (path === "/typing" && req.method === "POST") {
      if (typeof body.conversationId !== "string") return error(400, "INVALID_REQUEST", "conversationId")
      this.typing.push({ conversationId: body.conversationId, typing: !!body.typing, at: Date.now() })
      return json(200, {})
    }
    return error(404, "NOT_FOUND", "no such endpoint")
  }
}
