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
 */
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { FakeApp } from "./fake-app.ts"
import { apnsTestKey, FakeApns, FakePhone } from "./fake-phone.ts"
import { DEFAULT_SECURITY } from "../src/security/index.ts"

const phone = process.argv.includes("--phone")
const apns = phone ? await FakeApns.start() : null
const app = await FakeApp.start({
  config: {
    brain: { harness: "claude-code", "claude-code": { model: "sonnet", effort: "low" } },
    t3: { pollSeconds: 5 }, // the T3 steps watch a thread to its finish
    voice: { defaultVolume: 0 },
    ...(apns
      ? {
          security: {
            sensitive: [...DEFAULT_SECURITY.sensitive, "skill:machine-name"],
            approval: { minutes: 0, phone: { port: 0, host: "127.0.0.1", apns: { keyId: "SMOKEKEY01", teamId: "SMOKETEAM1", origin: apns.origin } } },
          },
        }
      : {}),
  },
  msPerChar: 10,
  startMs: 50,
})
console.log(`HOME ${app.home}`)
if (apns) {
  mkdirSync(join(app.home, "apns"), { recursive: true })
  writeFileSync(join(app.home, "apns", "AuthKey_SMOKEKEY01.p8"), apnsTestKey().pem)
  const m = app.mark
  app.send({ type: "ui", action: "phone_pair" })
  const pairing = await app.waitFor((c) => c.cmd === "phone" && c.state === "pairing", 10_000, m)
  const fake = FakePhone.fromQr((pairing as any).qr)
  await fake.pair({ name: "Smoke iPhone" })
  console.log("PHONE paired; it approves every push")
  void (async () => {
    for (;;) {
      await apns.next(24 * 3600_000).catch(() => null)
      for (const p of (await fake.sync()).pending) console.log(`PHONE approved ${p.rid} (${p.action}): ${JSON.stringify(await fake.approve(p))}`)
    }
  })()
}
const stop = async () => {
  await app.stop(true)
  process.exit(0)
}
process.on("SIGINT", stop)
process.on("SIGTERM", stop)
setInterval(() => {}, 60_000)
