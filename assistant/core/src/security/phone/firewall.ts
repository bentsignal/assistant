import { spawn } from "node:child_process"

/**
 * Lets his iPhone reach the phone port through Windows Firewall, once.
 *
 * Core's node.exe lives in a folder per release, and a rule Windows makes
 * from its "allow this app?" prompt is for one program path: it would ask
 * again after every update. So Pair iPhone (he's at the PC, he clicked it)
 * adds one inbound rule for the port instead, on private networks (Windows
 * counts Tailscale as private), through one UAC prompt. Declined: Windows'
 * own prompt is the fallback. Elsewhere than Windows: nothing to do.
 */
export const RULE = (port: number) => `Assistant phone approver (TCP ${port})`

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
  const args = `advfirewall firewall add rule name="${RULE(port)}" dir=in action=allow protocol=TCP localport=${port} profile=private,domain`
  const ps = `Start-Process -FilePath netsh -ArgumentList '${args.replace(/'/g, "''")}' -Verb RunAs -WindowStyle Hidden -Wait`
  log(`phone: asking Windows (UAC) to allow port ${port} on private networks`)
  await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", ps], 120_000)
  if (await hasRule(port)) {
    log(`phone: firewall rule added (${RULE(port)})`)
    return "added"
  }
  log("phone: no firewall rule (UAC declined?); Windows will ask about node.exe instead")
  return "declined"
}
