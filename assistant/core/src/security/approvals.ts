import { randomBytes } from "node:crypto"

/**
 * The second factor for sensitive actions. An approver asks Shawn (on his
 * phone, in Phase 2) whether a pending action may run; an approval mints a
 * token that lasts `minutes`, so the actions after it don't ask again until
 * it runs out. The token lives only in Core's memory: the brain can't see,
 * mint or extend it, and a restarted Core asks again.
 *
 * A pending action waits (its tool call blocks) until he answers; a denial
 * or no answer within `timeoutSeconds` cancels it. Several actions waiting
 * at once share one request.
 */
export interface ApprovalRequest {
  id: string
  /** What would run, in his words ("send an email with freemail"). */
  action: string
  /** The tool, for the log. */
  tool: string
  at: number
  /** When it stops waiting (at + timeoutSeconds). */
  expiresAt?: number
}

export type Decision = "approved" | "denied"

export interface Approver {
  readonly name: string
  /** Asks him; resolves with his answer. `signal` aborts when the request times out or is answered elsewhere. */
  request(req: ApprovalRequest, signal: AbortSignal): Promise<Decision>
  /** How the request ended, whoever ended it (the phone keeps a history). */
  done?(req: ApprovalRequest, outcome: "approved" | "denied" | "timeout" | "unavailable"): void
}

export interface ApprovalSettings {
  /** "none": no second factor (sensitive actions need only his voice). "phone": his iPhone, with Face ID. "test": the test approver. */
  approver: "none" | "phone" | "test"
  /** How long one approval lasts. */
  minutes: number
  /** How long a pending action waits for an answer. */
  timeoutSeconds: number
  /** The test approver's answer: approve or deny at once, or wait for POST /api/approval. */
  test?: { decision?: "approve" | "deny" | "wait" }
  /** The phone approver's port and push key (src/security/phone). */
  phone?: { port?: number; host?: string; apns?: { keyId?: string; teamId?: string; keyFile?: string; topic?: string; origin?: string } }
}

export type Authorization =
  | { ok: true; how: "no approver" | "token" | "approved" }
  | { ok: false; why: "denied" | "timeout" | "unavailable"; message: string }

/**
 * A stand-in approver for tests and for trying the flow: answers as
 * configured, or waits for an answer through `decide` (Core's POST
 * /api/approval, loopback only).
 */
export class TestApprover implements Approver {
  readonly name = "test"
  private waiting = new Map<string, (d: Decision) => void>()

  constructor(private decision: () => "approve" | "deny" | "wait") {}

  request(req: ApprovalRequest, signal: AbortSignal): Promise<Decision> {
    const d = this.decision()
    if (d === "approve") return Promise.resolve("approved")
    if (d === "deny") return Promise.resolve("denied")
    return new Promise((resolve, reject) => {
      this.waiting.set(req.id, resolve)
      signal.addEventListener("abort", () => {
        this.waiting.delete(req.id)
        reject(new Error("aborted"))
      })
    })
  }

  /** Answers a waiting request (or every one, without an id). Returns how many were answered. */
  decide(id: string | undefined, decision: Decision): number {
    let n = 0
    for (const [rid, resolve] of [...this.waiting]) {
      if (id && rid !== id) continue
      this.waiting.delete(rid)
      resolve(decision)
      n++
    }
    return n
  }

  get pending(): string[] {
    return [...this.waiting.keys()]
  }
}

export class Approvals {
  private tokenUntil = 0
  private inFlight: { req: ApprovalRequest; done: Promise<Authorization> } | null = null
  readonly test: TestApprover
  readonly phone: Approver | null

  constructor(
    private settings: () => ApprovalSettings,
    private hooks: { log: (line: string) => void; asking: (req: ApprovalRequest) => void },
    private now: () => number = Date.now,
    approvers: { test?: TestApprover; phone?: Approver } = {},
  ) {
    this.test = approvers.test ?? new TestApprover(() => this.settings().test?.decision ?? "wait")
    this.phone = approvers.phone ?? null
  }

  private approver(): Approver | null {
    const s = this.settings()
    if (s.approver === "test") return this.test
    if (s.approver === "phone") return this.phone ?? UNAVAILABLE
    return null
  }

  /** Whether a second factor is configured at all. */
  get configured(): boolean {
    return this.approver() !== null
  }

  /** Whether an approval is still in force (no tap needed now). */
  get fresh(): boolean {
    return this.now() < this.tokenUntil
  }

  /** Ends the current approval early ("lock it", forgetting his voice, a change of approver). */
  revoke(why: string): void {
    if (this.tokenUntil > this.now()) this.hooks.log(`approval: revoked (${why})`)
    this.tokenUntil = 0
  }

  /** May a sensitive action run? Waits for his answer when one is needed. */
  async authorize(action: string, tool: string): Promise<Authorization> {
    const approver = this.approver()
    if (!approver) return { ok: true, how: "no approver" }
    if (this.fresh) return { ok: true, how: "token" }
    if (this.inFlight) {
      this.hooks.log(`approval: ${tool} waits on request ${this.inFlight.req.id} too`)
      return this.inFlight.done
    }
    const s = this.settings()
    const timeoutMs = Math.max(5, s.timeoutSeconds) * 1000
    const at = this.now()
    const req: ApprovalRequest = { id: randomBytes(6).toString("hex"), action, tool, at, expiresAt: at + timeoutMs }
    this.hooks.log(`approval: asking ${approver.name} (${req.id}) for ${tool}: ${action}`)
    const done = (async (): Promise<Authorization> => {
      const ac = new AbortController()
      let timer: NodeJS.Timeout | undefined
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), timeoutMs)
      })
      try {
        this.hooks.asking(req)
        const answer = await Promise.race([approver.request(req, ac.signal).catch((err: Error) => ({ error: err.message })), timeout])
        approver.done?.(req, typeof answer === "string" ? answer : "unavailable")
        if (answer === "approved") {
          const minutes = Math.max(0, this.settings().minutes)
          this.tokenUntil = this.now() + minutes * 60_000
          this.hooks.log(`approval: ${req.id} approved; good for ${minutes} min`)
          return { ok: true, how: "approved" }
        }
        if (answer === "denied") {
          this.hooks.log(`approval: ${req.id} denied`)
          return { ok: false, why: "denied", message: "Shawn denied it on his phone, so it didn't run." }
        }
        if (answer === "timeout") {
          this.hooks.log(`approval: ${req.id} timed out after ${timeoutMs / 1000}s`)
          return { ok: false, why: "timeout", message: `Nobody approved it within ${Math.round(timeoutMs / 1000)} seconds, so it didn't run.` }
        }
        this.hooks.log(`approval: ${req.id} failed: ${answer.error}`)
        return { ok: false, why: "unavailable", message: `The approval couldn't be asked for (${answer.error}), so it didn't run.` }
      } finally {
        if (timer) clearTimeout(timer)
        ac.abort()
        this.inFlight = null
      }
    })()
    this.inFlight = { req, done }
    return done
  }
}

/** `approver: "phone"` with no phone approver running: every request fails, and she says so. */
const UNAVAILABLE: Approver = {
  name: "phone",
  request: () => Promise.reject(new Error("the phone approver isn't running")),
}
