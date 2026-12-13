import { spawn } from "node:child_process"

/**
 * Lets his iPhone reach the phone port through Windows Firewall, once.
 *
 * Core's node.exe lives in a folder per release, and a rule Windows makes
 * from its "allow this app?" prompt is for one program path: it would ask
 * again after every update. So Pair iPhone (he's at the PC, he clicked it)
 * adds one inbound rule for the port instead, through one UAC prompt.
 *
 * The rule holds on every network profile, Public included (a home network
 * Windows calls Public, or Tailscale's "unidentified" one, would otherwise
 * block the phone without a word), but only from where his phone can be:
 * the local subnet and Tailscale's 100.64.0.0/10. Never the internet.
 * The first version of the rule (private networks only, under the old name)
 * is replaced in the same prompt. Declined: Windows' own prompt is the
 * fallback. Elsewhere than Windows: nothing to do.
 */
export const RULE = (port: number) => `Assistant phone approver (TCP ${port}, local)`
/** The first rule's name: private and domain networks only, any address. */
export const OLD_RULE = (port: number) => `Assistant phone approver (TCP ${port})`
/** Who may reach the port: his LAN and his tailnet (Tailscale's CGNAT range). */
export const REMOTE = ["LocalSubnet", "100.64.0.0/10"]

const quote = (s: string) => `'${s.replace(/'/g, "''")}'`

/** The elevated PowerShell that replaces the old rule with the scoped one. */
export function ruleScript(port: number): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`bad port ${port}`)
  return [
    `Remove-NetFirewallRule -DisplayName ${quote(OLD_RULE(port))} -ErrorAction SilentlyContinue`,
    `Remove-NetFirewallRule -DisplayName ${quote(RULE(port))} -ErrorAction SilentlyContinue`,
    `New-NetFirewallRule -DisplayName ${quote(RULE(port))} -Direction Inbound -Action Allow -Protocol TCP -LocalPort ${port} -Profile Any -RemoteAddress ${REMOTE.join(",")} | Out-Null`,
  ].join("; ")
}

/** Runs `script` elevated (one UAC prompt), hidden, and waits for it. */
export function elevatedCommand(script: string): string {
  const encoded = Buffer.from(script, "utf16le").toString("base64")
  return `Start-Process -FilePath powershell.exe -Verb RunAs -WindowStyle Hidden -Wait -ArgumentList '-NoProfile','-NonInteractive','-WindowStyle','Hidden','-EncodedCommand','${encoded}'`
}

function run(cmd: string, args: string[], timeoutMs: number): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    let out = ""
    let done = false
    const child = spawn(cmd, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
    const finish = (code: number | null) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({ code, out })
    }
    const timer = setTimeout(() => {
      child.kill()
      finish(null)
    }, timeoutMs)
    child.stdout?.on("data", (d) => (out += d))
    child.stderr?.on("data", (d) => (out += d))
    child.on("error", () => finish(null))
    child.on("exit", (code) => finish(code))
  })
}

export async function hasRule(port: number): Promise<boolean> {
  const r = await run("netsh", ["advfirewall", "firewall", "show", "rule", `name=${RULE(port)}`], 10_000)
  return r.code === 0
}

export async function ensureRule(port: number, log: (line: string) => void): Promise<"present" | "added" | "declined" | "skipped"> {
  if (process.platform !== "win32" || !port) return "skipped"
  if (await hasRule(port)) return "present"
  log(`phone: asking Windows (UAC) to allow port ${port} from the local network and Tailscale`)
  await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", elevatedCommand(ruleScript(port))], 120_000)
  if (await hasRule(port)) {
    log(`phone: firewall rule added (${RULE(port)})`)
    return "added"
  }
  log("phone: no firewall rule (UAC declined?); Windows will ask about node.exe instead")
  return "declined"
}
