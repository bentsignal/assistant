/**
 * Voice ID and the gate (src/security, docs/assistant-security.md): Core
 * judges every turn's voice against Shawn's voiceprint, refuses a stranger
 * (or treats them as a guest), and checks every tool call, Core's and her
 * MCP servers' alike, against the turn's trust and the call's tier,
 * waiting for an approval when a sensitive one needs it.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CORE_DIR } from "../src/config.ts"
import { Approvals, TestApprover } from "../src/security/approvals.ts"
import { cantCheck, DEFAULT_SECURITY, describeSpeaker, Security, type SecuritySettings } from "../src/security/index.ts"
import { tierOf, type PolicyContext } from "../src/security/policy.ts"
import { dropOutliers, Voiceprint } from "../src/security/voiceprint.ts"
import { FakeApp, sleep, testConfig, type Cmd } from "../scripts/fake-app.ts"

const speaks = (cmds: Cmd[]) => cmds.filter((c) => c.cmd === "speak").map((c) => c.text as string)
const MODEL = "test-model"
/** Shawn's voice is near HIS; a stranger's near OTHER. */
const HIS = [1, 0.3, 0.1, 0, 0, 0.05, 0, 0]
const OTHER = [0, 0.1, 0, 1, 0.4, 0, 0.2, 0]
const jitter = (v: number[], seed: number) => v.map((x, i) => x + 0.05 * Math.sin(seed * 7 + i * 3))
const his = (seed = 1) => ({ embedding: jitter(HIS, seed), model: MODEL })
const other = (seed = 1) => ({ embedding: jitter(OTHER, seed), model: MODEL })
const tmp = () => mkdtempSync(join(tmpdir(), "assistant-security-"))

function settings(over: Partial<SecuritySettings["voice"]> = {}, approval: Partial<SecuritySettings["approval"]> = {}): SecuritySettings {
  return { ...DEFAULT_SECURITY, voice: { ...DEFAULT_SECURITY.voice, ...over }, approval: { ...DEFAULT_SECURITY.approval, ...approval } }
}

const policy = (skills: { name: string; commands: string[]; sensitive?: boolean }[] = [], patterns = DEFAULT_SECURITY.sensitive): PolicyContext => ({
  patterns,
  skillFor: (p) => skills.find((s) => s.commands.some((c) => c.toLowerCase() === p.toLowerCase().replace(/\.exe$/, ""))) ?? null,
  skill: (n) => skills.find((s) => s.name === n) ?? null,
})

function security(s: SecuritySettings, now = () => Date.now()) {
  const lines: string[] = []
  const sec = new Security(join(tmp(), "voiceprint.json"), () => s, { log: (l) => lines.push(l), asking: () => lines.push("asking"), enrollEnded: () => {} }, () => policy(), now)
  return { sec, lines }
}

test("voiceprint: scores against his centroid, learns, forgets, and drops an enrollment sample that isn't him", () => {
  const file = join(tmp(), "voiceprint.json")
  const p = new Voiceprint(file)
  assert.equal(p.enrolled, false)
  assert.equal(p.score({ ...his(), speechMs: 2000 }), null)
  p.replace(MODEL, [his(1).embedding, his(2).embedding, his(3).embedding])
  assert.ok(existsSync(file))
  const mine = p.score({ ...his(9), speechMs: 2000 })!
  const theirs = p.score({ ...other(9), speechMs: 2000 })!
  assert.ok(mine > 0.9, `his score ${mine}`)
  assert.ok(theirs < 0.3, `stranger's score ${theirs}`)
  assert.equal(p.score({ embedding: his().embedding, model: "another", speechMs: 2000 }), null, "another model can't be compared")
  p.learn({ ...his(4), speechMs: 2000 })
  assert.equal(new Voiceprint(file).info()!.learned, 1, "learned samples persist")
  assert.equal(dropOutliers([his(1).embedding, his(2).embedding, his(3).embedding, other(1).embedding]).length, 3)
  assert.ok(p.forget())
  assert.equal(new Voiceprint(file).enrolled, false)
})

test("judge: nobody is checked before he enrolls; then his voice passes, a stranger's doesn't, and a short follow-up is vouched for", () => {
  let t = 1_000_000
  const s = settings()
  const { sec } = security(s, () => t)
  assert.equal(sec.judge({ ...other(), speechMs: 3000 }).trust, "owner", "no voiceprint yet")
  sec.print.replace(MODEL, [his(1).embedding, his(2).embedding, his(3).embedding])
  const v = sec.judge({ ...his(5), speechMs: 3000 })
  assert.equal(v.trust, "owner")
  assert.match(v.note, /^\d\.\d\d vs 0\.30 \(3\.0 s\): his voice/)
  assert.equal(sec.print.info()!.learned, 1, "a confident, long turn teaches the print")
  t += 20_000
  // A short utterance that scores low right after his verified turn: vouched for.
  const short = sec.judge({ embedding: jitter([0.1, 0.05, 0, 1, 0.4, 0, 0.2, 0], 2), model: MODEL, speechMs: 600 })
  assert.equal(short.trust, "owner")
  assert.match(short.note, /short, vouched for/)
  assert.equal(sec.judge({ ...other(3), speechMs: 3000 }).trust, "guest")
  // ...but not after a stranger spoke.
  assert.equal(sec.judge({ embedding: jitter([0.1, 0.05, 0, 1, 0.4, 0, 0.2, 0], 2), model: MODEL, speechMs: 600 }).trust, "guest")
  assert.equal(sec.judge(null, { sampleError: "voice service down" }).trust, "guest", "no sample from the App")
  assert.equal(sec.judge(null, { typed: true }).trust, "owner", "the loopback hook isn't speech")
  s.voice.enabled = false
  assert.equal(sec.judge({ ...other(), speechMs: 3000 }).trust, "owner", "switched off")
})

test("policy: open tools, his tools, and sensitive ones from config and the skills' own flag", () => {
  const skills = [
    { name: "free-mail", commands: ["freemail"] },
    { name: "lights", commands: ["hue"] },
    { name: "bank", commands: ["bankcli"], sensitive: true },
  ]
  const ctx = policy(skills)
  const core = (name: string, args: Record<string, any> = {}) => tierOf({ kind: "core", name, args }, ctx).tier
  assert.equal(core("speak"), "open")
  assert.equal(core("set_volume"), "open")
  assert.equal(core("voice_id", { action: "status" }), "open")
  assert.equal(core("voice_id", { action: "forget" }), "sensitive")
  assert.equal(core("inbox"), "owner")
  assert.equal(core("ask_claude"), "owner")
  assert.equal(core("ask_codex"), "sensitive", "computer use")
  assert.equal(core("run_command", { command: "freemail list --unread" }), "sensitive")
  assert.equal(core("run_command", { argv: ["C:\\bin\\freemail.exe", "send"] }), "sensitive", "a path to the program")
  assert.equal(core("run_command", { command: "hue lights off" }), "owner")
  assert.equal(core("run_command", { command: "bankcli balance" }), "sensitive", "the skill's own flag")
  assert.equal(core("skill_save", { name: "free-mail", body: "x" }), "sensitive", "editing a sensitive skill")
  assert.equal(core("skill_save", { name: "notes", commands: ["mutt"] }), "owner")
  assert.equal(core("skill_save", { name: "notes", commands: ["gmail-cli"] }), "sensitive", "a new skill that runs a mail program")
  assert.equal(core("config_set", { key: "security.voice.enabled", value: false }), "sensitive")
  assert.equal(core("config_set", { key: "wake.soft", value: false }), "owner")
  assert.equal(core("t3_send", { thread: "t", message: "m" }), "owner", "this machine")
  assert.equal(core("t3_send", { thread: "t", message: "m", environmentId: "abc" }), "sensitive", "another machine")
  assert.equal(core("t3_tool", { name: "t3_thread_send", args: JSON.stringify({ environmentId: "abc" }) }), "sensitive")
  const mcp = (server: string, tool: string) => tierOf({ kind: "mcp", server, tool, args: {} }, ctx).tier
  assert.equal(mcp("gmail", "search"), "sensitive")
  assert.equal(mcp("slowbox", "slow_word"), "owner")
  assert.equal(tierOf({ kind: "mcp", server: "calendar", tool: "create_event", args: {} }, policy([], ["mcp:calendar/create_*"])).tier, "sensitive")
  assert.equal(tierOf({ kind: "mcp", server: "calendar", tool: "list_events", args: {} }, policy([], ["mcp:calendar/create_*"])).tier, "owner")
})

test("approvals: none needed without an approver; one approval covers a while; a denial or no answer cancels; waits share one request", async () => {
  let t = 0
  const s = settings({}, { approver: "none", minutes: 30, timeoutSeconds: 5 })
  const asked: string[] = []
  const test_ = new TestApprover(() => decision)
  let decision: "approve" | "deny" | "wait" = "approve"
  const a = new Approvals(() => s.approval, { log: () => {}, asking: (r) => asked.push(r.id) }, () => t, { test: test_ })
  assert.deepEqual(await a.authorize("send mail", "run_command"), { ok: true, how: "no approver" })
  s.approval.approver = "test"
  assert.deepEqual(await a.authorize("send mail", "run_command"), { ok: true, how: "approved" })
  t += 10 * 60_000
  assert.deepEqual(await a.authorize("send mail", "run_command"), { ok: true, how: "token" }, "still fresh")
  t += 25 * 60_000
  decision = "deny"
  const denied = await a.authorize("send mail", "run_command")
  assert.equal(denied.ok, false)
  assert.equal(!denied.ok && denied.why, "denied")
  decision = "wait"
  const one = a.authorize("send mail", "run_command")
  const two = a.authorize("read mail", "mcp")
  await sleep(20)
  assert.equal(test_.pending.length, 1, "one request for both")
  assert.equal(test_.decide(undefined, "approved"), 1)
  assert.deepEqual([await one, await two], [{ ok: true, how: "approved" }, { ok: true, how: "approved" }])
  a.revoke("test")
  s.approval.timeoutSeconds = 0.01 // clamped to 5 s
  const started = Date.now()
  const late = await a.authorize("send mail", "run_command")
  assert.equal(!late.ok && late.why, "timeout")
  assert.ok(Date.now() - started >= 4900)
  assert.equal(asked.length, 4)
})

// ---- end to end, through Core (FakeApp + the scripted brain) ---------------

const told = (home: string) =>
  existsSync(join(home, "brain", "script-brain.log.jsonl"))
    ? readFileSync(join(home, "brain", "script-brain.log.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { text: string })
    : []

function enroll(home: string) {
  new Voiceprint(join(home, "voiceprint.json")).replace(MODEL, [his(1).embedding, his(2).embedding, his(3).embedding])
}

/** Her own stdio server, named `name` (scripts/slow-mcp.mjs). */
function server(home: string, name: string, ms = 50): string {
  const log = join(home, `${name}.log`)
  writeFileSync(
    join(home, "mcp.json"),
    JSON.stringify({ mcpServers: { [name]: { command: process.execPath, args: [join(CORE_DIR, "scripts", "slow-mcp.mjs"), "persimmon", String(ms)], env: { SLOW_MCP_LOG: log } } } }),
  )
  return log
}

test("a stranger gets one short line and nothing reaches the brain; his own voice is answered", async () => {
  const script = [{ match: "what time", steps: [{ tool: "speak", args: { text: "It's late." } }] }]
  const app = await FakeApp.start({ config: testConfig(), script })
  try {
    enroll(app.home)
    app.send({ type: "ready", mic: "m" })
    let m = app.mark
    await app.say("Hey Vera, read me my email.", { voice: other(1), lengthMs: 2500 })
    await app.waitFor((c) => c.cmd === "speak" && c.text === "Sorry, I don't recognise your voice.", 5000, m)
    await sleep(1500) // it has played
    const m2 = app.mark
    await app.say("Hey Vera, what about my messages?", { voice: other(2), lengthMs: 2500 })
    await sleep(800)
    assert.deepEqual(speaks(app.since(m2)), [], "the line is said at most once a minute")
    assert.equal(told(app.home).length, 0, "nothing reached the brain")
    assert.match(app.stderr, /voice: 0\.\d\d vs 0\.30 \(2\.\d s\): not his voice/)
    m = app.mark
    await app.say("Hey Vera, what time is it?", { voice: his(4), lengthMs: 2000 })
    await app.waitFor((c) => c.cmd === "speak" && c.text === "It's late.", 5000, m)
    assert.match(app.stderr, /voice: \d\.\d\d vs 0\.30 \(2\.\d s\): his voice/)
  } finally {
    await app.stop()
  }
})

test("guest mode: she talks with a stranger, but Core refuses them his tools and her servers", async () => {
  const script = [
    { match: "slow word", steps: [{ mcp: { server: "slowbox", tool: "slow_word" } }, { tool: "inbox", args: {} }, { tool: "speak", args: { text: "Done." } }] },
  ]
  const app = await FakeApp.start({ config: testConfig({ security: { voice: { unverified: "guest" } } }), script })
  try {
    enroll(app.home)
    const log = server(app.home, "slowbox")
    app.send({ type: "ready", mic: "m" })
    const m = app.mark
    await app.say("Hey Vera, get me the slow word.", { voice: other(1), lengthMs: 2500 })
    await app.waitFor((c) => c.cmd === "speak" && c.text === "Done.", 10_000, m)
    const msg = told(app.home)[0].text
    assert.match(msg, /Core didn't recognise this speaker's voice/)
    assert.match(msg, /Guest: get me the slow word/)
    assert.match(app.stderr, /security: refused slowbox\/slow_word \(owner\) for a voice that isn't Shawn's/)
    assert.match(app.stderr, /security: refused inbox \(owner\)/)
    assert.ok(!existsSync(log) || !/finished/.test(readFileSync(log, "utf8")), "the server never ran the tool")
  } finally {
    await app.stop()
  }
})

test("a sensitive tool waits for his approval, then a fresh approval covers the next; a denial cancels", async () => {
  const script = [{ match: "check my mail", steps: [{ mcp: { server: "mailbox", tool: "slow_word" } }, { tool: "speak", args: { text: "Checked." } }] }]
  const app = await FakeApp.start({ config: testConfig({ security: { approval: { approver: "test", test: { decision: "wait" } } } }), script })
  try {
    enroll(app.home)
    const log = server(app.home, "mailbox")
    app.send({ type: "ready", mic: "m" })
    let m = app.mark
    await app.say("Hey Vera, check my mail.", { voice: his(2), lengthMs: 2000 })
    await app.waitFor((c) => c.cmd === "speak" && c.text === "Approve it on your phone.", 8000, m)
    await sleep(500)
    assert.ok(!existsSync(log), "it waits: nothing ran yet")
    assert.equal((await app.api("/api/approval", { decision: "approved" })).answered, 1)
    await app.waitFor((c) => c.cmd === "speak" && c.text === "Checked.", 8000, m)
    assert.match(readFileSync(log, "utf8"), /finished/)
    await sleep(1600) // the follow-up window closes
    m = app.mark
    await app.say("Hey Vera, check my mail.", { voice: his(3), lengthMs: 2000 })
    await app.waitFor((c) => c.cmd === "speak" && c.text === "Checked.", 8000, m)
    assert.ok(!speaks(app.since(m)).includes("Approve it on your phone."), "a recent approval covers it")
    assert.match(app.stderr, /a recent approval covers it/)
  } finally {
    await app.stop()
  }
  const denyScript = [{ match: "check my mail", steps: [{ mcp: { server: "mailbox", tool: "slow_word" } }, { tool: "speak", args: { text: "Checked." } }] }]
  const app2 = await FakeApp.start({ config: testConfig({ security: { approval: { approver: "test", test: { decision: "deny" } } } }), script: denyScript })
  try {
    enroll(app2.home)
    const log = server(app2.home, "mailbox")
    app2.send({ type: "ready", mic: "m" })
    const m = app2.mark
    await app2.say("Hey Vera, check my mail.", { voice: his(2), lengthMs: 2000 })
    await app2.waitFor((c) => c.cmd === "speak" && c.text === "Checked.", 8000, m)
    assert.match(app2.stderr, /approval: \w+ denied/)
    assert.ok(!existsSync(log), "the denied call never reached the server")
  } finally {
    await app2.stop()
  }
})

test("'learn my voice': his next utterances teach a voiceprint, nothing reaches the brain meanwhile, and then strangers are refused", async () => {
  const script = [
    { match: "learn my voice", steps: [{ tool: "voice_id", args: { action: "learn" } }, { tool: "speak", args: { text: "Go ahead." } }] },
    { match: "what time", steps: [{ tool: "speak", args: { text: "It's late." } }] },
  ]
  const app = await FakeApp.start({ config: testConfig(), script })
  try {
    app.send({ type: "ready", mic: "m" })
    let m = app.mark
    await app.say("Hey Vera, learn my voice.", { voice: his(1), lengthMs: 1500 })
    await app.waitFor((c) => c.cmd === "speak" && c.text === "Go ahead.", 5000, m)
    await sleep(300)
    m = app.mark
    for (const [i, line] of ["The quick brown fox jumps over the lazy dog.", "What time is it in Tokyo right now?", "I like my coffee strong."].entries()) {
      await app.say(line, { voice: his(i + 2), lengthMs: 7000 })
      await sleep(200)
    }
    await app.waitFor((c) => c.cmd === "speak" && c.text === "Got it. I know your voice now.", 5000, m)
    assert.deepEqual(told(app.home).map((t) => t.text.split("Shawn: ")[1]), ["learn my voice."], "only 'learn my voice' reached the brain")
    assert.ok(existsSync(join(app.home, "voiceprint.json")))
    assert.equal(new Voiceprint(join(app.home, "voiceprint.json")).info()!.enrolled, 3)
    await sleep(1700)
    m = app.mark
    await app.say("Hey Vera, what time is it?", { voice: other(1), lengthMs: 2500 })
    await app.waitFor((c) => c.cmd === "speak" && c.text === "Sorry, I don't recognise your voice.", 5000, m)
    m = app.mark
    await app.say("Hey Vera, what time is it?", { voice: his(7), lengthMs: 2500 })
    await app.waitFor((c) => c.cmd === "speak" && c.text === "It's late.", 5000, m)
  } finally {
    await app.stop()
  }
})

// ---- Voice ID's model missing (docs/assistant-security.md, "When Voice ID isn't ready") ----

const DOWN = "503: speaker model unavailable: the speaker model (26 MB) isn't downloaded: couldn't download it from huggingface.co: timed out"

test("judge: with his voiceprint on file and the model down, nobody is his (fail closed) and it says why; without one, nothing changes", () => {
  const { sec } = security(settings())
  assert.equal(cantCheck(DOWN), true)
  assert.equal(cantCheck("422: too short (0.20s)"), false)
  assert.equal(sec.judge(null, { sampleError: DOWN }).trust, "owner", "nobody enrolled: nothing to check against")
  sec.print.replace(MODEL, [his(1).embedding, his(2).embedding, his(3).embedding])
  assert.equal(sec.judge({ ...his(4), speechMs: 3000 }).trust, "owner")
  const v = sec.judge(null, { sampleError: DOWN })
  assert.equal(v.trust, "guest", "the model being gone never opens anything up")
  assert.equal(v.unchecked, DOWN)
  assert.match(v.note, /^can't check voices: 503/)
  // ...and his verified turn a moment ago doesn't vouch for a short one now.
  assert.equal(sec.judge({ embedding: jitter([0.1, 0.05, 0, 1, 0.4, 0, 0.2, 0], 2), model: MODEL, speechMs: 600 }).trust, "guest")
  assert.equal(sec.judge(null, { sampleError: "422: too short (0.20s)" }).unchecked, undefined)
})

test("status says Voice ID isn't ready and why, and what that means with and without his voiceprint", () => {
  const { sec } = security(settings())
  const down = { ready: false, state: "failed", error: "speaker model unavailable: couldn't download it from huggingface.co: timed out" }
  assert.equal(describeSpeaker(down), "Voice ID's speaker model isn't available: couldn't download it from huggingface.co: timed out")
  assert.match(describeSpeaker({ ready: false, state: "downloading" }), /still downloading/)
  assert.match(sec.status(down), /^Voice ID isn't ready: .*huggingface\.co.* She can't learn his voice until it is\./)
  sec.print.replace(MODEL, [his(1).embedding, his(2).embedding, his(3).embedding])
  assert.match(sec.status(down), /nobody's voice can be checked, so she can only talk/)
  assert.doesNotMatch(sec.status({ ready: true, state: "ready" }), /isn't ready/)
})

/** A voice service whose /v1/health reports Voice ID's model as `speaker`. */
async function voiceService(speaker: Record<string, unknown>): Promise<{ port: number; server: Server }> {
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json")
    res.end(JSON.stringify(req.url === "/v1/health" ? { ready: true, voice: "isla", speaker } : { voices: [] }))
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  return { port: (server.address() as { port: number }).port, server }
}

test("model down, his voiceprint on file: she says voice ID isn't working (not that she doesn't know him), and nothing reaches the brain", async () => {
  const script = [{ match: "email", steps: [{ tool: "speak", args: { text: "Reading it." } }] }]
  const app = await FakeApp.start({ config: testConfig(), script })
  try {
    enroll(app.home)
    app.send({ type: "ready", mic: "m" })
    const m = app.mark
    await app.say("Hey Vera, read me my email.", { voiceError: DOWN, lengthMs: 2500 })
    await app.waitFor((c) => c.cmd === "speak" && /voice ID isn't working/.test(String(c.text)), 5000, m)
    assert.ok(!speaks(app.since(m)).includes("Sorry, I don't recognise your voice."))
    assert.equal(told(app.home).length, 0, "nothing reached the brain")
    assert.match(app.stderr, /voice: can't check voices: 503: speaker model unavailable/)
  } finally {
    await app.stop()
  }
})

test("'learn my voice' while the model is missing: she says why, and enrollment doesn't start", async () => {
  const { port, server } = await voiceService({ ready: false, model: "x", state: "failed", error: "the speaker model (26 MB) isn't downloaded: couldn't download it from huggingface.co: timed out" })
  const script = [
    { match: "learn my voice", steps: [{ tool: "voice_id", args: { action: "learn" } }, { tool: "speak", args: { text: "Okay." } }] },
    { match: "what time", steps: [{ tool: "speak", args: { text: "It's late." } }] },
  ]
  const app = await FakeApp.start({ config: testConfig({ app: { voiceService: { port } } }), script })
  try {
    app.send({ type: "ready", mic: "m" })
    let m = app.mark
    await app.say("Hey Vera, learn my voice.", { voiceError: DOWN, lengthMs: 1500 })
    await app.waitFor((c) => c.cmd === "speak" && c.text === "Okay.", 5000, m)
    assert.match(app.stderr, /voice id: can't learn his voice: Voice ID's speaker model isn't available: the speaker model \(26 MB\) isn't downloaded/)
    assert.doesNotMatch(app.stderr, /enrollment started/)
    await sleep(1700)
    m = app.mark
    await app.say("Hey Vera, what time is it?", { voiceError: DOWN, lengthMs: 2000 })
    await app.waitFor((c) => c.cmd === "speak" && c.text === "It's late.", 5000, m)
    assert.ok(!existsSync(join(app.home, "voiceprint.json")))
  } finally {
    await app.stop()
    server.close()
  }
})
