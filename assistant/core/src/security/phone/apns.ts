import { createPrivateKey, sign, type KeyObject } from "node:crypto"
import { connect } from "node:http2"
import { b64url } from "./crypto.ts"

/**
 * Apple's push service, straight from Core with Shawn's developer account
 * key (token-based auth: an ES256 JWT signed with the .p8 key). No server of
 * ours in between. See docs/assistant-security.md, "Push setup".
 */
export interface ApnsKey {
  keyId: string
  teamId: string
  /** The .p8 file's PEM text. */
  pem: string
}

export type ApnsEnv = "development" | "production"

export const APNS_ORIGIN: Record<ApnsEnv, string> = {
  development: "https://api.sandbox.push.apple.com",
  production: "https://api.push.apple.com",
}

export interface Push {
  token: string
  env: ApnsEnv
  topic: string
  payload: unknown
  /** Ms since epoch; Apple drops it after this. */
  expiresAt: number
  collapseId?: string
}

export class Apns {
  private jwt: { token: string; at: number; keyId: string } | null = null
  private keyObject: { pem: string; key: KeyObject } | null = null

  /** `origin` overrides Apple's host (tests run a fake APNs over plain HTTP/2). */
  constructor(private origin?: (env: ApnsEnv) => string | undefined) {}

  private bearer(key: ApnsKey, now: number): string {
    // Apple wants a token refreshed at most every 20 minutes and at least every hour.
    if (this.jwt && this.jwt.keyId === key.keyId && now - this.jwt.at < 40 * 60_000) return this.jwt.token
    if (this.keyObject?.pem !== key.pem) this.keyObject = { pem: key.pem, key: createPrivateKey(key.pem) }
    const head = b64url(Buffer.from(JSON.stringify({ alg: "ES256", kid: key.keyId })))
    const claims = b64url(Buffer.from(JSON.stringify({ iss: key.teamId, iat: Math.floor(now / 1000) })))
    const sig = sign("sha256", Buffer.from(`${head}.${claims}`), { key: this.keyObject.key, dsaEncoding: "ieee-p1363" })
    const token = `${head}.${claims}.${b64url(sig)}`
    this.jwt = { token, at: now, keyId: key.keyId }
    return token
  }

  /** Sends one push; resolves with Apple's status and reason (200 is delivered to Apple). */
  send(key: ApnsKey, push: Push, timeoutMs = 10_000): Promise<{ status: number; reason?: string }> {
    const origin = this.origin?.(push.env) ?? APNS_ORIGIN[push.env]
    const bearer = this.bearer(key, Date.now())
    return new Promise((resolve, reject) => {
      const session = connect(origin)
      const timer = setTimeout(() => {
        session.destroy()
        reject(new Error("APNs didn't answer"))
      }, timeoutMs)
      session.on("error", (err) => {
        clearTimeout(timer)
        reject(err)
      })
      const headers: Record<string, string> = {
        ":method": "POST",
        ":path": `/3/device/${push.token}`,
        authorization: `bearer ${bearer}`,
        "apns-topic": push.topic,
        "apns-push-type": "alert",
        "apns-priority": "10",
        "apns-expiration": String(Math.floor(push.expiresAt / 1000)),
        "content-type": "application/json",
      }
      if (push.collapseId) headers["apns-collapse-id"] = push.collapseId
      const req = session.request(headers)
      let status = 0
      let body = ""
      req.on("response", (h) => {
        status = Number(h[":status"])
      })
      req.setEncoding("utf8")
      req.on("data", (d) => (body += d))
      req.on("end", () => {
        clearTimeout(timer)
        session.close()
        let reason: string | undefined
        try {
          reason = body ? JSON.parse(body).reason : undefined
        } catch {
          reason = body.slice(0, 200)
        }
        resolve({ status, reason })
      })
      req.on("error", (err) => {
        clearTimeout(timer)
        session.destroy()
        reject(err)
      })
      req.end(JSON.stringify(push.payload))
    })
  }
}
