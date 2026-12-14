import { createHash, randomUUID } from "node:crypto"
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { oneLine, truncate } from "./inbox.ts"

/**
 * Texting with Shawn through Vera, his messaging app (github.com/bentsignal/vera;
 * not her persona of the same name). She has a bot account there and talks
 * to its HTTP API (the vera repo's docs/bot-api.md): a long poll for new
 * messages, a send, and a typing indicator. docs/assistant-vera.md.
 *
 * - Inbound: a message from an accepted account (his own, by default the
 *   bot's owner) becomes a text turn; she answers in that conversation, by
 *   text, never aloud. Anyone else is ignored and logged.
 * - Outbound: what chimes into her inbox is texted to him too (one short
 *   message each, `vera.notify` decides when), and `message_shawn` texts
 *   him on request.
 *
 * Configuration is runtime, never a rebuild: `vera.url` (the bot API base,
 * `https://<deployment>.convex.site/bots/v1`) and the other `vera.*` keys in
 * config.json, and the bot token in `~/.assistant/vera-token` (owner-only,
 * never logged). The update cursor is kept in `~/.assistant/vera-state.json`
 * so a restart neither repeats nor skips a message.
 */

export type NotifyMode = "always" | "away" | "off"

export interface VeraSettings {
  /** The bot API's base URL, ending in /bots/v1. Unset: texting is off. */
  url?: string | null
  /** Accounts whose messages become turns. Empty: the bot's owner. */
  accept?: string[]
  /** When inbox items are texted: always, only when he hasn't talked to her for `awayMinutes`, or never. */
  notify: NotifyMode
  awayMinutes: number
}

export const DEFAULT_VERA: VeraSettings = { url: null, accept: [], notify: "always", awayMinutes: 10 }

export interface VeraMe {
  address: string
  displayName?: string
  owner: string
  access?: string
  allowed?: string[]
  cursor: number
}

export interface VeraAttachment {
  kind: string
  url: string
  name?: string | null
}

export interface VeraMessage {
  conversationId: string
  messageId: string
  from: string
  body: string
  sentAt: number
  threadId?: string | null
  attachments?: VeraAttachment[]
}

export interface VeraUpdate {
  id: number
  type: string
  message?: VeraMessage
}

/** Where a text turn's answer goes: the conversation (and thread) his message came in. */
export interface TextChannel {
  kind: "vera"
  conversationId: string
  threadId?: string | null
  from: string
  /** The message being answered (its messageId): her replies' ids derive from it (`replyId`). */
  replyTo: string
}

/** A namespace for her reply ids (UUIDv5, RFC 9562). */
const REPLY_NS = "6f1d3c2a-5b7e-4f0a-9c1d-2e3f4a5b6c7d"

/** A UUIDv5 of `name` in her reply namespace: the same inbound message and reply index always give the same id. */
export function uuid5(name: string, ns = REPLY_NS): string {
  const h = createHash("sha1").update(Buffer.from(ns.replace(/-/g, ""), "hex")).update(name, "utf8").digest()
  h[6] = (h[6] & 0x0f) | 0x50
  h[8] = (h[8] & 0x3f) | 0x80
  const x = h.subarray(0, 16).toString("hex")
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`
}

/** The id of her `index`th reply to a message: a resend after a crash or retry is the same message on the server. */
export function replyId(replyTo: string, index: number | string): string {
  return uuid5(`reply:${replyTo}:${index}`)
}

export class VeraError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly retryAfterMs?: number,
  ) {
    super(message)
  }
}

/** A body the API takes: plain text, 1 to 4,000 characters. */
export function clampBody(text: string, max = 4000): string {
  const t = text.trim()
  return t.length <= max ? t : t.slice(0, max - 1).trimEnd() + "…"
}

/** The bot API, one call per method. The token never leaves the Authorization header. */
export class VeraClient {
  constructor(
    readonly base: string,
    private token: string,
    private fetchImpl: typeof fetch = fetch,
  ) {
    this.base = base.replace(/\/+$/, "")
  }

  private async call<T>(method: "GET" | "POST", path: string, body?: unknown, timeoutMs = 20_000, signal?: AbortSignal): Promise<T> {
    const timeout = AbortSignal.timeout(timeoutMs)
    const res = await this.fetchImpl(this.base + path, {
      method,
      headers: { authorization: `Bearer ${this.token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    })
    const text = await res.text()
    let json: any = null
    try {
      json = text ? JSON.parse(text) : {}
    } catch {}
    if (!res.ok) {
      const e = json?.error ?? {}
      const code = typeof e.code === "string" ? e.code : res.status >= 500 ? "INTERNAL" : `HTTP_${res.status}`
      throw new VeraError(`${res.status} ${code}: ${truncate(String(e.message ?? text ?? ""), 200)}`, res.status, code, typeof e.retryAfterMs === "number" ? e.retryAfterMs : undefined)
    }
    if (json === null) throw new VeraError(`${res.status}: not JSON`, 502, "INTERNAL")
    return json as T
  }

  me(): Promise<VeraMe> {
    return this.call("GET", "/me")
  }

  /** The long poll: answers at once when there's something after `after`, else after up to `wait` s. */
  updates(after: number, wait = 25, signal?: AbortSignal): Promise<{ updates: VeraUpdate[]; cursor: number }> {
    return this.call("GET", `/updates?after=${after}&wait=${wait}`, undefined, (wait + 10) * 1000, signal)
  }

  send(msg: { to?: string; conversationId?: string; threadId?: string | null; body: string; messageId: string }): Promise<{ conversationId: string; messageId: string; sentAt: number }> {
    const body: Record<string, unknown> = { body: clampBody(msg.body), messageId: msg.messageId }
    if (msg.conversationId) body.conversationId = msg.conversationId
    else body.to = msg.to
    if (msg.threadId) body.threadId = msg.threadId
    return this.call("POST", "/messages", body)
  }

  typing(conversationId: string, typing: boolean): Promise<unknown> {
    return this.call("POST", "/typing", { conversationId, typing }, 10_000)
  }
}

/** Whether a failed call is worth trying again (network, 5xx, rate limit), and how long to wait first. */
export function retryAfter(err: unknown, backoffMs: number): number | null {
  if (err instanceof VeraError) {
    if (err.status === 429) return Math.max(250, err.retryAfterMs ?? backoffMs)
    if (err.status >= 500) return backoffMs
    return null
  }
  return backoffMs // network error, timeout
}

export interface VeraHost {
  log(line: string): void
  settings(): VeraSettings
  /** A message from an accepted account: a text turn. */
  message(m: VeraMessage): void
  /** When he last talked to her by voice (or by text), for `notify: "away"`. */
  lastHeardAt(): number
}

export interface VeraFiles {
  token: string
  state: string
}

export type VeraState = "off" | "connecting" | "listening" | "error"

const MIN_BACKOFF = 1_000
const MAX_BACKOFF = 60_000
/** How often a channel that's off (no URL or token yet) or refused looks again at its configuration. */
const RECHECK_MS = 30_000
/** A send is tried this many times (network, 5xx, 429) before it's given up and logged. */
const SEND_TRIES = 6

/**
 * The channel: the poll loop, the cursor on disk, sends with retries, and
 * typing. One instance for Core's life; `reconfigure` picks up a new URL
 * or token at once (Core calls it on a settings change, and it looks by
 * itself every 30 s).
 */
export class VeraChannel {
  state: VeraState = "off"
  error: string | null = null
  me: VeraMe | null = null
  private client: VeraClient | null = null
  private key = ""
  private gen = 0
  private abort: AbortController | null = null
  private recheck: NodeJS.Timeout | null = null
  private sendChain: Promise<unknown> = Promise.resolve()
  private pendingSends = 0
  private typingTimers = new Map<string, NodeJS.Timeout>()
  private closed = false

  constructor(
    private host: VeraHost,
    private files: VeraFiles,
    private fetchImpl: typeof fetch = fetch,
    /** Waits between retries (tests shorten them). */
    private sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms).unref?.()),
  ) {}

  start() {
    this.reconfigure()
    this.recheck = setInterval(() => this.reconfigure(), RECHECK_MS)
    this.recheck.unref?.()
  }

  close() {
    this.closed = true
    if (this.recheck) clearInterval(this.recheck)
    for (const t of this.typingTimers.values()) clearInterval(t)
    this.typingTimers.clear()
    this.stopLoop()
  }

  get configured(): boolean {
    return !!this.client
  }

  private readToken(): string | null {
    try {
      const t = readFileSync(this.files.token, "utf8").replace(/^﻿/, "").trim()
      return t || null
    } catch {
      return null
    }
  }

  /** Picks up the URL and token as they are now; restarts the poll only when they changed. */
  reconfigure() {
    if (this.closed) return
    const url = this.host.settings().url?.trim() || ""
    const token = url ? this.readToken() : null
    const key = url && token ? `${url}\n${token}` : ""
    if (key === this.key) return
    this.key = key
    this.stopLoop()
    this.me = null
    if (!key) {
      this.client = null
      this.state = "off"
      this.error = url ? `no token in ${this.files.token}` : null
      if (url) this.host.log(`vera: ${this.error}; texting is off`)
      return
    }
    this.client = new VeraClient(url, token!, this.fetchImpl)
    this.state = "connecting"
    this.error = null
    this.host.log(`vera: connecting to ${url}`)
    const gen = ++this.gen
    void this.loop(gen)
  }

  private stopLoop() {
    this.gen++
    this.abort?.abort()
    this.abort = null
  }

  /** The accounts whose messages are his: `vera.accept`, else the bot's owner. */
  accepted(): string[] {
    const list = (this.host.settings().accept ?? []).map((a) => a.trim().toLowerCase()).filter(Boolean)
    if (list.length) return list
    return this.me?.owner ? [this.me.owner.toLowerCase()] : []
  }

  /** Where texts to Shawn go: the first accepted account. */
  private recipient(): string | null {
    return this.accepted()[0] ?? null
  }

  private loadCursor(): { url?: string; address?: string; cursor?: number } {
    try {
      return JSON.parse(readFileSync(this.files.state, "utf8"))
    } catch {
      return {}
    }
  }

  private saveCursor(cursor: number) {
    try {
      const tmp = this.files.state + ".tmp"
      writeFileSync(tmp, JSON.stringify({ url: this.client?.base, address: this.me?.address, cursor }, null, 2) + "\n")
      renameSync(tmp, this.files.state)
    } catch (err) {
      this.host.log(`vera: couldn't save the cursor: ${(err as Error).message}`)
    }
  }

  private async loop(gen: number) {
    let backoff = MIN_BACKOFF
    let cursor = -1
    const live = () => gen === this.gen && !this.closed
    while (live()) {
      const client = this.client!
      try {
        if (!this.me) {
          const me = await client.me()
          if (!live()) return
          this.me = me
          const saved = this.loadCursor()
          // The same server and bot: go on from where we were. Otherwise start
          // from now, so old messages aren't answered.
          cursor = saved.url === client.base && saved.address === me.address && typeof saved.cursor === "number" ? saved.cursor : me.cursor
          if (cursor !== saved.cursor || saved.url !== client.base) this.saveCursor(cursor)
          this.state = "listening"
          this.error = null
          this.host.log(`vera: listening as ${me.address} (owner ${me.owner}; accepting ${this.accepted().join(", ") || "nobody"}), from update ${cursor}`)
        }
        this.abort = new AbortController()
        const r = await client.updates(cursor, 25, this.abort.signal)
        if (!live()) return
        backoff = MIN_BACKOFF
        if (this.state !== "listening") {
          this.state = "listening"
          this.error = null
          this.host.log("vera: reconnected")
        }
        for (const u of r.updates ?? []) {
          if (typeof u.id !== "number" || u.id <= cursor) continue
          this.handle(u)
          cursor = u.id
          this.saveCursor(cursor)
        }
        if (typeof r.cursor === "number" && r.cursor > cursor) {
          cursor = r.cursor
          this.saveCursor(cursor)
        }
      } catch (err) {
        if (!live()) return
        const e = err as Error
        const wait = retryAfter(err, backoff)
        if (wait === null) {
          // 401 (token revoked or replaced), 403, 404: no point hammering; look again later.
          this.state = "error"
          this.error = e.message
          this.host.log(`vera: ${e.message}; trying again in ${RECHECK_MS / 1000} s (a new token in ${this.files.token} applies at once)`)
          this.me = null
          await this.sleep(RECHECK_MS)
          continue
        }
        if (this.state !== "error") this.host.log(`vera: ${e.message}; retrying in ${Math.round(wait / 1000)} s`)
        this.state = "error"
        this.error = e.message
        await this.sleep(wait)
        if (!(err instanceof VeraError && err.status === 429)) backoff = Math.min(MAX_BACKOFF, backoff * 2)
      }
    }
  }

  private handle(u: VeraUpdate) {
    if (u.type !== "message" || !u.message) return
    const m = u.message
    const from = String(m.from ?? "").toLowerCase()
    if (!this.accepted().includes(from)) {
      // Never his: ignored, and only who it was from is logged.
      this.host.log(`vera: ignored a message from ${m.from} (not an accepted account)`)
      return
    }
    this.host.log(`vera: message from ${m.from} in ${m.conversationId}${m.threadId ? ` (thread ${m.threadId})` : ""}: ${truncate(oneLine(m.body ?? ""), 300)}`)
    try {
      this.host.message(m)
    } catch (err) {
      this.host.log(`vera: the message couldn't start a turn: ${(err as Error).message}`)
    }
  }

  /**
   * Sends one text, in order with the others: retried on network errors,
   * 5xx and 429 with the same messageId (so a retry never sends twice).
   * `to` defaults to Shawn's account.
   */
  send(body: string, where: { to?: string; conversationId?: string; threadId?: string | null; messageId?: string } = {}, why = "text"): Promise<{ ok: true; messageId: string } | { ok: false; error: string }> {
    const text = clampBody(body)
    if (!text) return Promise.resolve({ ok: false, error: "empty message" })
    if (!this.client) return Promise.resolve({ ok: false, error: this.error ?? "Vera texting isn't set up (vera.url and ~/.assistant/vera-token)" })
    const messageId = where.messageId ?? randomUUID()
    this.pendingSends++
    const run = async (): Promise<{ ok: true; messageId: string } | { ok: false; error: string }> => {
      const client = this.client
      if (!client) return { ok: false, error: "Vera texting was turned off" }
      let backoff = MIN_BACKOFF
      for (let i = 1; ; i++) {
        try {
          if (!where.conversationId && !where.to && !this.recipient()) this.me = await client.me()
          const to = where.to ?? this.recipient()
          if (!where.conversationId && !to) return { ok: false, error: "no account to text (vera.accept is empty and the bot has no owner)" }
          await client.send({ ...(where.conversationId ? { conversationId: where.conversationId } : { to: to! }), threadId: where.threadId, body: text, messageId })
          this.host.log(`vera: sent ${why} (${text.length} chars) to ${where.conversationId ?? to}`)
          return { ok: true, messageId }
        } catch (err) {
          const wait = retryAfter(err, backoff)
          if (wait === null || i >= SEND_TRIES || this.closed) {
            this.host.log(`vera: couldn't send ${why}: ${(err as Error).message}`)
            return { ok: false, error: (err as Error).message }
          }
          await this.sleep(wait)
          if (!(err instanceof VeraError && err.status === 429)) backoff = Math.min(MAX_BACKOFF, backoff * 2)
        }
      }
    }
    const p = this.sendChain.then(run, run)
    this.sendChain = p.finally(() => this.pendingSends--)
    return p
  }

  /** Shows "typing" in a conversation until `stopTyping` (repeated every 4 s; it lasts a few seconds). */
  startTyping(conversationId: string) {
    if (!this.client || this.typingTimers.has(conversationId)) return
    const tick = () => void this.client?.typing(conversationId, true).catch(() => {})
    tick()
    const t = setInterval(tick, 4_000)
    t.unref?.()
    this.typingTimers.set(conversationId, t)
  }

  stopTyping(conversationId: string) {
    const t = this.typingTimers.get(conversationId)
    if (!t) return
    clearInterval(t)
    this.typingTimers.delete(conversationId)
  }

  /**
   * Whether an inbox item should be texted now: `vera.notify` is always,
   * or away and he hasn't talked to her for `awayMinutes`.
   */
  shouldNotify(now = Date.now()): boolean {
    if (!this.client) return false
    const s = this.host.settings()
    if (s.notify === "off") return false
    if (s.notify === "away") return now - this.host.lastHeardAt() >= s.awayMinutes * 60_000
    return true
  }

  /** An inbox item as one short text. */
  notify(item: { title: string; summary: string }) {
    if (!this.shouldNotify()) return
    // A burst (many items at once) doesn't become a burst of texts: past a few queued, they're dropped and counted.
    if (this.pendingSends >= 5) {
      this.dropped++
      this.host.log(`vera: not texting "${item.title}" (${this.pendingSends} texts still going out)`)
      return
    }
    const more = this.dropped ? ` (+${this.dropped} more in her inbox)` : ""
    this.dropped = 0
    void this.send(notificationText(item) + more, {}, `a notification: ${truncate(item.title, 80)}`)
  }
  private dropped = 0

  /** For `vera_status` and the state snapshot. Never the token. */
  view() {
    const s = this.host.settings()
    return {
      state: this.state,
      url: s.url ?? null,
      tokenFile: existsSync(this.files.token),
      address: this.me?.address ?? null,
      owner: this.me?.owner ?? null,
      accept: this.accepted(),
      notify: s.notify,
      awayMinutes: s.awayMinutes,
      error: this.error,
    }
  }
}

/** "Title. Summary", short: an inbox item as a text. */
export function notificationText(item: { title: string; summary: string }): string {
  const title = oneLine(item.title)
  const summary = truncate(oneLine(item.summary ?? ""), 400)
  return summary && summary !== title ? `${title}: ${summary}` : title
}

/** Saves the bot token where the channel reads it (owner-only where the OS allows). */
export function saveToken(file: string, token: string) {
  writeFileSync(file, token.trim() + "\n", { mode: 0o600 })
  try {
    chmodSync(file, 0o600)
  } catch {}
}

/** A message as a turn's text: the body, and any attachments by kind and link. */
export function messageText(m: VeraMessage): string {
  const parts = [String(m.body ?? "").trim()]
  for (const a of m.attachments ?? []) parts.push(`[attached ${a.kind}${a.name ? ` "${a.name}"` : ""}: ${a.url}]`)
  return parts.filter(Boolean).join("\n")
}
