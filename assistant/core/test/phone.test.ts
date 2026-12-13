/**
 * The phone approver (src/security/phone, docs/assistant-security.md "The
 * phone approver"): pairing from the QR, the push through (a fake) APNs, a
 * Face ID approval as a Secure Enclave signature (a software key here), and
 * everything that must not approve: another key, a replay, a stale or
 * unsealed body, an unpaired phone, no answer.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { verify } from "node:crypto"
import { Approvals, type ApprovalSettings } from "../src/security/approvals.ts"
import { approvalMessage, boxKey, fromB64url, open, seal, verifyApproval } from "../src/security/phone/crypto.ts"
import { BUNDLE_ID, PhoneApprover, type PhoneState } from "../src/security/phone/index.ts"
import { elevatedCommand, ruleScript } from "../src/security/phone/firewall.ts"
import { apnsTestKey, FakeApns, FakePhone, parseQr, softwareKey } from "../scripts/fake-phone.ts"
import { FakeApp, sleep, testConfig } from "../scripts/fake-app.ts"

// The vectors the iOS app's tests use too (assistant/ios/ApproverTests).
const VEC = {
  secret: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",
  key: "6abaca9158d079c1694d7327d000f849940c5fbc89aa424d42907e462d179410",
  box: "oKGio6SlpqeoqaqroivUVEHUY77JXbSqT3DFr4toDOYeahNzpTj8a6rtq9bCdLIoOzvbLGFCsCY1RgrRHqJVH0obNm0e1hpDcjynRUOyVwPuwAQCUjl2-bWpboBVmOLDOeiVkZ-dQshPBdzC",
  plain: { ts: 1765650000000, n: "AAECAwQFBgcICQoLDA0ODw", rid: "r1", decision: "denied" },
  msg: { core: "c0ffee0123456789", device: "d1d2d3d4d5d6d7d8", rid: "a1b2c3d4e5f6", nonce: "bm9uY2Vub25jZW5vbmNl", expiresAt: 1765650120000, action: "send an email with freemail" },
  msgText: "assistant-approval/v1\nc0ffee0123456789\nd1d2d3d4d5d6d7d8\na1b2c3d4e5f6\nbm9uY2Vub25jZW5vbmNl\n1765650120000\n571b04aeef32b964d9785386db34a302ce8bea06ac6cefdd6c3e464010e64e87",
  pub: "BDqR85X-P18DQ-JILPSvSjpgfe0jIOKt6sb-d3H2p9iSOKY4LOaucws3cusV8ZArDxA2A-qgS37IwUJfgWv3xZ4",
  sig: "MEUCIGPvWI2UjJjA7xc2z_ObDwRwvBkcDZOiAqfXScH7Txp7AiEAytZhoP6SysS9uYliXE8-A6cPJTfCSB5NTMVxLnou9PU",
  /** Sealed by the iOS app's CryptoKit code (op sync, the secret above). */
  swiftBox: "HiP-lbbalq9TOD-cbEAmNMhakMYuLiidOigWH5aUE-qOclc6aV8bROzq6Ek",
}

test("phone crypto: the shared vectors (key, box, approval message, signature)", () => {
  const key = boxKey(fromB64url(VEC.secret))
  assert.equal(key.toString("hex"), VEC.key)
  assert.deepEqual(open(key, "answer", VEC.box), VEC.plain)
  assert.throws(() => open(key, "answer/reply", VEC.box), "the AAD binds the operation")
  assert.throws(() => open(boxKey(Buffer.alloc(32)), "answer", VEC.box), "another secret can't open it")
  assert.deepEqual(open(key, "sync", seal(key, "sync", { ts: 1, n: "x" })), { ts: 1, n: "x" })
  assert.deepEqual(open(key, "sync", VEC.swiftBox), { ts: 1, n: "x" }, "a box the iOS app sealed opens here")
  const msg = approvalMessage(VEC.msg)
  assert.equal(msg.toString("utf8"), VEC.msgText)
  assert.ok(verifyApproval(VEC.pub, msg, VEC.sig))
  assert.ok(!verifyApproval(VEC.pub, approvalMessage({ ...VEC.msg, action: "something else" }), VEC.sig), "the signature covers the action")
  assert.ok(!verifyApproval(VEC.pub, approvalMessage({ ...VEC.msg, nonce: "other" }), VEC.sig), "and the nonce")
  assert.ok(!verifyApproval(softwareKey().publicX963, msg, VEC.sig), "and only his key made it")
})

function setup(over: { timeoutSeconds?: number; apns?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), "assistant-phone-"))
  const states: PhoneState[] = []
  const lines: string[] = []
  const paired: string[] = []
  let apnsOrigin = ""
  const apnsKey = apnsTestKey()
  if (over.apns !== false) {
    mkdirSync(join(home, "apns"))
    writeFileSync(join(home, "apns", "AuthKey_TESTKEY123.p8"), apnsKey.pem)
  }
  const settings: ApprovalSettings = {
    approver: "phone",
    minutes: 30,
    timeoutSeconds: over.timeoutSeconds ?? 20,
    phone: { port: 0, host: "127.0.0.1", apns: { keyId: "TESTKEY123", teamId: "TEAM123456" } },
  }
  const phone = new PhoneApprover({
    file: join(home, "phone.json"),
    apnsDir: join(home, "apns"),
    settings: () => ({ port: 0, ...settings.phone, apns: { ...settings.phone!.apns, origin: apnsOrigin } }),
    name: () => "Vera",
    minutes: () => settings.minutes,
    hooks: { log: (l) => lines.push(l), changed: (s) => states.push(s), paired: (d) => paired.push(d.name), unpairedByPhone: () => lines.push("unpaired by phone") },
  })
  const approvals = new Approvals(() => settings, { log: (l) => lines.push(l), asking: () => {} }, Date.now, { phone })
  return { home, phone, approvals, states, lines, paired, apnsKey, settings, setOrigin: (o: string) => (apnsOrigin = o) }
}

test("phone: pairs from the QR, pushes through APNs without the action, and a signed approval mints the token", async () => {
  const apns = await FakeApns.start()
  const s = setup()
  s.setOrigin(apns.origin)
  try {
    const view = await s.phone.startPairing()
    assert.equal(view.state, "pairing")
    const qr = parseQr((view as any).qr)
    assert.deepEqual(qr.urls, [`http://127.0.0.1:${s.phone.port}`])
    assert.equal(qr.name, "Vera")
    const phone = new FakePhone(qr)
    await phone.pair({ name: "Shawn's iPhone", apnsToken: "cd".repeat(32) })
    assert.deepEqual(s.paired, ["Shawn's iPhone"])
    assert.equal(s.states.at(-1)?.state, "paired")
    assert.equal((await phone.raw("pair", { device: {} })).status, 410, "the pairing code is used up")

    const authorized = s.approvals.authorize("send an email with freemail to Sam", "run_command")
    const push = await apns.next()
    assert.equal(push.path, `/3/device/${"cd".repeat(32)}`)
    assert.equal(push.headers["apns-topic"], BUNDLE_ID)
    assert.equal(push.headers["apns-push-type"], "alert")
    const [h, c, sig] = String(push.headers.authorization).replace(/^bearer /, "").split(".")
    assert.equal(JSON.parse(fromB64url(h).toString()).kid, "TESTKEY123")
    assert.equal(JSON.parse(fromB64url(c).toString()).iss, "TEAM123456")
    assert.ok(verify("sha256", Buffer.from(`${h}.${c}`), { key: s.apnsKey.publicKey, dsaEncoding: "ieee-p1363" }, fromB64url(sig)), "the JWT is signed with his key")
    assert.equal(push.payload.aps.alert.title, "Vera")
    assert.ok(!JSON.stringify(push.payload).includes("Sam"), "what she wants to do never goes through Apple")

    const { pending } = await phone.sync()
    assert.equal(pending.length, 1)
    assert.equal(pending[0].rid, push.payload.rid)
    assert.equal(pending[0].action, "send an email with freemail to Sam")

    // Another key, or a tampered action: refused, and it still waits.
    const bad = await phone.approve(pending[0], softwareKey().privateKey)
    assert.equal(bad.ok, false)
    assert.equal(bad.error, "bad signature")
    const tampered = await phone.approve({ ...pending[0], action: "something harmless" })
    assert.equal(tampered.error, "bad signature")
    assert.equal((await phone.sync()).pending.length, 1)

    // A replayed body, a stale one, one sealed with another secret, an unknown phone.
    const n = "bm9uY2Vub25jZW5vbmNlMTIz"
    assert.equal((await phone.raw("sync", {}, { n })).status, 200)
    assert.equal((await phone.raw("sync", {}, { n })).status, 409, "a replay is refused")
    assert.equal((await phone.raw("sync", {}, { ts: Date.now() - 10 * 60_000 })).status, 409, "a stale body is refused")
    assert.equal((await phone.raw("sync", {}, { secret: Buffer.alloc(32, 7) })).status, 400)
    assert.equal((await phone.raw("sync", {}, { id: "0000000000000000" })).status, 410)

    const ok = await phone.approve(pending[0])
    assert.equal(ok.ok, true)
    assert.equal(ok.decision, "approved")
    assert.ok(ok.until > Date.now() + 29 * 60_000)
    assert.deepEqual(await authorized, { ok: true, how: "approved" })
    assert.ok(s.approvals.fresh, "the approval lasts its minutes")
    assert.equal((await phone.approve(pending[0])).error, "expired", "an answer can't be used twice")
    const { history } = await phone.sync()
    assert.equal(history[0].decision, "approved")
    assert.equal(history[0].action, "send an email with freemail to Sam")
  } finally {
    s.phone.close()
    apns.close()
  }
})

test("phone: a denial cancels, no answer times out, and an unpaired phone can't approve anything", async () => {
  const apns = await FakeApns.start()
  const s = setup({ timeoutSeconds: 5 })
  s.setOrigin(apns.origin)
  try {
    const phone = FakePhone.fromQr((await s.phone.startPairing() as any).qr)
    await phone.pair()

    const denied = s.approvals.authorize("use the computer", "ask_codex")
    await apns.next()
    const [p] = (await phone.sync()).pending
    assert.equal((await phone.deny(p)).decision, "denied")
    assert.equal((await denied).ok, false)
    assert.equal(((await denied) as any).why, "denied")

    const timedOut = await s.approvals.authorize("send to a T3 thread on gamerbox", "t3_send")
    assert.equal((timedOut as any).why, "timeout")
    const { history } = await phone.sync()
    assert.deepEqual(history.map((h) => h.decision), ["timeout", "denied"])
    assert.equal((await phone.sync()).pending.length, 0, "a timed-out request is gone")

    // A push Apple refuses: logged, and the request still waits for the app.
    apns.status = 400
    const waiting = s.approvals.authorize("check mail", "mailbox/list")
    await apns.next()
    await sleep(100)
    assert.ok(s.lines.some((l) => /APNs refused the push .*400 BadDeviceToken/.test(l)), s.lines.join("\n"))
    const [w] = (await phone.sync()).pending
    await phone.approve(w)
    assert.equal((await waiting).ok, true)
    s.approvals.revoke("test")

    // The app unpairs: it's gone, and sensitive actions are refused at once.
    assert.equal((await phone.unpair()).status, 200)
    assert.ok(s.lines.includes("unpaired by phone"))
    await assert.rejects(phone.raw("sync", {}), "the port closes with nothing paired")
    const refused = await s.approvals.authorize("check mail", "mailbox/list")
    assert.equal((refused as any).why, "unavailable")
    assert.match((refused as any).message, /no phone is paired/)
  } finally {
    s.phone.close()
    apns.close()
  }
})

test("phone: without an APNs key the request still waits for the app, and the log says why", async () => {
  const s = setup({ apns: false })
  try {
    const phone = FakePhone.fromQr((await s.phone.startPairing() as any).qr)
    await phone.pair()
    const authorized = s.approvals.authorize("check mail", "mailbox/list")
    await sleep(100)
    assert.ok(s.lines.some((l) => l.includes("no APNs key set up")))
    const [p] = (await phone.sync()).pending
    await phone.approve(p)
    assert.equal((await authorized).ok, true)
  } finally {
    s.phone.close()
  }
})

test("Settings › Phone: Pair shows a QR, pairing sets the approver to phone, and a sensitive call waits for his phone", async () => {
  const apns = await FakeApns.start()
  const script = [{ match: "check my mail", steps: [{ tool: "run_command", args: { argv: ["freemail", "list"] } }, { tool: "speak", args: { text: "Checked." } }] }]
  const app = await FakeApp.start({
    config: testConfig({ security: { approval: { approver: "none", phone: { port: 0, host: "127.0.0.1", apns: { keyId: "TESTKEY123", teamId: "TEAM123456", origin: apns.origin } } } } }),
    script,
  })
  try {
    mkdirSync(join(app.home, "apns"))
    writeFileSync(join(app.home, "apns", "AuthKey_TESTKEY123.p8"), apnsTestKey().pem)
    app.send({ type: "ready", mic: "m" })
    await app.waitFor((c) => c.cmd === "phone" && c.state === "unpaired", 5000)
    let m = app.mark
    app.send({ type: "ui", action: "phone_pair" })
    const pairing = await app.waitFor((c) => c.cmd === "phone" && c.state === "pairing", 5000, m)
    const phone = FakePhone.fromQr((pairing as any).qr)
    await phone.pair({ name: "Shawn's iPhone" })
    await app.waitFor((c) => c.cmd === "phone" && c.state === "paired" && c.device === "Shawn's iPhone" && c.push === true, 5000, m)
    assert.match(app.stderr, /approver is now phone/)

    m = app.mark
    await app.say("Hey Vera, check my mail.")
    await app.waitFor((c) => c.cmd === "speak" && c.text === "Approve it on your phone.", 8000, m)
    const push = await apns.next()
    const [p] = (await phone.sync()).pending
    assert.equal(p.rid, push.payload.rid)
    assert.match(p.action, /freemail list/)
    assert.equal((await phone.approve(p)).ok, true)
    await app.waitFor((c) => c.cmd === "speak" && c.text === "Checked.", 8000, m)
    assert.match(app.stderr, /approval: \w+ approved/)

    // Unpair at the PC: the phone is forgotten and his voice is enough again.
    m = app.mark
    app.send({ type: "ui", action: "phone_unpair" })
    await app.waitFor((c) => c.cmd === "phone" && c.state === "unpaired", 5000, m)
    await assert.rejects(phone.raw("sync", {}), "the port is closed")
    // Pairing again: the old phone's id is unknown there.
    app.send({ type: "ui", action: "phone_pair" })
    const again = await app.waitFor((c) => c.cmd === "phone" && c.state === "pairing", 5000, m)
    const stale = new FakePhone(parseQr((again as any).qr))
    stale.deviceId = phone.deviceId
    assert.equal((await stale.raw("sync", {})).status, 410)
  } finally {
    await app.stop()
    apns.close()
  }
})

test("the firewall rule covers every network profile, but only the local subnet and Tailscale", () => {
  const script = ruleScript(7317)
  assert.match(script, /New-NetFirewallRule -DisplayName 'Assistant phone approver \(TCP 7317, local\)' -Direction Inbound -Action Allow -Protocol TCP -LocalPort 7317 -Profile Any -RemoteAddress LocalSubnet,100\.64\.0\.0\/10/)
  assert.doesNotMatch(script, /RemoteAddress Any/)
  // The first, private-only rule is replaced in the same UAC prompt.
  assert.match(script, /Remove-NetFirewallRule -DisplayName 'Assistant phone approver \(TCP 7317\)'/)
  assert.throws(() => ruleScript(0))
  // One elevated, hidden PowerShell runs it, with no quoting to break.
  const cmd = elevatedCommand(script)
  assert.match(cmd, /-Verb RunAs -WindowStyle Hidden -Wait/)
  const encoded = /'-EncodedCommand','([A-Za-z0-9+/=]+)'/.exec(cmd)?.[1] ?? ""
  assert.equal(Buffer.from(encoded, "base64").toString("utf16le"), script)
})
