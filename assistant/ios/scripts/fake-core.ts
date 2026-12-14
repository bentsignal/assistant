/**
 * A stand-in for Core's phone side, for trying the iPhone app in the
 * simulator without Shawn's PC: Core's own phone approver
 * (assistant/core/src/security/phone/) on 127.0.0.1, with a throwaway home,
 * no APNs key, and a loopback control port.
 *
 *   node --experimental-transform-types assistant/ios/scripts/fake-core.ts [--port 7317] [--control 7399]
 *
 * It prints the pairing link (open it in the simulator) and keeps a QR
 * showing. `--home <dir>` keeps the pairing across runs. Then, on the
 * control port:
 *
 *   curl -X POST localhost:7399/ask -d 'send an email with freemail to Sam'
 *   curl localhost:7399/state
 *
 * Calls (docs/assistant-call.md) come in on the phone port too
 * (scripts/fake-call.ts): her side is silence; drive it with
 *
 *   curl -X POST localhost:7399/call/state -d speaking   # her state
 *   curl -X POST localhost:7399/call/flush                # she was interrupted
 *   curl -X POST localhost:7399/call/drop                 # the network drops (the phone resumes)
 *   curl -X POST localhost:7399/call/end -d bye           # she hangs up
 */
import { mkdirSync, mkdtempSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { Approvals, type ApprovalSettings } from "../../core/src/security/approvals.ts"
import { PhoneApprover } from "../../core/src/security/phone/index.ts"
import { FakeCalls } from "./fake-call.ts"

const { values } = parseArgs({ options: { port: { type: "string", default: "7317" }, control: { type: "string", default: "7399" }, name: { type: "string", default: "Vera" }, home: { type: "string" } } })
const home = values.home ?? mkdtempSync(join(tmpdir(), "assistant-fake-core-"))
mkdirSync(home, { recursive: true })
const log = (line: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${line}`)

const settings: ApprovalSettings = {
  approver: "phone",
  minutes: 1,
  timeoutSeconds: 120,
  phone: { port: Number(values.port), host: "127.0.0.1" },
}
const phone = new PhoneApprover({
  file: join(home, "phone.json"),
  apnsDir: join(home, "apns"),
  settings: () => ({ port: Number(values.port), ...settings.phone }),
  name: () => values.name!,
  minutes: () => settings.minutes,
  hooks: { log, changed: () => {}, paired: (d) => log(`paired: ${d.name} (${d.apnsEnv})`), unpairedByPhone: () => log("the app unpaired") },
})
const calls = new FakeCalls(() => (phone as any).store.core, () => phone.device, values.name!, log)
const approvals = new Approvals(() => settings, { log, asking: (r) => log(`asking: ${r.action}`) }, Date.now, { phone })

async function showQr() {
  await phone.startPairing()
  calls.attach((phone as any).server)
  log(`pairing link:\n${phone.qr()}`)
}

createServer(async (req, res) => {
  const body = await new Promise<string>((ok) => {
    let b = ""
    req.on("data", (c) => (b += c))
    req.on("end", () => ok(b))
  })
  const reply = (code: number, v: unknown) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(v, null, 2) + "\n")
  if (req.url === "/ask" && req.method === "POST") {
    const action = body.trim() || "send an email with freemail"
    approvals.authorize(action, "run_command").then((a) => log(`decided: ${action}: ${JSON.stringify(a)}`))
    return reply(202, { asked: action })
  }
  if (req.url === "/pair" && req.method === "POST") {
    await showQr()
    return reply(200, { qr: phone.qr() })
  }
  const call = /^\/call\/(state|flush|drop|end)$/.exec(req.url ?? "")
  if (call && req.method === "POST") {
    const ok =
      call[1] === "drop" ? calls.drop()
      : call[1] === "state" ? calls.control("state", { state: body.trim() || "speaking" })
      : call[1] === "end" ? calls.control("end", { reason: body.trim() || "bye" })
      : calls.control("flush")
    return reply(ok ? 200 : 409, { ok, call: calls.call?.id ?? null })
  }
  if (req.url === "/state") return reply(200, { view: phone.view(), qr: phone.qr(), history: phone.history })
  reply(404, { error: "POST /ask, POST /pair, GET /state, POST /call/{state,flush,drop,end}" })
}).listen(Number(values.control), "127.0.0.1", () => log(`control on http://127.0.0.1:${values.control}`))

await showQr()
