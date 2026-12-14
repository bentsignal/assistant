import { createHash } from "node:crypto"
import { EventEmitter } from "node:events"
import type { IncomingMessage } from "node:http"
import type { Duplex } from "node:stream"

/**
 * Just enough of a WebSocket server (RFC 6455) for the call socket on the
 * phone port (docs/assistant-call.md): the upgrade, text and binary
 * messages (fragmented or not), ping/pong and close. No extensions, no
 * subprotocols. Everything that travels over it is sealed, so it carries
 * no security of its own.
 *
 * Events: `text` (string), `binary` (Buffer), `close` (once, however it ends).
 */
export const MAX_MESSAGE = 64 * 1024
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

export class WsConn extends EventEmitter {
  closed = false
  private buf: Buffer = Buffer.alloc(0)
  private parts: Buffer[] = []
  private partOp = 0

  constructor(private socket: Duplex, head?: Buffer) {
    super()
    // Bytes that came with the upgrade request, once the caller has its listeners on.
    if (head?.length) queueMicrotask(() => this.data(head))
    ;(socket as any).setNoDelay?.(true)
    socket.on("data", (d: Buffer) => this.data(d))
    socket.on("close", () => this.finish())
    socket.on("end", () => this.finish())
    socket.on("error", () => this.finish())
  }

  get remote(): string {
    return (this.socket as any).remoteAddress ?? "?"
  }

  sendText(text: string) {
    this.frame(1, Buffer.from(text, "utf8"))
  }

  sendBinary(data: Uint8Array) {
    this.frame(2, data)
  }

  ping() {
    this.frame(9, Buffer.alloc(0))
  }

  /** A clean close (code 1000 unless given); the socket ends shortly after. */
  close(code = 1000, reason = "") {
    if (this.closed) return
    const body = Buffer.alloc(2 + Buffer.byteLength(reason))
    body.writeUInt16BE(code, 0)
    body.write(reason, 2)
    this.frame(8, body)
    this.socket.end()
    const t = setTimeout(() => this.socket.destroy(), 1000)
    t.unref?.()
    this.finish()
  }

  /** Drops the connection at once (no close frame). */
  destroy() {
    this.socket.destroy()
    this.finish()
  }

  private finish() {
    if (this.closed) return
    this.closed = true
    this.emit("close")
  }

  private frame(op: number, payload: Uint8Array) {
    if (this.closed || this.socket.destroyed) return
    const n = payload.length
    const head = n < 126 ? Buffer.alloc(2) : n < 65536 ? Buffer.alloc(4) : Buffer.alloc(10)
    head[0] = 0x80 | op
    if (n < 126) head[1] = n
    else if (n < 65536) {
      head[1] = 126
      head.writeUInt16BE(n, 2)
    } else {
      head[1] = 127
      head.writeBigUInt64BE(BigInt(n), 2)
    }
    this.socket.write(Buffer.concat([head, payload]))
  }

  private data(d: Buffer) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d
    for (;;) {
      if (this.closed) return
      if (this.buf.length < 2) return
      const b0 = this.buf[0]
      const b1 = this.buf[1]
      const fin = (b0 & 0x80) !== 0
      const op = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let len = b1 & 0x7f
      let at = 2
      if (len === 126) {
        if (this.buf.length < 4) return
        len = this.buf.readUInt16BE(2)
        at = 4
      } else if (len === 127) {
        if (this.buf.length < 10) return
        const big = this.buf.readBigUInt64BE(2)
        if (big > BigInt(MAX_MESSAGE)) return this.close(1009, "too big")
        len = Number(big)
        at = 10
      }
      // Clients must mask (RFC 6455 5.1).
      if (!masked) return this.close(1002, "unmasked")
      if (len > MAX_MESSAGE) return this.close(1009, "too big")
      if (this.buf.length < at + 4 + len) return
      const mask = this.buf.subarray(at, at + 4)
      const payload = Buffer.from(this.buf.subarray(at + 4, at + 4 + len))
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3]
      this.buf = this.buf.subarray(at + 4 + len)
      this.message(fin, op, payload)
    }
  }

  private message(fin: boolean, op: number, payload: Buffer) {
    switch (op) {
      case 8: // close
        this.close(1000)
        return
      case 9: // ping
        this.frame(10, payload)
        return
      case 10: // pong
        return
      case 0: // continuation
        if (!this.partOp) return this.close(1002, "stray continuation")
        this.parts.push(payload)
        if (this.parts.reduce((n, p) => n + p.length, 0) > MAX_MESSAGE) return this.close(1009, "too big")
        if (!fin) return
        this.deliver(this.partOp, Buffer.concat(this.parts))
        this.parts = []
        this.partOp = 0
        return
      case 1:
      case 2:
        if (this.partOp) return this.close(1002, "interleaved message")
        if (!fin) {
          this.partOp = op
          this.parts = [payload]
          return
        }
        this.deliver(op, payload)
        return
      default:
        this.close(1002, "unknown opcode")
    }
  }

  private deliver(op: number, payload: Buffer) {
    if (op === 1) this.emit("text", payload.toString("utf8"))
    else this.emit("binary", payload)
  }
}

/** Answers a WebSocket upgrade (101) and returns the connection; null (after a 400) when it isn't one. */
export function acceptUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): WsConn | null {
  const key = req.headers["sec-websocket-key"]
  const upgrade = String(req.headers.upgrade ?? "").toLowerCase()
  if (req.method !== "GET" || upgrade !== "websocket" || typeof key !== "string" || !key) {
    refuseUpgrade(socket, 400, { error: "bad request" })
    return null
  }
  const accept = createHash("sha1").update(key + GUID).digest("base64")
  socket.write(["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${accept}`, "", ""].join("\r\n"))
  return new WsConn(socket, head)
}

/** An HTTP answer instead of the upgrade, then the socket closes. */
export function refuseUpgrade(socket: Duplex, status: number, body: unknown) {
  const text = JSON.stringify(body)
  const reason = status === 410 ? "Gone" : status === 404 ? "Not Found" : "Bad Request"
  socket.end([`HTTP/1.1 ${status} ${reason}`, "Content-Type: application/json", `Content-Length: ${Buffer.byteLength(text)}`, "Connection: close", "", text].join("\r\n"))
}
