#!/usr/bin/env node
// A real-brain smoke check against the running assistant.exe: the soak test
// uses a scripted brain, so it can't catch a real brain that can't call its
// tools (the rename once shipped with every speak call denied). This posts a
// few utterances to Core's debug hook (POST /api/utterance) and asserts, in
// ~/.assistant/logs/core-*.log, that the brain called the expected tools and
// that a line then finished playing.
//
//   node scripts/assistant-soak/smoke-brain.mjs [--home ~/.assistant] [--timeout 60] [--skip-codex]
//
// --skip-codex leaves out the Codex steps on a machine where Codex isn't signed in.
// --skip-voice leaves out the voice steps where no voice service runs (a Core
// hosted by assistant/core/scripts/smoke-core.ts).
// --skip-t3 leaves out the T3 steps. Those launch a full-access scratch thread
// on Winserve (through Core's own T3 session), have her steer it and settle
// it by voice, and check both in T3. Then she starts a short thread on
// Winserve with t3_start_thread and this machine's environment id; the step
// waits for its watch to chime and land in the inbox, has her send to it
// once it's idle (that must start a turn), waits for that finish too, and
// settles it.
//
// The talk-over step (--skip-skills leaves it out) gives
// her a throwaway skill that naps 5 s through run_command, talks to her while
// it runs, and checks the command still finished and his words went into the
// running turn.
//
// The acknowledgement step asks something that needs a slow tool and checks
// that a line went to the App before the first tool other than speak (Core's
// own "One sec." or hers).
//
// The voice ID step asks whether voice ID is set up (voice_id status).
//
// --phone (against `smoke-core.ts --phone`, whose fake iPhone approves every
// push): the skill step's run_command is sensitive there, so it must wait
// for the phone approver, push, and run once the phone's signed approval
// comes back.
//
// --call (against `smoke-core.ts --call`): a fake iPhone calls her
// (docs/assistant-call.md). On the call, with no wake word, he asks
// something: the brain is told it's a call and her answer comes back as
// audio on the phone. A stranger on the call is ignored (nothing reaches
// the brain), and "you can hang up" ends the call (stop_listening) without
// turning Listening off.
//
// --vera (against `smoke-core.ts --vera`, whose fake Vera bot API stands in
// for his messaging app; docs/assistant-vera.md): he texts her a question
// and her answer comes back as a text in that conversation, with nothing
// said aloud; then he asks her aloud for a background job, and its finish
// is texted to him.
//
// The skill steps teach her a skill by voice (wrapping `hostname`), check she
// runs it on the next turn, then have her remove it.
//
// The MCP steps (--skip-mcp leaves them out) have her add a harmless local
// stdio MCP server by voice (assistant/core/scripts/smoke-mcp.mjs), use its
// tool on the next turn and say what it returned, then remove it.
//
// It talks out loud (it's the real app) and changes things it puts back:
// the voice (restored at the end), the brain (back to Claude), and the
// system prompt (an edit, then its revert). The persona steps ("Hey Alfred",
// "Jarvis") pass only when the line Core sends the App carries that
// persona's voice (`-> app {"cmd":"speak",…,"voice":"alfred"}`).

import { existsSync, openSync, readFileSync, readSync, closeSync, readdirSync, statSync, writeFileSync, rmSync, mkdirSync } from "node:fs"
import { homedir, hostname } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const argv = process.argv.slice(2)
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 ? argv[i + 1] : fallback
}
const HOME = opt("home", process.env.ASSISTANT_HOME || join(homedir(), ".assistant"))
const TIMEOUT_MS = Number(opt("timeout", "60")) * 1000

const readJson = (file, fallback) => {
  try {
    return JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, ""))
  } catch {
    return fallback
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const runtime = readJson(join(HOME, "core-runtime.json"), null)
const port = runtime?.port ?? 7313
const base = `http://127.0.0.1:${port}`
const config = readJson(join(HOME, "config.json"), {})
const NAME = config?.assistant?.name || "Vera"
const startVoice = config?.app?.voice ?? null
const startPrompt = existsSync(join(HOME, "system-prompt.md")) ? readFileSync(join(HOME, "system-prompt.md"), "utf8") : null

function newestLog() {
  const dir = join(HOME, "logs")
  const logs = readdirSync(dir)
    .filter((f) => /^core-.*\.log$/.test(f))
    .map((f) => ({ f: join(dir, f), t: statSync(join(dir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t)
  if (!logs.length) throw new Error(`no core-*.log in ${dir}`)
  return logs[0].f
}

/** A reader of the log from now on (it follows a day change to the newest file). */
function tail() {
  let file = newestLog()
  let offset = statSync(file).size
  let text = ""
  return () => {
    const now = newestLog()
    if (now !== file) {
      file = now
      offset = 0
    }
    const size = statSync(file).size
    if (size > offset) {
      const fd = openSync(file, "r")
      const buf = Buffer.alloc(size - offset)
      readSync(fd, buf, 0, buf.length, offset)
      closeSync(fd)
      offset = size
      text += buf.toString("utf8")
    }
    return text
  }
}

async function post(path, body) {
  const res = await fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS + 30_000),
  })
  return res.json()
}

const FINISHED = /<- app \{"type":"playback".*"state":"finished"/

/**
 * Says `text` and waits until the log shows each tool, a speak, and a
 * finished line after it; with `voice`, the speak sent to the App must
 * carry that voice.
 */
async function step(label, text, tools, voice) {
  const read = tail()
  const started = Date.now()
  const turn = post("/api/utterance", { text, wait: true }).catch((err) => ({ error: err.message }))
  let missing = "the turn"
  while (Date.now() - started < TIMEOUT_MS) {
    await sleep(300)
    const log = read()
    missing = ""
    // Each expected tool somewhere in the turn (the brain may speak first),
    // then a speak whose line finished playing.
    for (const tool of tools) {
      if (!new RegExp(`\\btool (?:${tool})\\b`).test(log)) {
        missing = `tool ${tool}`
        break
      }
    }
    if (!missing) {
      const speakAt = log.search(/\btool speak\b/)
      if (speakAt < 0) missing = "tool speak"
      else if (voice && !new RegExp(`-> app \\{"cmd":"speak"[^\\n]*"voice":"${voice}"`).test(log.slice(speakAt)))
        missing = `a speak in voice ${voice}`
      else if (!FINISHED.test(log.slice(speakAt))) missing = "playback finished"
    }
    if (!missing) {
      await turn // let the turn end before the next one
      console.log(`PASS ${label} (${((Date.now() - started) / 1000).toFixed(1)} s)`)
      return true
    }
  }
  const tools_ = [...read().matchAll(/\btool (\w+)/g)].map((m) => m[1])
  console.log(`FAIL ${label}: no ${missing} within ${TIMEOUT_MS / 1000} s (tools seen: ${tools_.join(", ") || "none"})`)
  await Promise.race([turn, sleep(5000)])
  return false
}

const results = []
try {
  const state = await fetch(`${base}/api/state`, { signal: AbortSignal.timeout(5000) }).then((r) => r.json())
  console.log(`Core on ${base}, brain ${state?.brain ?? "?"}, name ${NAME}, voice ${startVoice ?? "(default)"}`)
} catch (err) {
  console.log(`FAIL Core isn't answering on ${base}: ${err.message}`)
  process.exit(1)
}

results.push(await step("say ready", `Hey ${NAME}, say ready.`, ["speak"]))
const skipVoice = argv.includes("--skip-voice")
if (!skipVoice) results.push(await step("switch to Eli", `Hey ${NAME}, switch to Eli.`, ["set_voice"]))
if (!skipVoice) results.push(await step("own voices again", `Hey ${NAME}, use each persona's own voice again.`, ["set_voice"]))
results.push(await step("Hey Alfred", "Hey Alfred, say hello.", [], "alfred"))
results.push(await step("Jarvis", "Hey Jarvis, say hello.", [], "jarvis"))
// A mishearing of Vera's name still wakes her but keeps whoever answered last.
results.push(await step("Jarvis sticks", "Hey Vara, say ready.", [], "jarvis"))
results.push(await step("asked for Alfred", "Let me talk to Alfred.", [], "alfred"))
if (!argv.includes("--skip-codex")) {
  results.push(await step("use codex", `Hey ${NAME}, use codex.`, ["set_brain"]))
  results.push(await step("codex answers", `Hey ${NAME}, say ready.`, ["speak"]))
  results.push(await step("use claude", `Hey ${NAME}, use claude.`, ["set_brain"]))
}
// Voice ID: she can reach the new tool, and says what's set up.
results.push(await step("voice id status", `Hey ${NAME}, is voice ID set up? Check, don't change anything.`, ["voice_id"]))
results.push(await step("prompt edit", `Hey ${NAME}, remember to keep answers under two sentences.`, ["edit_system_prompt"]))
results.push(await step("prompt revert", `Hey ${NAME}, undo that last change to your prompt.`, ["revert_system_prompt"]))

// Skills: learned by voice, used on the next turn, then forgotten.
{
  const host = hostname().toLowerCase()
  results.push(
    await step(
      "skill learned",
      `Hey ${NAME}, learn a new skill called machine-name: running the hostname command prints this computer's name. Save it so you remember it.`,
      ["skill_save"],
    ),
  )
  const read = tail()
  results.push(await step("skill used", `Hey ${NAME}, what's this computer called?`, ["run_command"]))
  const log = read()
  const ran = new RegExp(`tool run_command -> Exit 0[^\n]*${host}`, "i").test(log)
  console.log(`${ran ? "PASS" : "FAIL"} skill ran hostname and got ${host}`)
  results.push(ran)
  if (argv.includes("--phone")) {
    const approved = /approval: asking phone[\s\S]*phone: push sent[\s\S]*approval: \w+ approved[\s\S]*tool run_command -> Exit 0/.test(log)
    console.log(`${approved ? "PASS" : "FAIL"} the sensitive skill waited for the phone's approval, then ran`)
    results.push(approved)
  }
  results.push(await step("skill forgotten", `Hey ${NAME}, remove your machine-name skill now, no need to confirm.`, ["skill_remove"]))
}

// MCP servers as config: added by voice, used on the next turn, then removed.
if (!argv.includes("--skip-mcp")) {
  // No digits: she says numbers as words.
  const fruits = ["persimmon", "rambutan", "loquat", "kumquat", "tamarind", "quince", "mangosteen", "cherimoya"]
  const word = fruits[Math.floor(Math.random() * fruits.length)]
  const server = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "assistant", "core", "scripts", "smoke-mcp.mjs")
  results.push(
    await step(
      "mcp added",
      `Hey ${NAME}, add an MCP server called smoke-echo. It's a stdio server: the command is ${process.execPath} and its one argument is ${server} ${word}. That's two arguments: the script path, then the word ${word}. Test it, no need to confirm.`,
      ["mcp_add"],
    ),
  )
  const read = tail()
  results.push(await step("mcp used", `Hey ${NAME}, use your smoke-echo server to get the secret word, and tell me what it is.`, ["mcp__smoke-echo__secret_word"]))
  const said = new RegExp(`tool speak [^\\n]*${word}`, "i").test(read())
  console.log(`${said ? "PASS" : "FAIL"} she said the server's word (${word})`)
  results.push(said)
  results.push(await step("mcp removed", `Hey ${NAME}, remove your smoke-echo MCP server now, no need to confirm.`, ["mcp_remove"]))
  const left = readJson(join(HOME, "mcp.json"), {})?.mcpServers ?? {}
  const gone = !Object.keys(left).some((k) => k.toLowerCase() === "smoke-echo")
  console.log(`${gone ? "PASS" : "FAIL"} smoke-echo is out of mcp.json`)
  results.push(gone)
}

// His talking never breaks running work.
if (!argv.includes("--skip-skills")) results.push(...(await talkOverStep()))

/** Talks to her while a 5 s run_command runs: it must finish, and his words come next. */
async function talkOverStep() {
  const dir = join(HOME, "skills")
  mkdirSync(dir, { recursive: true })
  const nap = join(HOME, "smoke-nap.js")
  const skill = join(dir, "smoke-nap.md")
  writeFileSync(nap, "setTimeout(() => console.log('nap-done'), 5000)\n")
  writeFileSync(
    skill,
    `---\nname: smoke-nap\ndescription: A test skill: take a smoke nap.\ncommands: node, ${process.execPath}\n---\nWhen Shawn asks for a smoke nap, call run_command with argv ["${process.execPath.replace(/\\/g, "\\\\")}", "${nap.replace(/\\/g, "\\\\")}"] and wait for it; it prints nap-done after 5 s.\n`,
  )
  const out = []
  try {
    await sleep(1500) // the skill change restarts the brain before the next turn
    const read = tail()
    const first = post("/api/utterance", { text: `Hey ${NAME}, take a smoke nap.`, wait: true }).catch((err) => ({ error: err.message }))
    const running = await waitLog(read, /\btool run_command \{/, TIMEOUT_MS)
    if (!running) {
      console.log("FAIL she ran the nap command")
      return [false]
    }
    await sleep(1500)
    const second = post("/api/utterance", { text: `Hey ${NAME}, and after that say the word kiwi.`, wait: true }).catch((err) => ({ error: err.message }))
    const done = await waitLog(read, /tool run_command -> Exit 0 \(smoke-nap\)\. nap-done/, 20_000)
    console.log(`${done ? "PASS" : "FAIL"} the command finished although he talked over it`)
    out.push(!!done)
    // Claude takes his words into the running turn (08eb9917); she answers both once the command returns.
    const held = await waitLog(read, /his words go into the running turn \(run_command still running\)[^\n]*kiwi/, TIMEOUT_MS)
    console.log(`${held ? "PASS" : "FAIL"} his words went into the running turn`)
    out.push(!!held)
    const answered = await waitLog(read, /tool speak \{[^\n]*[Kk]iwi/, TIMEOUT_MS)
    const deferred = !!answered && !/interrupting the brain|stopping the brain now/.test(read())
    console.log(`${deferred ? "PASS" : "FAIL"} the brain wasn't stopped while the command ran`)
    out.push(deferred)
    await Promise.race([Promise.all([first, second]), sleep(30_000)])
  } finally {
    rmSync(skill, { force: true })
    rmSync(nap, { force: true })
  }
  return out
}

// Talking over a slow tool on her own MCP server never cancels it.
if (!argv.includes("--skip-mcp")) results.push(...(await slowToolStep()))

/**
 * Gives her a local stdio server whose slow_word tool takes 6 s
 * (assistant/core/scripts/slow-mcp.mjs, through mcp.json), has her call it,
 * and talks over her twice while it runs (POST /api/barge, then his words).
 * The tool must finish (never cancelled: no "doesn't want to proceed"), and
 * one answer must carry its word and both of his additions.
 */
async function slowToolStep() {
  const fruits = ["persimmon", "rambutan", "loquat", "kumquat", "tamarind", "quince", "mangosteen", "cherimoya"]
  const word = fruits[Math.floor(Math.random() * fruits.length)]
  const mcpFile = join(HOME, "mcp.json")
  const before = existsSync(mcpFile) ? readFileSync(mcpFile, "utf8") : null
  const slowLog = join(HOME, "slow-mcp.log")
  rmSync(slowLog, { force: true })
  const server = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "assistant", "core", "scripts", "slow-mcp.mjs")
  const file = readJson(mcpFile, {}) ?? {}
  file.mcpServers = { ...(file.mcpServers ?? {}), slowbox: { command: process.execPath, args: [server, word, "6000"], env: { SLOW_MCP_LOG: slowLog } } }
  writeFileSync(mcpFile, JSON.stringify(file, null, 2))
  const out = []
  const check = (ok, what) => {
    console.log(`${ok ? "PASS" : "FAIL"} ${what}`)
    out.push(!!ok)
  }
  try {
    await sleep(1500) // the mcp.json change restarts the brain before the next turn
    const read = tail()
    const first = post("/api/utterance", { text: `Hey ${NAME}, use your slowbox server's slow_word tool to look up the slow word, and tell me what it is.`, wait: true }).catch(
      (err) => ({ error: err.message }),
    )
    const running = await waitLog(read, /brain tool mcp__slowbox__slow_word/, TIMEOUT_MS)
    if (!running) {
      check(false, "she called the slow tool")
      return out
    }
    await sleep(1000)
    await post("/api/barge", {})
    await post("/api/utterance", { text: "and after that, say the word kiwi" })
    await sleep(1500)
    await post("/api/barge", {})
    await post("/api/utterance", { text: "and the word mango too" })
    const finished = await waitLog(() => (existsSync(slowLog) ? readFileSync(slowLog, "utf8") : ""), /finished/, 20_000)
    check(finished && !/cancelled/.test(readFileSync(slowLog, "utf8")), "the slow tool finished, never cancelled, although he talked over it twice")
    const spoken = () => [...read().matchAll(/\btool speak [^\n]*/g)].map((m) => m[0]).join("\n")
    const answered = await waitLog(spoken, new RegExp(`^(?=[\\s\\S]*${word})(?=[\\s\\S]*kiwi)(?=[\\s\\S]*mango)`, "i"), TIMEOUT_MS)
    check(answered, `she answered with the word (${word}), kiwi and mango`)
    await Promise.race([first, sleep(30_000)])
    const log = read()
    check(!/doesn't want to proceed/.test(log), "no tool call was denied or cancelled")
    check(/his words go into the running turn/.test(log) || /still running, so the brain stops once it returns/.test(log), "his words waited for the tool")
  } finally {
    if (before === null) rmSync(mcpFile, { force: true })
    else writeFileSync(mcpFile, before)
    rmSync(slowLog, { force: true })
  }
  return out
}

// No dead air: a line plays before the first slow tool.
if (!argv.includes("--skip-t3")) results.push(await ackStep())

// T3 with full access: steer a full-access thread on Winserve, then settle it.
if (!argv.includes("--skip-t3")) results.push(...(await t3Steps()))
if (!argv.includes("--skip-t3")) results.push(...(await watchSteps()))

/** Something that needs a slow tool: a line must reach the App before that tool runs. */
async function ackStep() {
  const read = tail()
  const ok = await step("answers with a slow tool", `Hey ${NAME}, how many T3 threads are running on this machine right now?`, ["t3_list_threads|t3_tool|t3_environments"])
  const log = read()
  const firstSpeak = log.search(/-> app \{"cmd":"speak"/)
  const firstTool = log.search(/\btool (?!speak\b)\w+ \{/)
  const acked = /acknowledged "[^"]+"/.exec(log)?.[0]
  const before = firstSpeak >= 0 && (firstTool < 0 || firstSpeak < firstTool)
  console.log(`${before ? "PASS" : "FAIL"} a line went out before the first slow tool (${acked ? `Core ${acked}` : "she spoke first herself"})`)
  return ok && before
}

/** Waits (up to `ms`) for the log to match `re`; returns the match or null. */
async function waitLog(read, re, ms) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    const m = re.exec(read())
    if (m) return m
    await sleep(1000)
  }
  return null
}

/**
 * t3_start_thread on Winserve given by environment id, its watch to the
 * finish (chime and inbox), a send to it while idle (a new turn), and a
 * settle.
 */
async function watchSteps() {
  const WINSERVE = "573af78b-3442-4163-8b9b-bc5cb90eefde"
  const out = []
  const title = `Assistant watch smoke ${Date.now().toString(36)}`
  const read = tail()
  out.push(
    await step(
      "start a thread by environment id",
      `Hey ${NAME}, call t3_start_thread with project "No project", environmentId ${WINSERVE}, title "${title}", and this exact brief: Reply with the single word done, and do nothing else.`,
      ["t3_start_thread"],
    ),
  )
  const started = /tool t3_start_thread -> Started thread (\S+) in [^\n]*watching it/.exec(read())
  if (!started) {
    console.log("FAIL t3_start_thread started and watched a thread")
    return [...out, false]
  }
  const threadId = started[1]
  console.log(`PASS t3_start_thread started ${threadId} on Winserve and watches it`)
  out.push(true)
  const esc = threadId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const finished = await waitLog(read, new RegExp(`inbox: T3 [^\\n]* finished \\[${esc}\\][^\\n]*\\n[^\\n]*chime notify`), 240_000)
  console.log(`${finished ? "PASS" : "FAIL"} its finish chimed and landed in the inbox`)
  out.push(!!finished)
  const read2 = tail()
  out.push(
    await step(
      "send to the idle thread",
      `Hey ${NAME}, use t3_send to tell thread ${threadId} on environment ${WINSERVE}: reply with the single word mango.`,
      ["t3_send"],
    ),
  )
  const turned = /tool t3_send -> Started a new turn/.test(read2())
  console.log(`${turned ? "PASS" : "FAIL"} sending to the idle thread started a turn`)
  out.push(turned)
  const again = await waitLog(read2, new RegExp(`inbox: T3 [^\\n]* finished \\[${esc}\\]`), 240_000)
  console.log(`${again ? "PASS" : "FAIL"} that turn's finish was announced too`)
  out.push(!!again)
  try {
    const r = await post("/api/t3-tool", { name: "t3_thread_organize", args: { environmentId: WINSERVE, threadId, action: "settle" } })
    if (r.error) throw new Error(r.error)
    console.log(`PASS settled ${threadId}`)
    out.push(true)
  } catch (err) {
    console.log(`FAIL settling ${threadId}: ${err.message}`)
    out.push(false)
  }
  return out
}


/** Launches a full-access scratch thread on Winserve, has her steer it and settle it by voice, and checks both. */
async function t3Steps() {
  const WINSERVE = "573af78b-3442-4163-8b9b-bc5cb90eefde"
  const out = []
  const title = `Assistant smoke ${Date.now().toString(36)}`
  const call = async (name, args) => {
    const r = await post("/api/t3-tool", { name, args })
    if (r.error) throw new Error(r.error)
    return r.result
  }
  let threadId
  try {
    const launched = await call("t3_thread_launch", {
      environmentId: WINSERVE,
      scratch: true,
      title,
      runtimeMode: "full-access",
      modelSelection: { provider: "claudeAgent", instanceId: "claudeAgent", model: "claude-sonnet-5-5", options: [{ id: "effort", value: "low" }] },
      message:
        "This is a test from Shawn's voice assistant. Run the shell command: powershell -NoProfile -Command Start-Sleep -Seconds 45 . Then reply with one word: done. Messages may arrive while you wait; follow them too.",
    })
    threadId = launched.threadId ?? launched.thread?.threadId
    if (!threadId) throw new Error(`no thread id: ${JSON.stringify(launched).slice(0, 300)}`)
    console.log(`PASS launched full-access thread "${title}" (${threadId})`)
    out.push(true)
  } catch (err) {
    console.log(`FAIL launching a full-access thread on Winserve: ${err.message}`)
    return [false]
  }
  await sleep(8000) // let its turn start
  const read = tail()
  out.push(
    await step(
      "steer the thread",
      `Hey ${NAME}, tell my "${title}" thread on Winserve to also say the word pineapple when it's done.`,
      ["t3_send|t3_tool|send_feedback"],
    ),
  )
  const steered = /tool (?:t3_send|t3_tool) -> [^\n]*(?:Steered|"steered")/.test(read())
  console.log(`${steered ? "PASS" : "FAIL"} the message steered the running turn (not queued or refused)`)
  out.push(steered)
  // T3 settles only a thread that isn't mid-turn: wait for its run (the sleep, then "done").
  for (let i = 0; i < 40; i++) {
    const list = await call("t3_thread_list", { environmentId: WINSERVE, allProjects: true, titleContains: title, limit: 5 }).catch(() => null)
    const row = list?.threads?.find((t) => t.threadId === threadId)
    if (row && !/^(preparing|queued|starting|running)$/.test(row.status ?? "")) break
    await sleep(3000)
  }
  out.push(await step("settle the thread", `Hey ${NAME}, settle the "${title}" thread on Winserve.`, ["t3_tool"]))
  try {
    const list = await call("t3_thread_list", { environmentId: WINSERVE, allProjects: true, settled: true, titleContains: title, limit: 5 })
    const settled = JSON.stringify(list).includes(threadId)
    console.log(`${settled ? "PASS" : "FAIL"} the thread is settled in T3`)
    out.push(settled)
    const shown = await call("t3_thread_read", { environmentId: WINSERVE, threadId, limit: 8 })
    const got = /pineapple/i.test(JSON.stringify(shown))
    console.log(`${got ? "PASS" : "FAIL"} the thread got the steered message`)
    out.push(got)
  } catch (err) {
    console.log(`FAIL checking the thread: ${err.message}`)
    out.push(false)
  }
  return out
}

if (argv.includes("--call")) results.push(...(await callSteps()))
if (argv.includes("--vera")) results.push(...(await veraSteps()))

/** Texting with her through the fake Vera bot API that smoke-core.ts --vera hosts. */
async function veraSteps() {
  const out = []
  const ctl = readJson(join(HOME, "smoke-vera.json"), null)
  if (!ctl?.url) {
    console.log("FAIL --vera needs smoke-core.ts --vera (no smoke-vera.json)")
    return [false]
  }
  const api = async (path, body) => {
    const res = await fetch(ctl.url + path, { method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10_000) })
    return res.json()
  }
  const waitSent = async (what, pred) => {
    const t0 = Date.now()
    while (Date.now() - t0 < TIMEOUT_MS) {
      const { sent } = await api("/_control/sent")
      const m = sent.find(pred)
      if (m) return m
      await sleep(500)
    }
    console.log(`FAIL ${what}: not within ${TIMEOUT_MS / 1000} s`)
    return null
  }
  try {
    for (let i = 0; i < 20 && (await fetch(`${base}/api/state`).then((r) => r.json())).vera?.state !== "listening"; i++) await sleep(500)
    // He texts a question: the brain is told it's a text, and her answer is a text, not a line.
    let read = tail()
    const asked = await api("/_control/deliver", { body: "What's two plus three? Just the number." })
    const reply = await waitSent("her text reply", (m) => m.conversationId === asked.message.conversationId && /\b(5|five)\b/i.test(m.body))
    const log = read()
    const quiet = !/-> app \{"cmd":"speak"/.test(log)
    const told = /A text message from Shawn on Vera/.test(log)
    const ok = !!reply && quiet && told
    console.log(`${ok ? "PASS" : "FAIL"} a text was answered by text${reply ? ` ("${reply.body}")` : ""}${quiet ? "" : "; but she spoke aloud"}${told ? "" : "; and the brain wasn't told it was a text"}`)
    out.push(ok)

    // A background job he asks for aloud: its finish chimes and is texted to him.
    const before = (await api("/_control/sent")).sent.length
    read = tail()
    await post("/api/utterance", { text: `Hey ${NAME}, ask claude in the background to count to three. Don't wait for it.`, wait: true })
    const texted = await waitSent("the finished job's text", (m) => /job \S+ finished/.test(m.body) && m.sentAt && m.body)
    const sentAfter = (await api("/_control/sent")).sent.length
    const jobOk = !!texted && /\btool ask_claude\b/.test(read()) && sentAfter > before
    console.log(`${jobOk ? "PASS" : "FAIL"} a finished background job was texted${texted ? ` ("${texted.body.slice(0, 80)}")` : ""}`)
    out.push(jobOk)
  } catch (err) {
    console.log(`FAIL texting: ${err.message}`)
    out.push(false)
  }
  return out
}

/** A call from the fake iPhone that smoke-core.ts --call hosts. */
async function callSteps() {
  const out = []
  const ctl = readJson(join(HOME, "smoke-call.json"), null)
  if (!ctl?.url) {
    console.log("FAIL --call needs smoke-core.ts --call (no smoke-call.json)")
    return [false]
  }
  const api = async (path, body) => {
    const res = await fetch(ctl.url + path, { method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(TIMEOUT_MS) })
    return res.json()
  }
  const wait = async (what, pred) => {
    const t0 = Date.now()
    while (Date.now() - t0 < TIMEOUT_MS) {
      const got = await pred()
      if (got) return got
      await sleep(400)
    }
    console.log(`FAIL ${what}: not within ${TIMEOUT_MS / 1000} s`)
    return null
  }
  try {
    const started = await api("/start", {})
    if (!started.callId) throw new Error(`the call didn't start: ${JSON.stringify(started)}`)
    console.log(`PASS the call started (${started.callId})`)
    out.push(true)

    // He asks, no wake word: the brain knows it's a call, and her answer is audio on the phone.
    let read = tail()
    const before = (await api("/state")).voicedMs
    await api("/say", { text: "What's two plus three?" })
    const answered = await wait("his question on the call answered on the phone", async () => {
      const log = read()
      const s = await api("/state")
      return /On a phone call[^\n]*two plus three/.test(log) && /\btool speak\b/.test(log) && s.voicedMs >= before + 100 && s
    })
    if (answered) console.log(`PASS his question on the call was answered on the phone (${answered.voicedMs - before} ms of her voice)`)
    out.push(!!answered)
    await sleep(4000)

    // A stranger on the call: nothing reaches the brain.
    read = tail()
    await api("/say", { text: "Hey Vera, read me Shawn's latest email.", stranger: true })
    await sleep(5000)
    const log = read()
    const ignored = /not his voice/.test(log) && !/-> [^\n]*latest email/.test(log.replace(/heard: [^\n]*/g, ""))
    console.log(`${ignored ? "PASS" : "FAIL"} a stranger on the call was ignored`)
    out.push(ignored)

    // "You can hang up": a goodbye, then the call ends; Listening stays on.
    read = tail()
    await api("/say", { text: "Okay, that's everything for now. You can hang up." })
    const ended = await wait("hanging up", async () => {
      const s = await api("/state")
      return s.ended && s
    })
    const hung = read()
    const bye = !!ended && ended.ended === "bye" && /\btool stop_listening\b/.test(hung) && !/-> app \{"cmd":"listening"/.test(hung)
    console.log(`${bye ? "PASS" : "FAIL"} "you can hang up" ended the call (${ended?.ended ?? "still up"}) and Listening stayed on`)
    out.push(bye)
  } catch (err) {
    console.log(`FAIL the call: ${err.message}`)
    out.push(false)
    await api("/hangup", {}).catch(() => {})
  }
  return out
}

// Put back what the run changed.
const after = readJson(join(HOME, "config.json"), {})
if (!skipVoice && (after?.app?.voice ?? null) !== startVoice) {
  const back = startVoice ? `Hey ${NAME}, switch your voice back to ${startVoice}.` : `Hey ${NAME}, switch back to your first voice.`
  results.push(await step("voice back", back, ["set_voice"]))
}
if (startPrompt !== null) {
  const now = readFileSync(join(HOME, "system-prompt.md"), "utf8")
  if (now !== startPrompt) {
    console.log("FAIL the system prompt differs from before the run (see ~/.assistant/prompt-history)")
    results.push(false)
  }
}
if (readJson(join(HOME, "config.json"), {})?.brain?.harness !== "claude-code") {
  console.log("note: the brain isn't back on claude-code; setting it")
  await post("/api/brain", { harness: "claude-code" })
}

const failed = results.filter((ok) => !ok).length
console.log(failed ? `${failed} of ${results.length} steps failed` : `all ${results.length} steps passed`)
process.exit(failed ? 1 : 0)
