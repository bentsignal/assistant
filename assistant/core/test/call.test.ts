/**
 * Calling her from the iPhone (docs/assistant-call.md): the wire's shared
 * vectors, the call socket on the phone port, and the call in her
 * conversation.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { boxKey, CALL_DOWN, CALL_UP, callKey, callMessage, fromB64url, KIND_AUDIO, KIND_CONTROL, open, openFrame, seal, sealFrame, verifyApproval } from "../src/security/phone/crypto.ts"

// The vectors the iOS app's tests use too (docs/assistant-call.md, "Test vectors").
const CV = {
  secret: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",
  callId: "0011223344556677",
  nonce: "bm9uY2Vub25jZW5vbmNl",
  key: "44d2a5af0581e5ee77b3ddf480fc9269bb42047d3175a3ed7b9924a42e90afd9",
  pcm: "0000e80318fcff7f",
  up0: "0000000000000000190c31ee8a1cd62d07a6ad7ff57016c19a7e184d61bae79b05",
  down5: "00000000000000056af0d3fdb40fdd3e83023483fc171dc264b70c29c0d303de9ad03c8a78db",
  hello: "oKGio6SlpqeoqaqroivUVEHUY77JXbSqT3DFr4toDOYeZ1Al6zDZDNOO7Le1B-d5QUu-dxgzxyBNNV_fEO5IGE1cLnVOhVVWJQHwcF-jDFnquGkVQD513rzvYN9iNfbxre_Pc34is06f5EU64AOeEdORhlNX3IeMKbI8gWdA3OUKytMLWQ",
  helloPlain: { ts: 1765650000000, callId: "0011223344556677", nonce: "bm9uY2Vub25jZW5vbmNl", expiresAt: 1765650030000 },
  msgText: "assistant-call/v1\nc0ffee0123456789\nd1d2d3d4d5d6d7d8\n0011223344556677\nbm9uY2Vub25jZW5vbmNl\n1765650030000",
  pub: "BCULJl2X0j-3yNC3b0XVQRlyG8CEq8tHob_DmrMXM88XTQkT5_ohDf85FH-FOUdV4oGUM_VADE0niHjZOMyqqgg",
  sig: "MEYCIQDEqzrrPs8gdIscjlNKxsxv3PxGBhHNZvW4CsEpXRs46gIhAOfx_nhsN4kut4yr2vGsls96U1YCMQfW9Ghn1fHe_jYk",
}

test("call crypto: the shared vectors (leg key, frames, hello, start message, signature)", () => {
  const secret = fromB64url(CV.secret)
  const key = callKey(secret, CV.callId, CV.nonce)
  assert.equal(key.toString("hex"), CV.key)
  const pcm = Buffer.from(CV.pcm, "hex")
  assert.equal(sealFrame(key, CALL_UP, 0n, KIND_AUDIO, pcm).toString("hex"), CV.up0)
  assert.equal(sealFrame(key, CALL_DOWN, 5n, KIND_CONTROL, Buffer.from('{"t":"flush"}')).toString("hex"), CV.down5)
  const up = openFrame(key, CALL_UP, Buffer.from(CV.up0, "hex"))
  assert.deepEqual([up.seq, up.kind, up.body.toString("hex")], [0n, KIND_AUDIO, CV.pcm])
  assert.throws(() => openFrame(key, CALL_DOWN, Buffer.from(CV.up0, "hex")), "the direction is bound in")
  assert.throws(() => openFrame(callKey(secret, CV.callId, "other"), CALL_UP, Buffer.from(CV.up0, "hex")), "each leg has its own key")
  const moved = Buffer.from(CV.up0, "hex")
  moved[7] = 1 // claims seq 1
  assert.throws(() => openFrame(key, CALL_UP, moved), "the seq is bound in")
  assert.deepEqual(open(boxKey(secret), "call/hello", CV.hello), CV.helloPlain)
  assert.equal(seal(boxKey(secret), "call/hello", CV.helloPlain, Buffer.from("a0a1a2a3a4a5a6a7a8a9aaab", "hex")), CV.hello)
  const msg = callMessage({ core: "c0ffee0123456789", device: "d1d2d3d4d5d6d7d8", callId: CV.callId, nonce: CV.nonce, expiresAt: 1765650030000 })
  assert.equal(msg.toString("utf8"), CV.msgText)
  assert.ok(verifyApproval(CV.pub, msg, CV.sig))
  assert.ok(!verifyApproval(CV.pub, callMessage({ core: "c0ffee0123456789", device: "d1d2d3d4d5d6d7d8", callId: CV.callId, nonce: "other", expiresAt: 1765650030000 }), CV.sig), "the nonce is signed")
})

// ---- the call, end to end through Core (a FakeApp for the App, a FakeCall for the phone) ----

import { generateKeyPairSync } from "node:crypto"
import { join } from "node:path"
import { Voiceprint } from "../src/security/voiceprint.ts"
import { CallRefused, FakePhone, type FakeCall } from "../scripts/fake-phone.ts"
import { FakeApp, sleep, testConfig, type Cmd } from "../scripts/fake-app.ts"

const MODEL = "test-model"
const HIS = [1, 0.3, 0.1, 0, 0, 0.05, 0, 0]
const OTHER = [0, 0.1, 0, 1, 0.4, 0, 0.2, 0]
const jitter = (v: number[], seed: number) => v.map((x, i) => x + 0.05 * Math.sin(seed * 7 + i * 3))
const his = (seed = 1) => ({ embedding: jitter(HIS, seed), model: MODEL })
const other = (seed = 1) => ({ embedding: jitter(OTHER, seed), model: MODEL })

/** A second and a half of "speech" (a 300 Hz tone at -12 dBFS), at 16 kHz. */
function utterance(seconds = 1.5): Float32Array {
  const out = new Float32Array(Math.round(16_000 * seconds))
  for (let i = 0; i < out.length; i++) out[i] = 0.25 * Math.sin((2 * Math.PI * 300 * i) / 16_000)
  return out
}

const SCRIPT = [
  { match: "what time", steps: [{ tool: "speak", args: { text: "It's a quarter past nine, and the kettle's on." } }] },
  { match: "tell me a long story", steps: [{ tool: "speak", args: { text: "Once upon a time there was a very long story that went on and on and on, and on some more, for quite a while." } }] },
  { match: "hang up", steps: [{ tool: "speak", args: { text: "Bye for now." } }, { tool: "stop_listening", args: {} }] },
]

async function paired(over: { callRefuse?: string; grace?: number } = {}) {
  const app = await FakeApp.start({
    config: testConfig({ security: { approval: { phone: { port: 0, host: "127.0.0.1", call: { lostSeconds: 1, graceSeconds: over.grace ?? 3 } } } } }),
    script: SCRIPT,
    msPerChar: 25,
    callRefuse: over.callRefuse,
  })
  app.send({ type: "ready", mic: "fake mic", engine: "fake", volume: 0.5 })
  const m = app.mark
  app.send({ type: "ui", action: "phone_pair" })
  const pairing = await app.waitFor((c) => c.cmd === "phone" && c.state === "pairing", 10_000, m)
  const phone = FakePhone.fromQr((pairing as any).qr)
  await phone.pair({ name: "Test iPhone" })
  return { app, phone }
}

const told = (app: FakeApp) => app.brainLog()

test("a call: Face ID starts it, he talks with no wake word, her voice comes back on the phone, and he hangs up", async () => {
  const { app, phone } = await paired()
  let call: FakeCall | null = null
  try {
    let m = app.mark
    call = await phone.call()
    await app.waitFor((c) => c.cmd === "call" && c.state === "start" && c.call_id === call!.callId, 5000, m)
    assert.equal(app.callId, call.callId, "the App switched to the call")

    // He talks: no wake word on a call.
    m = app.mark
    app.callTranscripts.push({ text: "What time is it?" })
    const from = call.down.length
    await call.say(utterance())
    await app.waitFor((c) => c.cmd === "speak" && /quarter past nine/.test((c as any).text), 8000, m)
    await call.waitFor((c) => c.voicedMs(from) >= 200, 8000, "her voice on the phone")
    assert.match(told(app).at(-1) ?? "", /\[On a phone call/, "the brain knows it's a call")
    await call.waitFor((c) => c.controls.some((x) => x.t === "state" && x.state === "speaking"), 3000, "her state")

    // A second call while this one is up: busy.
    await assert.rejects(phone.call(), (e: any) => e instanceof CallRefused && e.error === "busy")
    await call.waitFor(() => app.playing.size === 0, 5000, "her line to end")

    // He talks over her: she stops at once and the phone is told to flush.
    m = app.mark
    app.callTranscripts.push({ text: "Tell me a long story." })
    await call.say(utterance(1))
    await app.waitFor((c) => c.cmd === "speak" && /long story/.test((c as any).text), 8000, m)
    await sleep(400)
    const flushes = call.controls.filter((x) => x.t === "flush").length
    app.callTranscripts.push({ text: "Okay, never mind the story." })
    await call.say(utterance(0.8))
    await call.waitFor((c) => c.controls.filter((x) => x.t === "flush").length > flushes, 3000, "a flush")

    // He hangs up: the App leaves the call.
    m = app.mark
    call.hangup()
    await app.waitFor((c) => c.cmd === "call" && c.state === "end", 5000, m)
    await call.waitFor((c) => c.ended === "hangup", 3000, "her end")
    assert.equal(app.callId, null)
  } finally {
    call?.drop()
    await app.stop()
  }
})

test("a call ignores a stranger's voice, and answers his", async () => {
  const { app, phone } = await paired()
  let call: FakeCall | null = null
  try {
    new Voiceprint(join(app.home, "voiceprint.json")).replace(MODEL, [his(1).embedding, his(2).embedding, his(3).embedding])
    call = await phone.call()
    // A friend in the car, not talking to her.
    let m = app.mark
    app.callTranscripts.push({ text: "What time is it, do you think?", voice: other(1) })
    await call.say(utterance(2))
    await sleep(1200)
    assert.deepEqual(app.since(m).filter((c) => c.cmd === "speak"), [], "nothing said to a stranger")
    assert.equal(told(app).length, 0, "nothing reached the brain")
    assert.match(app.stderr, /not his voice/)
    // He asks the same.
    m = app.mark
    app.callTranscripts.push({ text: "What time is it?", voice: his(4) })
    await call.say(utterance(2))
    await app.waitFor((c) => c.cmd === "speak" && /quarter past nine/.test((c as any).text), 8000, m)
  } finally {
    call?.drop()
    await app.stop()
  }
})

test("a call needs his Face ID signature, and is refused when she can't take it", async () => {
  const { app, phone } = await paired({ callRefuse: "Her voice is still loading." })
  try {
    const stranger = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey
    await assert.rejects(phone.call({ key: stranger }), (e: any) => e instanceof CallRefused && e.error === "bad signature")
    await assert.rejects(phone.call({ tamper: true }), (e: any) => e instanceof CallRefused && e.error === "bad signature")
    await assert.rejects(phone.call({ resume: "0011223344556677" }), (e: any) => e instanceof CallRefused && e.error === "unknown call")
    await assert.rejects(phone.call(), (e: any) => e instanceof CallRefused && e.error === "not ready" && e.reason === "Her voice is still loading.")
    // Listening off at the PC: off is off.
    app.send({ type: "ui", action: "mute" })
    await sleep(200)
    await assert.rejects(phone.call(), (e: any) => e instanceof CallRefused && e.error === "listening off")
    assert.ok(!app.cmds.some((c) => c.cmd === "call" && c.state === "start" && !(app as any).opts.callRefuse), "no refused call reached the App as started")
  } finally {
    await app.stop()
  }
})

test("a lost link stops her voice but not the call; the phone resumes it, or it ends after the grace", async () => {
  const { app, phone } = await paired({ grace: 2 })
  let call: FakeCall | null = null
  try {
    call = await phone.call()
    let m = app.mark
    app.callTranscripts.push({ text: "Tell me a long story." })
    await call.say(utterance(1))
    await app.waitFor((c) => c.cmd === "speak" && /long story/.test((c as any).text), 8000, m)
    await sleep(300)
    // The network goes quiet: after a second she stops talking; the call waits.
    m = app.mark
    call.pauseSending()
    await app.waitFor((c) => c.cmd === "stop_speaking", 4000, m)
    assert.ok(!app.since(m).some((c) => c.cmd === "call" && c.state === "end"), "the call is still up")
    // A new leg resumes it.
    const id = call.callId
    call.drop()
    call = await phone.call({ resume: id })
    assert.equal(call.callId, id)
    m = app.mark
    app.callTranscripts.push({ text: "What time is it?" })
    const from = call.down.length
    await call.say(utterance())
    await app.waitFor((c) => c.cmd === "speak" && /quarter past nine/.test((c as any).text), 8000, m)
    await call.waitFor((c) => c.voicedMs(from) >= 200, 8000, "her voice on the resumed leg")
    // Dropped for good: over after the grace.
    m = app.mark
    call.drop()
    await app.waitFor((c) => c.cmd === "call" && c.state === "end", 6000, m)
    assert.match(app.stderr, /ended \(lost\)/)
  } finally {
    call?.drop()
    await app.stop()
  }
})

test("'hang up' on a call hangs up after her goodbye; Listening stays on", async () => {
  const { app, phone } = await paired()
  let call: FakeCall | null = null
  try {
    call = await phone.call()
    const m = app.mark
    app.callTranscripts.push({ text: "Okay, I'm done, you can hang up." })
    await call.say(utterance())
    await app.waitFor((c) => c.cmd === "speak" && (c as any).text === "Bye for now.", 8000, m)
    await call.waitFor((c) => c.ended === "bye", 8000, "her hanging up")
    assert.ok(!app.since(m).some((c: Cmd) => c.cmd === "listening"), "Listening isn't turned off")
    await app.waitFor((c) => c.cmd === "call" && c.state === "end", 3000, m)
  } finally {
    call?.drop()
    await app.stop()
  }
})
