import type { AppEvent, AppLink, HudState } from "./app.ts"
import { DOWN_RATE, UP_RATE, type CallHooks, type EndReason, type PhoneCalls, type Refusal } from "./security/phone/call.ts"

/**
 * A call from his iPhone, in her conversation (docs/assistant-call.md).
 * The call socket (src/security/phone/call.ts) hands over his audio and
 * takes hers; the App's audio engine runs both through the same pipeline
 * as the PC's microphone and speakers, so this only relays them and keeps
 * her conversation in step:
 *
 * - the call is engagement: everything he says on it is to her;
 * - a lost link stops her voice and drops the rest of her answer, never
 *   running work;
 * - `stop_listening` on a call ends the call (Listening stays on).
 */
export interface CallHost {
  log(line: string): void
  /** Listening is off at the PC (the tray): off is off, so calls are refused. */
  readonly listeningOff: boolean
  /** The App said `ready` and hasn't gone away. */
  readonly appReady: boolean
  /** A call started or ended (the conversation's state changed). */
  callChanged(on: boolean): void
  /** The link dropped: stop her voice, keep the work. */
  linkLost(): void
}

/** How long the App has to switch to the call's audio. */
const APP_ANSWER_MS = 5_000

export class CallBridge implements CallHooks {
  /** The call that's up: its id and the phone's name. */
  active: { id: string; device: string } | null = null
  private waiting = new Map<string, (r: Refusal | null) => void>()
  private lastState: HudState | null = null

  constructor(
    private host: CallHost,
    private link: AppLink,
    private calls: () => PhoneCalls,
  ) {}

  get on(): boolean {
    return !!this.active
  }

  log(line: string) {
    this.host.log(line)
  }

  /** Listening off, or the App not there, refuses at once; otherwise the App switches its audio and says whether it could. */
  begin(call: { id: string; device: string }): Promise<Refusal | null> {
    if (this.host.listeningOff) return Promise.resolve({ error: "listening off", reason: "Listening is off at the PC." })
    if (!this.host.appReady) return Promise.resolve({ error: "not ready", reason: "Her app isn't running." })
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiting.delete(call.id)
        this.log(`call: the App didn't switch to the call in ${APP_ANSWER_MS / 1000} s`)
        this.link.send({ cmd: "call", state: "end", call_id: call.id })
        resolve({ error: "not ready", reason: "Her app didn't answer." })
      }, APP_ANSWER_MS)
      this.waiting.set(call.id, (r) => {
        clearTimeout(timer)
        this.waiting.delete(call.id)
        resolve(r)
      })
      this.log(`-> app call start ${call.id}`)
      this.link.send({ cmd: "call", state: "start", call_id: call.id, up_rate: UP_RATE, down_rate: DOWN_RATE })
    })
  }

  started(call: { id: string; device: string }) {
    this.active = call
    this.lastState = null
    this.host.log(`call: on a call with ${call.device}`)
    this.host.callChanged(true)
  }

  audio(pcm: Buffer) {
    this.link.send({ cmd: "call_audio", pcm: pcm.toString("base64") })
  }

  lost() {
    this.host.linkLost()
  }

  resumed() {
    this.lastState = null
  }

  ended(reason: EndReason) {
    const c = this.active
    this.active = null
    if (!c) return
    this.log(`-> app call end ${c.id} (${reason})`)
    this.link.send({ cmd: "call", state: "end", call_id: c.id })
    this.host.callChanged(false)
  }

  /** The App's side: its answer to a start, its own end, and her audio. */
  fromApp(ev: Extract<AppEvent, { type: "call" | "call_audio" }>) {
    if (ev.type === "call_audio") {
      if (this.active) this.calls().sendAudio(Buffer.from(ev.pcm ?? "", "base64"), !!ev.flush)
      return
    }
    this.log(`<- app call ${ev.state} ${ev.call_id ?? ""}${ev.error ? `: ${ev.error}` : ""}`)
    const w = ev.call_id ? this.waiting.get(ev.call_id) : undefined
    if (w) {
      w(ev.state === "started" ? null : { error: "not ready", reason: ev.error || "Her audio couldn't switch to the call." })
      return
    }
    // The App left the call by itself (its audio engine stopped).
    if (this.active && ev.call_id === this.active.id && ev.state !== "started") this.calls().end("app")
  }

  /** The App went away (Core's stdin closed, or it restarted): the call can't go on. */
  appGone() {
    for (const w of this.waiting.values()) w({ error: "not ready", reason: "Her app went away." })
    if (this.active) this.calls().end("app")
  }

  /** Her state, for the call screen. */
  state(s: HudState) {
    if (!this.active || s === this.lastState) return
    this.lastState = s
    this.calls().sendControl({ t: "state", state: s })
  }

  /** She was asked to hang up (stop_listening on a call). */
  hangUp() {
    if (this.active) this.calls().end("bye")
  }
}
