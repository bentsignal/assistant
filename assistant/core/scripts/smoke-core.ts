/**
 * Hosts this checkout's Core for scripts/assistant-soak/smoke-brain.mjs on a
 * machine without assistant.exe: a FakeApp (simulated playback) and the real
 * Claude brain, in a throwaway ASSISTANT_HOME that it prints and keeps.
 *
 *   node --import tsx scripts/smoke-core.ts      # then: smoke-brain.mjs --home <printed> --skip-voice
 *
 * --phone also pairs a fake iPhone (scripts/fake-phone.ts) through Settings'
 * QR, with a fake APNs, and makes her machine-name skill sensitive: the
 * phone approves every push it gets with its (software) key, so the skill
 * step runs through the whole phone approver (smoke-brain.mjs --phone).
 *
 * --call pairs a fake iPhone too (approver back to none unless --phone) and
 * lets smoke-brain.mjs --call call her with it (docs/assistant-call.md): a
 * loopback control port, named in <home>/smoke-call.json, starts the call,
 * says things on it (the FakeApp's call "speech to text" hears the given
 * text, with his voice's embedding or a stranger's), reports what came back,
 * and hangs up. The call writes a voiceprint of his (fake) voice, so a
 * stranger's is told apart.
 *
 * --vera hosts a fake Vera bot API (scripts/fake-vera.ts; texting,
 * docs/assistant-vera.md) and points her at it, with ask_claude jobs run by
 * the fake job agent: smoke-brain.mjs --vera texts her as Shawn through its
 * control port (named in <home>/smoke-vera.json) and reads what she sent.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { join } from "node:path"
import { FakeApp, CORE_DIR } from "./fake-app.ts"
import { FakeVera } from "./fake-vera.ts"
import { apnsTestKey, FakeApns, FakePhone, type FakeCall } from "./fake-phone.ts"
import { DEFAULT_SECURITY } from "../src/security/index.ts"
import { Voiceprint } from "../src/security/voiceprint.ts"

const phone = process.argv.includes("--phone")
const calls = process.argv.includes("--call")
const veraFake = process.argv.includes("--vera") ? await FakeVera.start({ control: true }) : null
const apns = phone ? await FakeApns.start() : null
const app = await FakeApp.start({
  config: {
    brain: { harness: "claude-code", "claude-code": { model: "sonnet", effort: "low" } },
    t3: { pollSeconds: 5 }, // the T3 steps watch a thread to its finish
    voice: { defaultVolume: 0 },
    ...(veraFake
      ? { vera: { url: veraFake.base }, jobs: { defaultCwd: CORE_DIR, claude: { command: [process.execPath, join(CORE_DIR, "scripts", "fake-job.mjs"), "1500"] } } }
      : {}),
    ...(apns
      ? {
          security: {
            sensitive: [...DEFAULT_SECURITY.sensitive, "skill:machine-name"],
            approval: { minutes: 0, phone: { port: 0, host: "127.0.0.1", apns: { keyId: "SMOKEKEY01", teamId: "SMOKETEAM1", origin: apns.origin } } },
          },
        }
      : calls
        ? { security: { approval: { phone: { port: 0, host: "127.0.0.1" } } } }
        : {}),
  },
  msPerChar: 10,
  startMs: 50,
})
console.log(`HOME ${app.home}`)
if (veraFake) {
  // The token goes where Core reads it; a restart of the channel picks it up at once.
  writeFileSync(join(app.home, "vera-token"), veraFake.token)
  writeFileSync(join(app.home, "smoke-vera.json"), JSON.stringify({ url: veraFake.url, owner: veraFake.owner, bot: veraFake.bot }))
  app.send({ type: "ui", action: "settings_changed" })
  console.log(`VERA fake bot API on ${veraFake.base}`)
}
if (apns) {
  mkdirSync(join(app.home, "apns"), { recursive: true })
  writeFileSync(join(app.home, "apns", "AuthKey_SMOKEKEY01.p8"), apnsTestKey().pem)
  const m = app.mark
  app.send({ type: "ui", action: "phone_pair" })
  const pairing = await app.waitFor((c) => c.cmd === "phone" && c.state === "pairing", 10_000, m)
  const fake = FakePhone.fromQr((pairing as any).qr)
  await fake.pair({ name: "Smoke iPhone" })
  ;(globalThis as any).smokePhone = fake
  console.log("PHONE paired; it approves every push")
  void (async () => {
    for (;;) {
      await apns.next(24 * 3600_000).catch(() => null)
      for (const p of (await fake.sync()).pending) console.log(`PHONE approved ${p.rid} (${p.action}): ${JSON.stringify(await fake.approve(p))}`)
    }
  })()
}
if (calls) {
  // The App's audio is up (as assistant.exe says once speech to text listens): a call needs it.
  app.send({ type: "ready", mic: "smoke mic", engine: "fake", volume: 0 })
  let fake: FakePhone
  if (phone) fake = (globalThis as any).smokePhone
  else {
    const m = app.mark
    app.send({ type: "ui", action: "phone_pair" })
    const pairing = await app.waitFor((c) => c.cmd === "phone" && c.state === "pairing", 10_000, m)
    fake = FakePhone.fromQr((pairing as any).qr)
    await fake.pair({ name: "Smoke iPhone", apnsToken: "" })
    // Only the call is wanted: sensitive actions go back to his voice alone.
    const file = join(app.home, "config.json")
    const cfg = JSON.parse(readFileSync(file, "utf8"))
    cfg.security.approval.approver = "none"
    writeFileSync(file, JSON.stringify(cfg, null, 2))
    app.send({ type: "ui", action: "settings_changed" })
  }
  const MODEL = "smoke-model"
  const HIS = [1, 0.3, 0.1, 0, 0, 0.05, 0, 0]
  const OTHER = [0, 0.1, 0, 1, 0.4, 0, 0.2, 0]
  const jitter = (v: number[], seed: number) => v.map((x, i) => x + 0.05 * Math.sin(seed * 7 + i * 3))
  let seed = 10
  let call: FakeCall | null = null
  const tone = (seconds: number) => Float32Array.from({ length: Math.round(16_000 * seconds) }, (_, i) => 0.25 * Math.sin((2 * Math.PI * 300 * i) / 16_000))
  const server = createServer(async (req, res) => {
    const body = await new Promise<any>((r) => {
      let b = ""
      req.on("data", (d) => (b += d))
      req.on("end", () => r(b ? JSON.parse(b) : {}))
    })
    const reply = (status: number, j: unknown) => {
      res.writeHead(status, { "content-type": "application/json" })
      res.end(JSON.stringify(j))
    }
    try {
      switch (req.url) {
        case "/start":
          new Voiceprint(join(app.home, "voiceprint.json")).replace(MODEL, [jitter(HIS, 1), jitter(HIS, 2), jitter(HIS, 3)])
          call = await fake.call()
          return reply(200, { callId: call.callId })
        case "/say": {
          if (!call) return reply(409, { error: "no call" })
          const embedding = jitter(body.stranger ? OTHER : HIS, seed++)
          app.callTranscripts.push({ text: String(body.text), voice: { embedding, model: MODEL } })
          await call.say(tone(Number(body.seconds ?? 2)))
          return reply(200, { ok: true })
        }
        case "/state":
          return reply(200, call ? { callId: call.callId, ended: call.ended, closed: call.closed, voicedMs: call.voicedMs(), frames: call.down.length, controls: call.controls.slice(-20) } : { none: true })
        case "/hangup":
          call?.hangup()
          return reply(200, { ok: true })
        default:
          return reply(404, { error: "not found" })
      }
    } catch (err: any) {
      reply(500, { error: err.message })
    }
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  const a = server.address()
  const url = `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}`
  writeFileSync(join(app.home, "smoke-call.json"), JSON.stringify({ url }))
  console.log(`CALL control on ${url}`)
}
const stop = async () => {
  await app.stop(true)
  process.exit(0)
}
process.on("SIGINT", stop)
process.on("SIGTERM", stop)
setInterval(() => {}, 60_000)
