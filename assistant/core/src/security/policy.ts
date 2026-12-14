/**
 * Which tool calls are open to anyone she talks to, which need Shawn's
 * voice, and which are sensitive (his voice and a fresh approval). Core
 * decides this for every call, hers and her MCP servers' alike, from
 * configuration (`security.sensitive`) and the skills' own `sensitive`
 * flag; nothing here depends on what the brain says.
 *
 * Patterns are case-insensitive globs (`*` is any run of characters):
 *   tool:<name>             one of Core's tools (tool:ask_codex)
 *   skill:<name>            run_command for a skill whose name, or the program run, matches
 *   mcp:<server>            every tool of one of her MCP servers
 *   mcp:<server>/<tool>     one tool of it
 *   t3:remote               T3 actions on another machine (a send, a new thread, any t3_tool with an environmentId)
 */
export type Tier = "open" | "owner" | "sensitive"

export const DEFAULT_SENSITIVE: readonly string[] = ["skill:*mail*", "mcp:*mail*", "tool:ask_codex", "t3:remote"]

/** Tools anyone she's talking to may use: they touch nothing of his and act for nobody. */
export const OPEN_TOOLS: ReadonlySet<string> = new Set(["speak", "set_volume", "show", "hide", "stop_listening", "switch_persona"])

export interface SkillInfo {
  name: string
  commands: string[]
  sensitive?: boolean
}

export interface PolicyContext {
  patterns: readonly string[]
  /** The skill that allows a program (run_command), if any. */
  skillFor: (program: string) => SkillInfo | null
  /** A skill by name. */
  skill: (name: string) => SkillInfo | null
}

export type Call =
  | { kind: "core"; name: string; args: Record<string, any> }
  | { kind: "mcp"; server: string; tool: string; args: Record<string, any> }

export function globMatch(pattern: string, value: string): boolean {
  const re = new RegExp("^" + pattern.toLowerCase().split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$")
  return re.test(value.toLowerCase())
}

function matches(patterns: readonly string[], kind: string, value: string): string | null {
  for (const p of patterns) {
    const i = p.indexOf(":")
    if (i < 0 || p.slice(0, i).trim().toLowerCase() !== kind) continue
    if (globMatch(p.slice(i + 1).trim(), value)) return p
  }
  return null
}

/** A program's bare name: C:\bin\freemail.exe -> freemail. */
export function programName(program: string): string {
  return (program.split(/[\\/]/).pop() ?? program).replace(/\.(exe|cmd|bat|ps1|com)$/i, "")
}

function skillSensitive(ctx: PolicyContext, skill: SkillInfo | null, program?: string): string | null {
  if (skill?.sensitive) return `the ${skill.name} skill is marked sensitive`
  const names = [...(skill ? [skill.name, ...skill.commands.map(programName)] : []), ...(program ? [programName(program)] : [])]
  for (const n of names) {
    const p = matches(ctx.patterns, "skill", n)
    if (p) return `${n} matches ${p}`
  }
  return null
}

function envOf(args: Record<string, any>): string | undefined {
  const e = args?.environmentId ?? args?.environment_id ?? args?.environment
  return typeof e === "string" && e.trim() ? e.trim() : undefined
}

/** The tier of one call, and why when it isn't plain "owner". */
export function tierOf(call: Call, ctx: PolicyContext): { tier: Tier; why?: string } {
  if (call.kind === "mcp") {
    const p = matches(ctx.patterns, "mcp", `${call.server}/${call.tool}`) ?? matches(ctx.patterns, "mcp", call.server)
    return p ? { tier: "sensitive", why: `matches ${p}` } : { tier: "owner" }
  }
  const { name, args } = call
  if (OPEN_TOOLS.has(name)) return { tier: "open" }
  if (name === "voice_id") {
    const action = String(args?.action ?? "status")
    if (action === "status") return { tier: "open" }
    return { tier: "sensitive", why: "it changes who she listens to" }
  }
  const t = matches(ctx.patterns, "tool", name)
  if (t) return { tier: "sensitive", why: `matches ${t}` }
  if (name === "run_command") {
    const argv: string[] = Array.isArray(args?.argv) ? args.argv.map(String) : String(args?.command ?? "").trim().split(/\s+/)
    const program = argv[0] ?? ""
    const why = skillSensitive(ctx, program ? ctx.skillFor(program) : null, program || undefined)
    return why ? { tier: "sensitive", why } : { tier: "owner" }
  }
  if (name === "skill_save" || name === "skill_remove") {
    // Changing a sensitive skill (or making one) could take its flag away.
    const old = typeof args?.name === "string" ? ctx.skill(args.name) : null
    const draft: SkillInfo | null =
      typeof args?.name === "string"
        ? { name: args.name, commands: Array.isArray(args.commands) ? args.commands.map(String) : typeof args.commands === "string" ? args.commands.split(/[,\s]+/).filter(Boolean) : [] }
        : null
    const why = skillSensitive(ctx, old) ?? skillSensitive(ctx, draft)
    return why ? { tier: "sensitive", why } : { tier: "owner" }
  }
  if (name === "config_set") {
    const key = String(args?.key ?? "")
    if (key.toLowerCase().startsWith("security")) return { tier: "sensitive", why: "it changes her security settings" }
    if (/^vera\.(url|accept)$/i.test(key)) return { tier: "sensitive", why: "it changes who can text her" }
    return { tier: "owner" }
  }
  if (name === "t3_send" || name === "t3_start_thread" || name === "t3_tool") {
    const env = envOf(name === "t3_tool" ? (typeof args?.args === "string" ? safeJson(args.args) : args?.args ?? {}) : args)
    if (env) {
      const p = matches(ctx.patterns, "t3", "remote")
      if (p) return { tier: "sensitive", why: `it acts on another machine (${p})` }
    }
    return { tier: "owner" }
  }
  return { tier: "owner" }
}

function safeJson(s: string): Record<string, any> {
  try {
    const v = JSON.parse(s)
    return v && typeof v === "object" ? v : {}
  } catch {
    return {}
  }
}

/** Checks a pattern list's shape; returns it cleaned or throws why. */
export function checkPatterns(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw.map(String) : typeof raw === "string" ? raw.split(",") : null
  if (!list) throw new Error("security.sensitive is a list like tool:ask_codex, skill:*mail*, mcp:gmail, t3:remote")
  const out = list.map((s) => s.trim()).filter(Boolean)
  for (const p of out) {
    if (!/^(tool|skill|mcp|t3):[A-Za-z0-9_*.\/-]{1,80}$/.test(p)) throw new Error(`${p} isn't a pattern (tool:<name>, skill:<name>, mcp:<server>[/<tool>], t3:remote)`)
  }
  if (out.length > 50) throw new Error("at most 50 patterns")
  return out
}
