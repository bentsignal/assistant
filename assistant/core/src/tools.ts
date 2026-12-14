import { join } from "node:path"
import { availableBrains } from "./brain/index.ts"
import { CORE_DIR, paths, wakePhrasesOf, type BrainHarness } from "./config.ts"
import { probeServer, redactSpec, redactValue, resolveSpec, transportOf } from "./mcp/config.ts"
import { appliesNote, checkValue, describeSettings, getKey, SETTINGS } from "./settings.ts"
import { describeChannel, describeUpdate } from "./updates.ts"
import { oneLine, truncate } from "./inbox.ts"
import type { Job, JobAgent } from "./jobs.ts"
import type { Assistant } from "./assistant.ts"
import { runCli, type RunResult } from "./proc.ts"
import { formatSkill, isInteractive, skillSlug, splitCommand } from "./skills.ts"
import { launchedId } from "./t3.ts"
import { describeRun } from "./commands.ts"
import { describeVoices, fetchVoices, pickVoice } from "./voices.ts"
import { describeSpeaker } from "./security/index.ts"

/**
 * What to say when T3 refuses an action for its access level: plainly, with
 * the one thing Shawn can do, never "I can't".
 */
export function t3Refusal(assistant: Assistant, err: Error & { code?: string }): string {
  const modeRefused = err.code === "runtime_mode_escalation_denied" || err.code === "interaction_mode_escalation_denied"
  if (!modeRefused) return `T3 refused: ${truncate(err.message, 400)}`
  if (assistant.t3.mcpAccess !== "full-access") {
    return `T3 refused because your T3 session is only approval-required: getting full access failed (${truncate(assistant.t3.mcpGrantError ?? "unknown reason", 200)}). Try t3_access with retry: true once. If that fails too, tell Shawn plainly in one sentence: T3 Code must be running on this machine with its t3 command working, and then he can say "retry T3 access".`
  }
  if (/Linked environment/i.test(err.message)) {
    return `T3 refused: ${truncate(err.message, 300)} Tell Shawn plainly: that machine was linked with less than full access; to fix it he runs "t3 pair" on that machine and then "t3 environment link <its address> --pairing-code <the code> --access full-access" here (or links it again with full access in T3's Settings, Sharing and access). Offer to queue the message meanwhile (t3_send with queue).`
  }
  return `T3 refused: ${truncate(err.message, 400)} Tell Shawn in one sentence what it said.`
}

/** The brief for a setup job: install, configure, verify, then write the skill file. */
export function setupBrief(goal: string, slug: string, file: string, details: string): string {
  const example = formatSkill({
    name: slug,
    description: "One sentence: what this lets the voice assistant do.",
    commands: ["program-name"],
    body: "- What it's for, and when to use it.\n- Exact commands, one per line, with what each prints (read-only ones first).\n- Where its config and auth live, and how to refresh a login.",
  })
  return `You are setting something up for Shawn's voice assistant (Assistant, "Vera") on this Windows machine, so she can use it from now on.

Goal: ${goal}
${details ? `Details from Shawn: ${details}\n` : ""}
Do this:
1. Work out what's needed. Shawn's own tools are on his GitHub under bentsignal (gh repo list bentsignal; gh repo view bentsignal/<name> for the README); use those when the goal names one of his.
2. Install and configure it so it works non-interactively from a plain command line (a CLI on PATH, or an absolute path to one). Prefer read-only access unless the goal needs more. Store secrets where the tool itself expects them, never in the skill file.
3. Check that it works with a harmless, read-only command.
4. Write the skill file ${file} (UTF-8), in exactly this shape:

${example}
"commands" lists the programs (names on PATH, or absolute paths) she may run for this skill, comma separated. She runs them without a shell, so no pipes, redirects or &&; if a task needs those, wrap it in a small script and list that script's runner (for example powershell with -File and the script's path in the body).
5. If something only Shawn can do blocks you (a login in a browser, an API key, pressing a button on a device), still write the skill with what works so far plus a line "Needs Shawn:" saying exactly what he must do, and stop.

Reply in two short sentences: what works now, and anything Shawn must do.`
}

function steerNote(assistant: Assistant): string {
  return assistant.t3.mcpAccess === "full-access"
    ? "T3 refused to let you steer that thread; it gets the message after its current turn."
    : "your T3 session is only approval-required (try t3_access with retry), so it waits for the current turn."
}

/** runCli, but a program installed after Core started is found too (PATH is reread once). */
async function runFresh(
  name: string,
  args: string[],
  opts: { input?: string; cwd?: string; timeoutMs?: number; onData?: (chunk: string) => void },
): Promise<RunResult> {
  try {
    return await runCli(name, args, opts)
  } catch (err) {
    if (!/not found on PATH/.test((err as Error).message) || process.platform !== "win32") throw err
    const r = await runCli("powershell", [
      "-NoProfile",
      "-Command",
      "[Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')",
    ]).catch(() => null)
    const fresh = r?.stdout.trim()
    if (!fresh) throw err
    const seen = new Set<string>()
    process.env.PATH = [...(process.env.PATH ?? "").split(";"), ...fresh.split(";")]
      .filter((d) => d && !seen.has(d.toLowerCase()) && seen.add(d.toLowerCase()))
      .join(";")
    return runCli(name, args, opts)
  }
}

/** Daemon side of the Assistant MCP tools (see src/mcp/defs.ts for the schemas). */
export type ToolHandler = (assistant: Assistant, args: any) => Promise<string> | string

function need(args: any, key: string): string {
  const v = args?.[key]
  if (typeof v !== "string" || !v.trim()) throw new Error(`missing ${key}`)
  return v
}

function describeJob(job: Job, full = false): string {
  const secs = Math.round(((job.endedAt ?? Date.now()) - job.startedAt) / 1000)
  const head = `${job.id} (${job.agent}, ${job.status}, ${secs}s): ${truncate(oneLine(job.task), 120)}`
  if (job.status === "running") return head + (job.progress ? `\n  now: ${truncate(oneLine(job.progress), 200)}` : "")
  const body = job.status === "done" ? (job.result ?? "(no output)") : (job.error ?? job.status)
  return `${head}\n${full ? body : truncate(body, 400)}`
}

async function ask(assistant: Assistant, agent: JobAgent, args: any): Promise<string> {
  const task = need(args, "task")
  const cwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd : assistant.config.jobs.defaultCwd
  const turn = assistant.currentTurnId
  const job = assistant.jobs.start(agent, task, cwd)
  if (!args.wait) return `Started ${agent} job ${job.id} in the background. Shawn gets a chime and an inbox item when it's done; no need to wait.`
  const done = await assistant.jobs.wait(job.id, assistant.config.jobs.waitTimeoutSeconds * 1000)
  if (done.status === "running") {
    return `${job.id} is still running after ${assistant.config.jobs.waitTimeoutSeconds}s; it continues in the background and will chime when done.`
  }
  // Only skip the inbox if the turn that asked is still there to hear the answer
  // (not interrupted by "stop" in the meantime).
  if (assistant.currentTurnId === turn && turn !== null) assistant.markJobSync(job.id)
  return describeJob(done, true)
}

async function resolveThreadTitle(assistant: Assistant, id: string): Promise<string> {
  const row = (await assistant.t3.threads()).find((t) => t.id === id)
  return row?.title ?? id
}

/** A linked machine's environment id from the tool's args (`environmentId`, or the older `environment`). */
export function envArg(args: any): string | undefined {
  for (const k of ["environmentId", "environment"]) {
    const v = args?.[k]
    if (typeof v === "string" && v.trim()) return v.trim()
  }
  return undefined
}

/** How a delivered message went, for her to say. */
export function deliveryWords(delivery: string): string {
  return delivery === "steered"
    ? "Steered into its running turn"
    : delivery === "queued"
      ? "Queued after its current turn"
      : delivery === "started"
        ? "Started a new turn with it"
        : delivery === "restarted"
          ? "Restarted its turn with it"
          : "Sent"
}

/** Watches a thread Vera just started or sent to; says why if it can't. */
async function autoWatch(assistant: Assistant, threadId: string, environmentId?: string): Promise<string> {
  try {
    await assistant.watcher.ensure(threadId, environmentId)
    return "watching it"
  } catch (err) {
    assistant.log(`[t3] couldn't watch ${threadId}: ${(err as Error).message}`)
    return `but couldn't watch it (${truncate((err as Error).message, 200)}), so tell Shawn there'll be no chime when it's done`
  }
}

export const HANDLERS: Record<string, ToolHandler> = {
  speak(assistant, args) {
    const text = need(args, "text")
    const said = assistant.say(text, { fromBrain: true })
    if (said === false) return "Not spoken: Shawn talked over you or said stop. Say nothing more this turn."
    const texting = !!assistant.currentTurn?.channel
    if (said === "skipped" && texting) return "Not sent again: he already has that exact text. Don't repeat it; end the turn unless you have something new."
    if (said === "skipped") return `Not spoken: it only acknowledged, and Core had already said "${assistant.currentTurn?.ack}" for you. Say the answer itself.`
    if (texting) return "Sent to him as a text in his Vera conversation. Don't send it again."
    return "Speaking." + assistant.takeAckNote()
  },

  show(assistant, args) {
    const card = assistant.addCard(need(args, "title"), String(args.markdown ?? ""))
    return `Showing card ${card.id} in a popup. Close it with hide when he's done with it.`
  },

  hide(assistant, args) {
    const id = typeof args?.card_id === "string" && args.card_id.trim() ? args.card_id.trim() : undefined
    const closed = assistant.hideCard(id)
    if (!closed.length) return id ? `Card ${id} isn't open.` : "Nothing is showing."
    return `Closed ${closed.join(", ")}.`
  },

  set_volume(assistant, args) {
    const level = typeof args?.level === "number" ? args.level : typeof args?.level === "string" && args.level.trim() ? Number(args.level) : undefined
    const relative = args?.relative === "quieter" || args?.relative === "louder" ? args.relative : undefined
    const { from, to } = assistant.setVolume({ level, relative, a_lot: !!args?.a_lot })
    const pct = (n: number) => `${Math.round(n * 100)}%`
    return `Your voice volume is now ${pct(to)} (was ${pct(from)}). The computer's volume is unchanged.`
  },

  stop_listening(assistant) {
    assistant.stopListening()
    if (assistant.call.on) return "You'll hang up as soon as you've finished speaking. Say nothing more after this turn."
    return "You'll stop listening as soon as you've finished speaking. Say nothing more after this turn; Shawn turns you back on from the tray."
  },

  async message_shawn(assistant, args) {
    const text = need(args, "text")
    const r = await assistant.vera.send(text, {}, "a message he asked for")
    if (r.ok) return "Sent to his Vera."
    return `Not sent: ${r.error}. Tell him in one short sentence${assistant.vera.configured ? "" : " (texting isn't set up; vera_status says what's missing)"}.`
  },

  vera_status(assistant) {
    const v = assistant.vera.view()
    if (!v.url) return "Texting through Vera isn't set up: vera.url is unset (config_set vera.url to the bot API address, https://<deployment>.convex.site/bots/v1) and the bot token goes in ~/.assistant/vera-token."
    if (!v.tokenFile) return `vera.url is ${v.url}, but there's no bot token: it goes in the file ~/.assistant/vera-token (never say or show a token).`
    const when = v.notify === "off" ? "never" : v.notify === "away" ? `only when he hasn't talked to you for ${v.awayMinutes} min` : "always"
    return [
      `Vera texting: ${v.state}${v.error ? ` (${v.error})` : ""}, at ${v.url}.`,
      v.address ? `You're ${v.address}; the bot's owner is ${v.owner}.` : "",
      `You answer messages from ${v.accept.join(", ") || "nobody yet (the owner, once connected)"}; anyone else is ignored.`,
      `Finished work is texted to him ${when} (vera.notify).`,
    ]
      .filter(Boolean)
      .join(" ")
  },

  ask_claude: (assistant, args) => ask(assistant, "claude", args),
  ask_codex: (assistant, args) => ask(assistant, "codex", args),
  ask_grok: (assistant, args) => ask(assistant, "grok", args),

  job_status(assistant, args) {
    if (typeof args?.id === "string" && args.id) {
      const job = assistant.jobs.get(args.id)
      if (!job) throw new Error(`no job ${args.id}`)
      return describeJob(job, true)
    }
    const jobs = assistant.jobs.list(10)
    return jobs.length ? jobs.map((j) => describeJob(j)).join("\n\n") : "No jobs yet."
  },

  cancel_job(assistant, args) {
    const job = assistant.jobs.cancel(need(args, "id"))
    return `${job.id} is ${job.status}.`
  },

  inbox(assistant, args) {
    const items = args?.all ? assistant.inbox.items : assistant.inbox.unread()
    if (!items.length) return "The inbox is empty."
    if (args?.mark_read !== false) assistant.inbox.markRead(items.map((i) => i.id))
    return items
      .slice(-15)
      .map((i) => {
        const ago = Math.round((Date.now() - i.createdAt) / 60000)
        return `[${i.id}] ${i.title} (${ago} min ago${i.ref ? `, ref ${i.ref}` : ""}):\n${truncate(i.summary, 1500)}`
      })
      .join("\n\n")
  },

  async t3_environments(assistant) {
    const envs = await assistant.t3.environments()
    return truncate(`Your T3 access here: ${assistant.t3.mcpAccess}. This machine is environment ${envs.environmentId}.
${JSON.stringify(envs, null, 1)}`, 4000)
  },

  async t3_access(assistant, args) {
    if (args?.retry) assistant.t3.forgetMcpSession()
    await assistant.t3.environments().catch(() => {})
    if (assistant.t3.mcpAccess === "full-access") return "Your T3 access is full-access: you can do anything Shawn can in T3 Code on this machine (and on linked machines, up to each link's access)."
    return `Your T3 access is ${assistant.t3.mcpAccess}; getting full access failed: ${truncate(assistant.t3.mcpGrantError ?? "unknown", 300)}. Tell Shawn plainly in one sentence: T3 Code must be running here with its t3 command working; then he says "retry T3 access".`
  },

  async send_feedback(assistant, args) {
    const message = need(args, "message")
    const target = assistant.config.t3.orchestratorThread
    try {
      const sent = await assistant.t3.send(target.threadId, message, { mode: "auto", environmentId: target.environmentId })
      const how = deliveryWords(sent.delivery).toLowerCase()
      return `Feedback to the orchestrator: ${how}${sent.steerRefused ? ` (queued, not steered: ${steerNote(assistant)})` : ""}. Confirm in a few words.`
    } catch (err) {
      const code = (err as any).code as string | undefined
      if (code?.endsWith("_escalation_denied")) return t3Refusal(assistant, err as Error & { code?: string })
      // Not a fault of hers: she says so briefly, nothing chimes or turns red.
      return `Couldn't reach the orchestrator (${truncate((err as Error).message, 200)}). Tell Shawn so in one short sentence; don't retry.`
    }
  },

  async t3_list_projects(assistant, args) {
    if (typeof args?.environment === "string" && args.environment) {
      return truncate(JSON.stringify(await assistant.t3.remoteProjects(args.environment)), 4000)
    }
    const projects = await assistant.t3.projects()
    return projects.map((p) => `${p.title} — id ${p.id} — ${p.workspaceRoot}`).join("\n")
  },

  async t3_list_threads(assistant, args) {
    if (typeof args?.environment === "string" && args.environment) {
      return truncate(JSON.stringify(await assistant.t3.remoteThreads(args.environment, Number(args?.limit) || 10)), 6000)
    }
    const rows = await assistant.t3.listThreads(args?.project || undefined, Number(args?.limit) || 10)
    if (!rows.length) return "No threads."
    return rows
      .map((t) => `${t.title} — ${t.waiting ? "waiting for input" : t.status} — project ${t.project} — id ${t.id} — updated ${t.updatedAt}`)
      .join("\n")
  },

  async t3_read_thread(assistant, args) {
    if (typeof args?.environment === "string" && args.environment) {
      const read = await assistant.t3.remoteRead(args.environment, need(args, "thread"), Number(args?.messages) || 4)
      return truncate(JSON.stringify(read), 8000)
    }
    const shown = await assistant.t3.show(need(args, "thread"), Number(args?.messages) || 4)
    const t = shown.thread ?? {}
    const msgs = (shown.messages ?? []).map((m: any) => `${m.role}: ${truncate(m.text ?? "", 2500)}`).join("\n\n")
    return `"${t.title}" — ${t.status}${t.pendingRequestCount ? `, ${t.pendingRequestCount} pending request(s)` : ""}\n\n${msgs || "(no messages)"}`
  },

  async t3_start_thread(assistant, args) {
    const environmentId = envArg(args)
    const message = need(args, "message")
    const project = await assistant.t3.findProject(need(args, "project"), environmentId)
    let id: string | undefined
    if (environmentId) {
      try {
        const res = await assistant.t3.launch(environmentId, project, message, { title: args.title, model: args.model })
        id = res.threadId
        if (!id) return `Started, but T3 didn't return an id: ${truncate(JSON.stringify(res.raw), 300)}`
      } catch (err) {
        if (!(err as any).code) throw err
        return t3Refusal(assistant, err as Error & { code?: string })
      }
    } else {
      const res = await assistant.t3.start(project.id, message, { title: args.title })
      id = res.threadId ?? res.thread?.threadId ?? res.id
      if (!id) return `Started, but T3 didn't return an id: ${truncate(JSON.stringify(res), 300)}`
    }
    const where = environmentId ? ` on ${environmentId}` : ""
    if (args.watch === false) return `Started thread ${id} in ${project.title}${where}.`
    return `Started thread ${id} in ${project.title}${where}, ${await autoWatch(assistant, id!, environmentId)}.`
  },

  async t3_send(assistant, args) {
    const thread = need(args, "thread")
    const environmentId = envArg(args)
    let sent
    try {
      sent = await assistant.t3.send(thread, need(args, "message"), { mode: args.queue === true ? "queue" : "auto", environmentId })
    } catch (err) {
      if (!(err as any).code) throw err
      return t3Refusal(assistant, err as Error & { code?: string })
    }
    const note = sent.steerRefused ? ` Queued rather than steered: ${steerNote(assistant)}` : ""
    const watching = await autoWatch(assistant, thread, environmentId)
    const name = environmentId ? `thread ${thread} on ${environmentId}` : `"${await resolveThreadTitle(assistant, thread).catch(() => thread)}"`
    return `${deliveryWords(sent.delivery)} (${name}); ${watching}.${note}`
  },

  async t3_watch(assistant, args) {
    const thread = need(args, "thread")
    const environmentId = envArg(args)
    if (args.stop) return assistant.watcher.remove(thread, environmentId) ? "Stopped watching." : "Wasn't watching that thread."
    const w = await assistant.watcher.add(thread, { environmentId })
    return `Watching "${w.title}"${w.environmentId ? ` on ${w.environmentId}` : ""} (now ${w.lastStatus}).`
  },

  async t3_tools(assistant, args) {
    const tools = await assistant.t3.mcpList()
    const one = typeof args?.name === "string" && args.name.trim() ? args.name.trim() : ""
    if (one) {
      const t = tools.find((x) => x.name === one)
      if (!t) throw new Error(`T3 has no tool ${one}. It has: ${tools.map((x) => x.name).join(", ")}`)
      return truncate(`${t.name}: ${t.description ?? ""}\n\nInput schema: ${JSON.stringify(t.inputSchema)}`, 6000)
    }
    return tools.map((t) => `${t.name}: ${truncate(oneLine(t.description ?? ""), 160)}`).join("\n")
  },

  async t3_tool(assistant, args) {
    const name = need(args, "name")
    let input = args.args ?? {}
    if (typeof input === "string") input = input.trim() ? JSON.parse(input) : {}
    if (typeof input !== "object" || Array.isArray(input)) throw new Error("args must be an object")
    try {
      const result = await assistant.t3.mcpTool(name, input)
      let watched = ""
      // A thread she launches is watched like one t3_start_thread starts.
      if (name === "t3_thread_launch" && (input.message || input.attachments)) {
        const id = launchedId(result)
        if (id) watched = `\n(${await autoWatch(assistant, id, envArg(input))})`
      }
      return truncate(JSON.stringify(result), 8000) + watched
    } catch (err) {
      return t3Refusal(assistant, err as Error & { code?: string })
    }
  },

  async t3_reauthorize(assistant) {
    const r = await assistant.t3.reauthorize()
    if (r.access === "full-access") return `T3 access repaired: full-access (t3 command: ${r.cli}). Confirm in a few words.`
    if (r.access === "approval-required") {
      return `Your T3 access is only approval-required now: the full-access grant failed (${truncate(r.error ?? "unknown", 300)}). Tell Shawn that in one plain sentence.`
    }
    return `T3 access couldn't be repaired: ${truncate(r.error ?? "unknown", 400)}. Tell Shawn exactly that in one plain sentence${
      /isn't on this machine/.test(r.error ?? "") ? " (he can tell you where t3.cmd is, and you set config t3.cliPath)" : ""
    }.`
  },

  mcp_list(assistant) {
    const all = assistant.mcp.list()
    if (!all.length) return "You have no MCP servers of your own yet (mcp.json is empty). mcp_add adds one."
    return all
      .map(({ name, spec, error }) => {
        if (!spec) return `${name}: broken entry (${error})`
        const what = spec.url ? `${transportOf(spec)} ${spec.url}` : `stdio ${[spec.command, ...(spec.args ?? [])].join(" ")}`
        const state = assistant.mcpState.get(name)
        const extras = [
          spec.env ? `env ${JSON.stringify(redactSpec(spec).env)}` : "",
          spec.headers ? `headers ${JSON.stringify(redactSpec(spec).headers)}` : "",
        ].filter(Boolean)
        return `${name}${spec.disabled ? " (disabled)" : ""}: ${truncate(what, 200)}${extras.length ? `, ${extras.join(", ")}` : ""}${
          spec.description ? ` — ${spec.description}` : ""
        }${state && !spec.disabled ? ` [${state.status}${state.error ? `: ${truncate(state.error, 160)}` : ""}]` : ""}`
      })
      .join("\n")
  },

  mcp_add(assistant, args) {
    const spec: Record<string, unknown> = {}
    for (const k of ["type", "command", "args", "env", "url", "headers", "description"]) if (args[k] !== undefined && args[k] !== null) spec[k] = args[k]
    if (typeof spec.args === "string") spec.args = splitCommand(spec.args)
    for (const k of ["env", "headers"]) if (typeof spec[k] === "string") spec[k] = JSON.parse(spec[k] as string)
    const { name, created } = assistant.mcp.add(need(args, "name"), spec)
    return `${created ? "Added" : "Replaced"} the MCP server ${name}. Its tools are yours from your next turn (as mcp__${name}__<tool>). Test it now with mcp_test, then save a skill saying what it's for. Confirm in a few words.`
  },

  mcp_remove(assistant, args) {
    assistant.mcp.remove(need(args, "name"))
    assistant.mcpState.delete(args.name)
    return `Removed the MCP server ${args.name}; its tools go from your next turn. If a skill mentions it, update or remove that skill. Confirm in a few words.`
  },

  mcp_enable(assistant, args) {
    const r = assistant.mcp.setEnabled(need(args, "name"), true)
    return r.changed ? `${r.name} is on again from your next turn.` : `${r.name} was already on.`
  },

  mcp_disable(assistant, args) {
    const r = assistant.mcp.setEnabled(need(args, "name"), false)
    return r.changed ? `${r.name} is off from your next turn (kept in mcp.json).` : `${r.name} was already off.`
  },

  async mcp_test(assistant, args) {
    const name = need(args, "name")
    const spec = assistant.mcp.get(name)
    if (!spec) return `No MCP server called ${name}. Yours: ${assistant.mcp.list().map((s) => s.name).join(", ") || "none"}.`
    let server
    try {
      server = resolveSpec(spec)
    } catch (err) {
      return `${name} can't start: ${(err as Error).message}. Tell Shawn in one sentence what's needed.`
    }
    const r = await probeServer(server)
    if (!r.ok) {
      return `${name} failed: ${truncate(r.error ?? "unknown", 300)}${r.stderr ? `\nIt printed:\n${truncate(r.stderr, 600)}` : ""}`
    }
    const tools = r.tools.map((t) => `- ${t.name}${t.description ? `: ${truncate(oneLine(t.description), 120)}` : ""}`).join("\n")
    return `${name} works${spec.disabled ? " (but it's disabled: mcp_enable turns it on)" : ""}: ${r.tools.length} tool(s)${r.error ? ` (${r.error})` : ""}. From your next turn they're mcp__${name}__<tool>.\n${tools}`
  },

  config_get(assistant, args) {
    const key = typeof args?.key === "string" ? args.key.trim() : ""
    if (!key) return describeSettings(assistant.config)
    const def = SETTINGS[key]
    if (!def) return `${key} isn't one of your settings. They are:\n${describeSettings(assistant.config)}`
    return `${key} = ${JSON.stringify(getKey(assistant.config, key) ?? null)} (${def.about}) ${appliesNote(def.applies)}`
  },

  config_set(assistant, args) {
    const key = need(args, "key").trim()
    const value = checkValue(key, args.value)
    const before = getKey(assistant.config, key)
    if (JSON.stringify(before ?? null) === JSON.stringify(value)) return `${key} is already ${JSON.stringify(value)}.`
    assistant.setConfigKey(key, value)
    return `Set ${key} to ${JSON.stringify(value)} (was ${JSON.stringify(before ?? null)}). ${appliesNote(SETTINGS[key].applies)}`
  },

  // Updates go through the App's own updater (Settings › Updates): its answer is the only truth.
  async update_status(assistant) {
    return describeUpdate("status", await assistant.requestUpdate("status"))
  },

  async update_check(assistant) {
    return describeUpdate("check", await assistant.requestUpdate("check"))
  },

  async update_install(assistant, args) {
    const channel = typeof args?.channel === "string" && args.channel ? (checkValue("app.updates.channel", args.channel) as "stable" | "nightly") : undefined
    return describeUpdate("install", await assistant.requestUpdate("install", channel))
  },

  async update_channel(assistant, args) {
    const channel = checkValue("app.updates.channel", need(args, "channel")) as "stable" | "nightly"
    return describeChannel(channel, await assistant.requestUpdate("channel", channel))
  },

  skill_list(assistant) {
    const all = assistant.skills.list()
    if (!all.length) return "No skills yet."
    return all.map((s) => `${s.name}: ${s.description}${s.commands.length ? ` (runs ${s.commands.join(", ")})` : ""}`).join("\n")
  },

  skill_read(assistant, args) {
    const s = assistant.skills.get(need(args, "name"))
    if (!s) return `No skill called ${args.name}. Skills: ${assistant.skills.list().map((x) => x.name).join(", ") || "none"}.`
    return `${s.name} (${s.file})\n${s.description}\ncommands: ${s.commands.join(", ") || "none"}\n\n${s.body}`
  },

  skill_save(assistant, args) {
    const commands = Array.isArray(args.commands)
      ? args.commands.map(String)
      : typeof args.commands === "string"
        ? args.commands.split(/[,\s]+/).filter(Boolean)
        : undefined
    const { skill, created } = assistant.skills.save({
      name: need(args, "name"),
      description: typeof args.description === "string" ? args.description : undefined,
      body: typeof args.body === "string" ? args.body : undefined,
      commands,
      sensitive: typeof args.sensitive === "boolean" ? args.sensitive : undefined,
      interactive: Array.isArray(args.interactive)
        ? args.interactive.map(String)
        : typeof args.interactive === "string"
          ? args.interactive.split(",").map((c: string) => c.trim()).filter(Boolean)
          : args.interactive === true
            ? ["*"]
            : undefined,
    })
    return `${created ? "Saved the new" : "Updated the"} skill ${skill.name}. It's in your prompt from the next turn${
      skill.commands.length ? `, and run_command may run ${skill.commands.join(", ")} now` : ""
    }. Confirm in a few words.`
  },

  skill_remove(assistant, args) {
    const s = assistant.skills.remove(need(args, "name"))
    return `Removed the skill ${s.name} (kept in skills/.removed). Confirm in a few words.`
  },

  skill_setup(assistant, args) {
    const goal = need(args, "goal")
    const slug = skillSlug(typeof args.name === "string" && args.name.trim() ? args.name : goal)
    const file = join(assistant.skills.dir, `${slug}.md`)
    const cwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd : assistant.config.jobs.defaultCwd
    const brief = setupBrief(goal, slug, file, typeof args.details === "string" ? args.details : "")
    const job = assistant.jobs.start("claude", brief, cwd)
    return `Started setup job ${job.id} for "${slug}". It installs and checks it, then writes the skill itself; Shawn gets a chime when it's done, and you have the skill from the next turn after. Say a few words ("On it, I'll set that up.") and stop.`
  },

  async run_command(assistant, args) {
    const argv = Array.isArray(args.argv) ? args.argv.map(String) : splitCommand(need(args, "command"))
    if (!argv.length) throw new Error("empty command")
    const skill = assistant.skills.allowing(argv[0])
    if (!skill) {
      const known = assistant.skills
        .list()
        .flatMap((s) => s.commands)
        .join(", ")
      return `No skill lets you run ${argv[0]} (allowed: ${known || "none"}). If it's a program you set up, add it to that skill's commands with skill_save; otherwise delegate it (ask_claude).`
    }
    const interactive = isInteractive(skill, argv)
    const jobs = assistant.config.jobs
    const asked = Number(args.timeout_seconds) || 0
    const timeoutMs = interactive
      ? Math.max(asked, jobs.interactiveTimeoutSeconds ?? 900) * 1000
      : Math.min(Math.max(asked || 60, 5), 3600) * 1000
    const cwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd : undefined
    const turn = assistant.currentTurnId
    const line = argv.join(" ")
    // Core owns the process: the brain's turn ending (barge-in, stop, a
    // cancelled request) never kills it, and a result nobody received goes to the inbox.
    const run = assistant.commands.start(
      line,
      skill.name,
      interactive,
      (onData) => runFresh(argv[0], argv.slice(1), { input: typeof args.stdin === "string" ? args.stdin : undefined, cwd, timeoutMs, onData }),
      { timeoutMs, reportIf: () => assistant.currentTurnId !== turn },
    )
    const waitMs = interactive ? 3000 : Math.min(timeoutMs, (jobs.commandDetachSeconds ?? 20) * 1000)
    const r = await assistant.commands.wait(run, waitMs)
    if (r) return describeRun(r, skill.name, timeoutMs)
    const sofar = run.output.trim() ? `\nIts output so far:\n${truncate(run.output.trim(), 3000)}` : "\n(No output yet.)"
    return (interactive
      ? `Started "${line}" (${run.id}); it waits on Shawn (a login in his browser, say) and runs in the background for up to ${Math.round(timeoutMs / 60000)} min. Tell him in a few words what to do now if its output says (or just that it's waiting on him). When it ends he gets a chime and you get its output with his next message.`
      : `"${line}" (${run.id}) is still running after ${Math.round(waitMs / 1000)} s; it goes on in the background. When it ends Shawn gets a chime and you get its output with his next message. Say so in a few words.`) + sofar
  },

  async voice_id(assistant, args) {
    const action = String(args?.action ?? "status").toLowerCase()
    const sec = assistant.security
    if (action === "learn") {
      const speaker = await assistant.speakerHealth()
      if (!speaker.ready) {
        assistant.log(`voice id: can't learn his voice: ${describeSpeaker(speaker)}`)
        return `Voice ID isn't ready, so you can't learn his voice yet: ${describeSpeaker(speaker)}. Tell him that plainly in a sentence or two (Settings shows the same), and don't ask him to start talking.`
      }
      assistant.learnVoice()
      return "Listening for his voice now: his next utterances (about 20 seconds of speech, within 3 minutes; no wake word needed) teach it, and Core says when it's done. Say one short line now, like 'Go ahead, talk to me for about twenty seconds; read something out if you like.', and stop."
    }
    if (action === "forget") {
      const had = sec.forget()
      sec.approvals.revoke("voiceprint forgotten")
      return had ? "Forgot his voice: nobody's voice is checked until he has you learn it again. Confirm in a few words." : "There was no voiceprint to forget."
    }
    return sec.status(await assistant.speakerHealth())
  },

  read_system_prompt(assistant) {
    return assistant.prompt.read()
  },

  edit_system_prompt(assistant, args) {
    const { backup } = assistant.prompt.edit(args ?? {})
    return `Saved. The old version is backed up as ${backup}. It applies from the next turn.`
  },

  revert_system_prompt(assistant) {
    const { restored } = assistant.prompt.revert()
    return `Reverted to the version from before the last edit (${restored}). It applies from the next turn.`
  },

  switch_persona(assistant, args) {
    const p = assistant.switchPersona(need(args, "name"), "asked")
    return `${p.name} is answering now, in its own voice${p.style ? ` (${p.style})` : ""}, until Shawn names or asks for another. Speak as ${p.name}.`
  },

  async set_name(assistant, args) {
    const name = need(args, "name")
    if (args.remove) {
      const p = assistant.removePersona(name)
      return `Removed ${p.name}; "${p.name}" no longer wakes you. Your names: ${assistant.personas.map((x) => x.name).join(", ")}.`
    }
    if (args.add) {
      const asked = typeof args.voice === "string" && args.voice.trim() ? args.voice.trim() : ""
      const list = await fetchVoices(assistant.voicePort).catch(() => null)
      let voice = asked.toLowerCase() || assistant.persona.voice
      if (list && asked) voice = pickVoice(list.voices, asked).id
      else if (list) {
        // No voice asked for: one of the same name, else the current persona's.
        try {
          voice = pickVoice(list.voices, name).id
        } catch {}
      }
      const p = assistant.addPersona(name, voice, typeof args.style === "string" ? args.style : undefined)
      return `Added ${p.name} (voice ${p.voice}). "hey ${p.name}" wakes you now, and you answer in that voice. Confirm in a few words.`
    }
    const { from, to } = assistant.setName(name, typeof args.from === "string" && args.from.trim() ? args.from : undefined)
    if (from === to) return `That persona is already called ${to}.`
    return `Done: ${from} is ${to} now. Shawn wakes that persona with "hey ${to}" from now on, and the next turn's prompt uses the new name. Confirm in a few words, as ${to}.`
  },

  set_wake(assistant, args) {
    const name = typeof args.persona === "string" && args.persona.trim() ? args.persona.trim() : undefined
    const flag = (v: unknown) => (typeof v === "boolean" ? v : undefined)
    const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined)
    const p = assistant.setWake(name, {
      enabled: flag(args.enabled),
      bareName: flag(args.bare_name),
      add: text(args.add_phrase),
      remove: text(args.remove_phrase),
      phrases: Array.isArray(args.phrases) ? args.phrases.filter((x: unknown): x is string => typeof x === "string") : undefined,
    })
    if (p.enabled === false) return `${p.name} is off: it no longer wakes or answers, and leaves your prompt from the next turn. Confirm in a few words.`
    const phrases = wakePhrasesOf(p)
    const ways = [...phrases.map((x) => `"${x}"`), ...(p.bareName ? [`"${p.name}" alone`] : [])]
    return `${p.name} wakes to ${ways.join(", ") || "nothing"}${p.bareName ? "" : ` (not the name alone)`}. Applies now. Confirm in a few words.`
  },

  async set_voice(assistant, args) {
    const wanted = typeof args.voice === "string" ? args.voice.trim() : ""
    const personaName = typeof args.persona === "string" ? args.persona.trim() : ""
    if (/^(default|persona|personas|own|normal|none|reset)$/i.test(wanted) && !personaName) {
      if (!assistant.voiceOverride) return "There's no override: each persona already speaks in its own voice."
      assistant.setVoice(null)
      return `Override cleared: each persona speaks in its own voice again (you're ${assistant.persona.name}, voice ${assistant.persona.voice}). Say a few words.`
    }
    const list = await fetchVoices(assistant.voicePort)
    const current = assistant.currentVoice ?? list.default
    const personaLines = assistant.personas.map((p) => `- ${p.name}: ${p.voice}`).join("\n")
    if (!wanted) {
      const override = assistant.voiceOverride
      return `Voices (* is the one you speak in now):
${describeVoices(list.voices, current)}

Personas and their voices:
${personaLines}${override ? `\n\nOverride on: every persona speaks as ${override} until set_voice default.` : ""}`
    }
    if (personaName) {
      const v = pickVoice(list.voices, wanted, assistant.findPersonaVoice(personaName))
      const p = assistant.setPersonaVoice(personaName, v.id)
      const note = assistant.voiceOverride ? ` (an override, ${assistant.voiceOverride}, is on; set_voice default clears it)` : ""
      return `${p.name} now speaks as ${v.name}${note}. Confirm in a few words.`
    }
    const v = pickVoice(list.voices, wanted, current)
    if (v.id === current) return `You already speak as ${v.name}.`
    assistant.setVoice(v.id)
    return `Switched to ${v.name} (an override for every persona until 'default'). Your next speak line, this turn included, is in the new voice; say a few words in it.`
  },

  set_brain(assistant, args) {
    const harness = (typeof args.harness === "string" && args.harness.trim() ? args.harness.trim() : assistant.config.brain.harness) as BrainHarness
    if (!availableBrains().includes(harness)) throw new Error(`unknown harness ${harness}; have ${availableBrains().join(", ")}`)
    const label = assistant.setBrain(harness, args.model, args.effort)
    return `Switching to ${label} from the next turn.`
  },
}

/** A tool's args as the log shows them: an MCP server's env and header values that aren't references are hidden. */
export function logged(name: string, args: any): unknown {
  if (name === "mcp_add" && args && typeof args === "object") {
    const hide = (o: unknown) =>
      o && typeof o === "object" ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, redactValue(String(v))])) : o === undefined ? undefined : "‹hidden›"
    return { ...args, ...(args.env !== undefined ? { env: hide(args.env) } : {}), ...(args.headers !== undefined ? { headers: hide(args.headers) } : {}) }
  }
  return args
}

export async function runTool(assistant: Assistant, name: string, args: unknown): Promise<string> {
  const h = HANDLERS[name]
  if (!h) throw new Error(`unknown tool ${name}`)
  if (name !== "speak") assistant.beforeTool(name) // acknowledges first, so it plays as the tool starts
  assistant.log(`tool ${name} ${truncate(oneLine(JSON.stringify(logged(name, args ?? {}))), 300)}`)
  assistant.currentTurn?.tools.push(name)
  const call = assistant.toolStarted(name)
  let result: string
  try {
    // Core decides whether it may run (src/security): his voice, and his approval for sensitive actions.
    // A pending approval waits here, as a running tool: his talking doesn't cancel it.
    const refusal = await assistant.security.check({ kind: "core", name, args: (args ?? {}) as Record<string, any> }, assistant.toolTrust)
    if (refusal) throw new Error(refusal)
    result = await h(assistant, args ?? {})
  } catch (err) {
    assistant.toolEnded(call, `failed: ${(err as Error).message}`)
    throw err
  }
  if (name !== "speak") {
    assistant.log(`tool ${name} -> ${truncate(oneLine(result), 240)}`)
    result += assistant.takeAckNote()
  }
  // Ended once its result is on its way back (server.ts sends it right after).
  setImmediate(() => assistant.toolEnded(call, result))
  return result
}
