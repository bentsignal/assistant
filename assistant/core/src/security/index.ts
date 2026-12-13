import { Approvals, type ApprovalRequest, type ApprovalSettings, type Approver } from "./approvals.ts"
import { tierOf, type Call, type PolicyContext, type Tier } from "./policy.ts"
import { dropOutliers, Voiceprint, type VoiceSample } from "./voiceprint.ts"

export { DEFAULT_SENSITIVE } from "./policy.ts"
export type { VoiceSample } from "./voiceprint.ts"

/**
 * Who's talking, and what they may do. See docs/assistant-security.md.
 *
 * Every utterance from the App carries a speaker embedding; Core scores it
 * against Shawn's voiceprint (`judge`). An unverified speaker gets what
 * `voice.unverified` says (by default nothing reaches the brain), and every
 * tool call is checked here (`check`) against the turn's trust and the
 * call's tier: open, his voice, or sensitive (his voice and a fresh
 * approval). Enforced in Core: the brain can be prompt-injected, so it
 * decides none of this.
 */
export interface SecuritySettings {
  voice: {
    /** Check his voice on every turn once a voiceprint exists. */
    enabled: boolean
    /** Cosine score (against his voiceprint) a turn needs to count as his. */
    threshold: number
    /** An unverified speaker: "refuse" (one short line, nothing reaches the brain), "ignore" (silence), "guest" (she talks, open tools only). */
    unverified: "refuse" | "ignore" | "guest"
    /** Keep improving the voiceprint from his verified turns. */
    learn: boolean
    /** Utterances shorter than this (ms) give an unsteady score: a verified turn of his within `carrySeconds` vouches for them. */
    shortMs: number
    carrySeconds: number
  }
  approval: ApprovalSettings
  /** Patterns for sensitive actions (src/security/policy.ts). */
  sensitive: string[]
}

export const DEFAULT_SECURITY: SecuritySettings = {
  voice: { enabled: true, threshold: 0.3, unverified: "refuse", learn: true, shortMs: 1200, carrySeconds: 90 },
  approval: { approver: "none", minutes: 30, timeoutSeconds: 120, phone: { port: 7317 } },
  sensitive: ["skill:*mail*", "mcp:*mail*", "tool:ask_codex", "t3:remote"],
}

/** How much a turn is trusted: his (or nobody's voice is on file yet), or a guest's. */
export type Trust = "owner" | "guest"

export interface Verdict {
  trust: Trust
  /** For the log: the score, the threshold, and how it was decided. */
  note: string
  score?: number
  /** Voice ID couldn't check this voice at all (its model is missing, say): why. */
  unchecked?: string
}

/**
 * Voice ID's speaker model, as the voice service's `/v1/health` reports it
 * (`speaker`: state starting, downloading, loading, ready or failed), or
 * "unreachable" when the service isn't answering.
 */
export interface SpeakerHealth {
  ready: boolean
  state: string
  error?: string | null
}

/**
 * Whether the App's `voice_error` means Voice ID can't check voices right
 * now (the model is missing or loading, the service is down, it timed out),
 * rather than that this utterance was too short to judge (422).
 */
export function cantCheck(sampleError: string | undefined): boolean {
  return !!sampleError && !/^422\b/.test(sampleError)
}

/** Why Voice ID isn't ready, in words she can say. */
export function describeSpeaker(h: SpeakerHealth): string {
  if (h.ready) return "Voice ID is ready"
  const why = h.error ? `: ${h.error.replace(/^speaker model unavailable: /, "")}` : ""
  if (h.state === "unreachable") return `the voice service isn't answering, so Voice ID can't run${why}`
  if (h.state === "downloading") return "Voice ID's speaker model (26 MB) is still downloading"
  if (h.state === "loading" || h.state === "starting") return "Voice ID's speaker model is still loading"
  return `Voice ID's speaker model isn't available${why}`
}

/** A score this far over the threshold, on a long enough utterance, teaches the print. */
const LEARN_MARGIN = 0.15
const LEARN_MIN_MS = 1500

/** Enrollment: how much of his speech it takes, and how long it waits for it. */
export const ENROLL_SPEECH_MS = 20_000
export const ENROLL_MIN_UTTERANCES = 3
export const ENROLL_ENOUGH_MS = 8_000
export const ENROLL_SECONDS = 180

interface Enrollment {
  startedAt: number
  samples: VoiceSample[]
  speechMs: number
  timer: NodeJS.Timeout
}

export type EnrollProgress = { state: "more"; speechMs: number } | { state: "done"; kept: number; dropped: number } | { state: "skipped"; why: string }

export class Security {
  readonly print: Voiceprint
  readonly approvals: Approvals
  private lastOwnerAt = 0
  private enrollment: Enrollment | null = null
  /** What the App's last utterance said about the speaker model: a sample (it works), or why not. */
  private lastSample: { at: number; ok: boolean; error?: string } | null = null
  /** One line on the phone's state for `status` (paired, push). */
  phoneNote?: () => string

  constructor(
    voiceprintFile: string,
    private settings: () => SecuritySettings,
    private hooks: {
      log: (line: string) => void
      /** An approval is being asked for: she says one short line. */
      asking: (req: ApprovalRequest) => void
      /** Enrollment ran out of time: true when what it had was enough. */
      enrollEnded: (learned: boolean) => void
    },
    private policy: () => PolicyContext,
    private now: () => number = Date.now,
    approvers: { phone?: Approver } = {},
  ) {
    this.print = new Voiceprint(voiceprintFile)
    this.approvals = new Approvals(() => this.settings().approval, { log: hooks.log, asking: hooks.asking }, now, approvers)
  }

  /** Whether turns are checked at all: on, and a voiceprint to check against. */
  get checking(): boolean {
    return this.settings().voice.enabled && this.print.enrolled
  }

  /**
   * Whose voice an utterance is. `sample` is the App's embedding (null when
   * it couldn't make one); `typed` utterances (the loopback debug hook,
   * which any local program could reach anyway) aren't spoken, so they're
   * his unless they carry a sample.
   */
  judge(sample: VoiceSample | null | undefined, opts: { typed?: boolean; sampleError?: string } = {}): Verdict {
    const s = this.settings().voice
    const now = this.now()
    if (sample || opts.sampleError) this.noteSample(sample, opts.sampleError)
    if (!s.enabled) return { trust: "owner", note: "voice check off" }
    if (!this.print.enrolled) return { trust: "owner", note: "no voiceprint yet" }
    if (!sample) {
      if (opts.typed) return { trust: "owner", note: "typed (no voice)" }
      // His voiceprint is on file but Voice ID can't check anyone: fail closed
      // (nothing but open tools), and say so rather than call him a stranger.
      if (cantCheck(opts.sampleError)) {
        this.lastOwnerAt = 0
        return { trust: "guest", note: `can't check voices: ${opts.sampleError}`, unchecked: opts.sampleError }
      }
      return { trust: "guest", note: `no voice sample${opts.sampleError ? ` (${opts.sampleError})` : ""}` }
    }
    const score = this.print.score(sample)
    if (score === null) {
      return { trust: "guest", note: `can't compare: voiceprint is ${this.print.model}, sample is ${sample.model} (learn his voice again)` }
    }
    const sec = (sample.speechMs / 1000).toFixed(1)
    const base = `${score.toFixed(2)} vs ${s.threshold.toFixed(2)} (${sec} s)`
    if (score >= s.threshold) {
      this.lastOwnerAt = now
      let learned = ""
      if (s.learn && sample.speechMs >= LEARN_MIN_MS) {
        const e = this.print.scoreEnrolled(sample)
        if (e !== null && e >= s.threshold + LEARN_MARGIN) {
          this.print.learn(sample)
          learned = ", learned"
        }
      }
      return { trust: "owner", note: `${base}: his voice${learned}`, score }
    }
    if (sample.speechMs < s.shortMs && this.lastOwnerAt && now - this.lastOwnerAt <= s.carrySeconds * 1000) {
      return { trust: "owner", note: `${base}: short, vouched for by his turn ${Math.round((now - this.lastOwnerAt) / 1000)} s ago`, score }
    }
    this.lastOwnerAt = 0
    return { trust: "guest", note: `${base}: not his voice`, score }
  }

  /**
   * May this call run for a turn of this trust? Waits for an approval when
   * it's sensitive and one is needed. Returns a refusal to give the brain,
   * or null to go ahead.
   */
  async check(call: Call, trust: Trust): Promise<string | null> {
    const { tier, why } = tierOf(call, this.policy())
    const label = call.kind === "core" ? call.name : `${call.server}/${call.tool}`
    if (tier === "open") return null
    if (trust === "guest") {
      this.hooks.log(`security: refused ${label} (${tier}) for a voice that isn't Shawn's`)
      return `Refused by Core: the person talking now isn't recognised as Shawn (voice check), so you can't use ${label} for them. Tell them plainly and briefly that you can only do that for Shawn; don't share anything about him.`
    }
    if (tier !== "sensitive") return null
    const auth = await this.approvals.authorize(describeCall(call), label)
    if (auth.ok) {
      if (auth.how !== "no approver") this.hooks.log(`security: ${label} is sensitive (${why}); ${auth.how === "token" ? "a recent approval covers it" : "approved"}`)
      return null
    }
    return `Refused by Core: ${label} is sensitive (${why}) and needs Shawn's approval on his phone. ${auth.message} Tell him in one short sentence.`
  }

  tierOf(call: Call): { tier: Tier; why?: string } {
    return tierOf(call, this.policy())
  }

  /** Remembers whether the App could embed the last utterance (Voice ID works, or why it doesn't). */
  noteSample(sample: VoiceSample | null | undefined, error?: string): void {
    if (sample) this.lastSample = { at: this.now(), ok: true }
    else if (cantCheck(error)) this.lastSample = { at: this.now(), ok: false, error }
  }

  /** The last utterance in the past `ms` was embedded: the speaker model works. */
  sampledRecently(ms = 60_000): boolean {
    return !!this.lastSample?.ok && this.now() - this.lastSample.at <= ms
  }

  // ---- enrollment ("learn my voice") ---------------------------------------

  get enrolling(): boolean {
    return !!this.enrollment
  }

  /** Starts listening for his voice; his next utterances teach a new voiceprint. */
  startEnrollment(): void {
    this.cancelEnrollment()
    const timer = setTimeout(() => this.enrollTimedOut(), ENROLL_SECONDS * 1000)
    timer.unref?.()
    this.enrollment = { startedAt: this.now(), samples: [], speechMs: 0, timer }
    this.hooks.log("voice id: enrollment started")
  }

  cancelEnrollment(): boolean {
    if (!this.enrollment) return false
    clearTimeout(this.enrollment.timer)
    this.enrollment = null
    this.hooks.log("voice id: enrollment cancelled")
    return true
  }

  /** One utterance heard while enrolling. */
  enrollSample(sample: VoiceSample | null | undefined, why?: string): EnrollProgress {
    const e = this.enrollment
    if (!e) return { state: "skipped", why: "not enrolling" }
    if (!sample) return { state: "skipped", why: why ?? "no voice sample" }
    if (e.samples.length && e.samples[0].model !== sample.model) return { state: "skipped", why: "another model" }
    e.samples.push(sample)
    e.speechMs += sample.speechMs
    this.hooks.log(`voice id: enrollment sample ${e.samples.length} (${(sample.speechMs / 1000).toFixed(1)} s, ${(e.speechMs / 1000).toFixed(1)} s so far)`)
    if (e.speechMs >= ENROLL_SPEECH_MS && e.samples.length >= ENROLL_MIN_UTTERANCES) return this.finishEnrollment()
    return { state: "more", speechMs: e.speechMs }
  }

  private finishEnrollment(): EnrollProgress {
    const e = this.enrollment!
    clearTimeout(e.timer)
    this.enrollment = null
    const all = e.samples.map((s) => s.embedding)
    const kept = dropOutliers(all)
    this.print.replace(e.samples[0].model, kept)
    this.lastOwnerAt = this.now()
    this.approvals.revoke("new voiceprint")
    this.hooks.log(`voice id: learned his voice from ${kept.length} utterance(s) (${all.length - kept.length} dropped as unlike the rest)`)
    return { state: "done", kept: kept.length, dropped: all.length - kept.length }
  }

  private enrollTimedOut() {
    const e = this.enrollment
    if (!e) return
    if (e.speechMs >= ENROLL_ENOUGH_MS && e.samples.length >= 2) {
      this.finishEnrollment()
      this.hooks.enrollEnded(true)
    } else {
      this.cancelEnrollment()
      this.hooks.enrollEnded(false)
    }
  }

  forget(): boolean {
    this.cancelEnrollment()
    this.lastOwnerAt = 0
    return this.print.forget()
  }

  /** `speaker`: the voice service's word on the model (null when it couldn't be asked). */
  status(speaker?: SpeakerHealth | null): string {
    const s = this.settings()
    const info = this.print.info()
    const down = s.voice.enabled && speaker && !speaker.ready
    const model = down
      ? `Voice ID isn't ready: ${describeSpeaker(speaker)}. ${
          info
            ? "Until it is, nobody's voice can be checked, so she can only talk: everything but speak, show, hide and set_volume is refused, for him too."
            : "She can't learn his voice until it is."
        } Settings shows the same. `
      : ""
    const voice = !s.voice.enabled
      ? "The voice check is off."
      : info
        ? `She knows Shawn's voice (${info.enrolled} enrollment samples, ${info.learned} learned since, model ${info.model}); every turn is checked (threshold ${s.voice.threshold}). Someone else gets: ${describeUnverified(s.voice.unverified)}.`
        : `She doesn't know Shawn's voice yet, so nobody's voice is checked. "Learn my voice" (voice_id learn) sets it up.`
    const phone =
      s.approval.approver === "phone"
        ? `Sensitive actions also need his approval on his iPhone (Face ID); one approval lasts ${s.approval.minutes} min.${this.phoneNote ? ` ${this.phoneNote()}` : ""}`
        : this.approvals.configured
          ? `Sensitive actions also need an approval (${s.approval.approver} approver); one approval lasts ${s.approval.minutes} min.`
          : "No phone approver is set up, so sensitive actions need only his voice. Pairing his iPhone in Settings (Phone) sets one up."
    return `${model}${voice} ${phone}${this.enrolling ? " Enrollment is listening now." : ""}`
  }
}

export function describeUnverified(mode: SecuritySettings["voice"]["unverified"]): string {
  if (mode === "guest") return "she talks with them but can't use anything of Shawn's"
  if (mode === "ignore") return "silence"
  return `one short line ("Sorry, I don't recognise your voice."), and nothing reaches her`
}

function describeCall(call: Call): string {
  if (call.kind === "mcp") return `${call.tool.replace(/_/g, " ")} (${call.server})`
  const a = call.args ?? {}
  if (call.name === "run_command") return `run ${String(Array.isArray(a.argv) ? a.argv.join(" ") : a.command ?? "").slice(0, 120)}`
  if (call.name === "t3_send") return `send to a T3 thread on ${a.environmentId ?? "another machine"}`
  if (call.name === "ask_codex") return `use the computer (Codex): ${String(a.task ?? a.prompt ?? "").slice(0, 120)}`
  return call.name.replace(/_/g, " ")
}
