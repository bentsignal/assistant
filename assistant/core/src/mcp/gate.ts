/**
 * The gate in front of one of her own MCP servers (stdio MCP to the brain).
 * The brain's harness starts this instead of the server; it fetches the real
 * server from Core (POST $ASSISTANT_URL/api/gate/spec, with Core's per-run
 * token), starts or connects to it, and relays every message both ways,
 * except that each `tools/call` first asks Core (POST /api/gate) whether it
 * may run: Shawn's voice for the turn, and his approval when the call is
 * sensitive (src/security). A refused call never reaches the server; the
 * brain gets Core's reason as the tool's error. Core decides; this only asks.
 *
 * Transports: stdio (a child process, lines relayed), streamable HTTP (each
 * message POSTed, JSON or SSE replies), and legacy SSE (a GET stream plus
 * POSTs to the endpoint it names). Kept dependency-free so it starts fast.
 */
import { spawn, type ChildProcess } from "node:child_process"

const ASSISTANT_URL = process.env.ASSISTANT_URL ?? "http://127.0.0.1:7313"
const TOKEN = process.env.ASSISTANT_TOKEN ?? ""
const SERVER = process.env.ASSISTANT_GATE_SERVER ?? ""

type Spec =
  | { type: "stdio"; command: string; args: string[]; env: Record<string, string> }
  | { type: "http"; url: string; headers: Record<string, string> }
  | { type: "sse"; url: string; headers: Record<string, string> }

function out(msg: unknown) {
  process.stdout.write(JSON.stringify(msg) + "\n")
}

function log(line: string) {
  process.stderr.write(`[gate ${SERVER}] ${line}\n`)
}

async function core(path: string, body: unknown): Promise<any> {
  const res = await fetch(`${ASSISTANT_URL}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-assistant-token": TOKEN },
    body: JSON.stringify(body),
  })
  return res.json()
}

/** Core's answer for one tools/call: null to relay it, or the refusal. */
export async function ask(server: string, msg: any, post: (path: string, body: unknown) => Promise<any> = core): Promise<string | null> {
  try {
    const r = await post("/api/gate", { server, tool: String(msg?.params?.name ?? ""), args: msg?.params?.arguments ?? {} })
    return r?.ok ? null : String(r?.error ?? "Refused by Core.")
  } catch (err) {
    return `Refused: Assistant's Core couldn't be asked whether this may run (${(err as Error).message}).`
  }
}

/** The JSON-RPC result a refused call gets. */
export function refusal(id: unknown, text: string) {
  return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError: true } }
}

/** Splits a stream of text into lines (the stdio transport). */
export function lineReader(onLine: (line: string) => void): (chunk: string) => void {
  let buf = ""
  return (chunk) => {
    buf += chunk
    let i: number
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, "")
      buf = buf.slice(i + 1)
      if (line.trim()) onLine(line)
    }
  }
}

/** Server-sent events: calls `onEvent(event, data)` for each complete event. */
export function sseReader(onEvent: (event: string, data: string) => void): (chunk: string) => void {
  let buf = ""
  let event = ""
  let data: string[] = []
  return (chunk) => {
    buf += chunk
    let i: number
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, "")
      buf = buf.slice(i + 1)
      if (line === "") {
        if (data.length) onEvent(event || "message", data.join("\n"))
        event = ""
        data = []
      } else if (line.startsWith("event:")) event = line.slice(6).trim()
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""))
    }
  }
}

interface Upstream {
  send(line: string, msg: any): void
}

function stdioUpstream(spec: Extract<Spec, { type: "stdio" }>): Upstream {
  const child: ChildProcess = spawn(spec.command, spec.args, {
    env: { ...process.env, ...spec.env, ASSISTANT_TOKEN: "", ASSISTANT_GATE_SERVER: "" },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  })
  child.on("error", (err) => {
    log(`couldn't start: ${err.message}`)
    process.exit(1)
  })
  child.on("exit", (code) => process.exit(code ?? 0))
  child.stdout!.pipe(process.stdout)
  child.stderr!.pipe(process.stderr)
  child.stdin!.on("error", () => {})
  process.on("exit", () => {
    try {
      child.kill()
    } catch {}
  })
  return { send: (line) => void child.stdin!.write(line + "\n") }
}

function httpUpstream(spec: Extract<Spec, { type: "http" }>): Upstream {
  let session: string | null = null
  let chain = Promise.resolve()
  const headers = () => ({
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...spec.headers,
    ...(session ? { "mcp-session-id": session } : {}),
  })
  const post = async (line: string, msg: any) => {
    try {
      const res = await fetch(spec.url, { method: "POST", headers: headers(), body: line })
      const sid = res.headers.get("mcp-session-id")
      if (sid) session = sid
      if (!res.ok && msg?.id !== undefined) {
        const text = await res.text().catch(() => "")
        return out({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: `HTTP ${res.status} ${text.slice(0, 200)}` } })
      }
      const type = res.headers.get("content-type") ?? ""
      if (!res.body) return
      const decoder = new TextDecoder()
      if (type.includes("text/event-stream")) {
        const feed = sseReader((event, data) => {
          if (event === "message" && data.trim()) process.stdout.write(data.trim() + "\n")
        })
        for await (const chunk of res.body as any) feed(decoder.decode(chunk, { stream: true }))
        feed("\n\n")
      } else {
        const text = (await res.text()).trim()
        if (!text) return
        const v = JSON.parse(text)
        for (const m of Array.isArray(v) ? v : [v]) out(m)
      }
    } catch (err) {
      if (msg?.id !== undefined) out({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: (err as Error).message } })
    }
  }
  return {
    send: (line, msg) => {
      // initialize must land first (it brings the session id); later messages may overlap.
      if (msg?.method === "initialize") chain = chain.then(() => post(line, msg))
      else void chain.then(() => post(line, msg))
    },
  }
}

function sseUpstream(spec: Extract<Spec, { type: "sse" }>): Upstream {
  let endpoint: string | null = null
  const waiting: string[] = []
  const deliver = (line: string) =>
    fetch(endpoint!, { method: "POST", headers: { "content-type": "application/json", ...spec.headers }, body: line }).catch((err) => log(`post failed: ${err.message}`))
  void (async () => {
    try {
      const res = await fetch(spec.url, { headers: { accept: "text/event-stream", ...spec.headers } })
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)
      const decoder = new TextDecoder()
      const feed = sseReader((event, data) => {
        if (event === "endpoint") {
          endpoint = new URL(data.trim(), spec.url).href
          for (const l of waiting.splice(0)) void deliver(l)
        } else if (event === "message" && data.trim()) process.stdout.write(data.trim() + "\n")
      })
      for await (const chunk of res.body as any) feed(decoder.decode(chunk, { stream: true }))
      throw new Error("the stream ended")
    } catch (err) {
      log(`SSE stream: ${(err as Error).message}`)
      process.exit(1)
    }
  })()
  return {
    send: (line) => {
      if (endpoint) void deliver(line)
      else waiting.push(line)
    },
  }
}

function main() {
  // Messages that arrive before the server is up wait for it, in order.
  let up: Upstream | null = null
  const early: [string, any][] = []
  const send = (line: string, msg: any) => (up ? up.send(line, msg) : early.push([line, msg]))
  process.stdin.setEncoding("utf8")
  process.stdin.on(
    "data",
    lineReader((line) => {
      let msg: any
      try {
        msg = JSON.parse(line)
      } catch {
        return send(line, null)
      }
      if (msg?.method !== "tools/call" || msg.id === undefined) return send(line, msg)
      void ask(SERVER, msg).then((no) => (no ? out(refusal(msg.id, no)) : send(line, msg)))
    }),
  )
  process.stdin.on("end", () => process.exit(0))
  void core("/api/gate/spec", { server: SERVER })
    .catch((err: Error) => ({ ok: false, error: err.message }))
    .then((r: any) => {
      if (!r?.ok) {
        log(`no server to gate: ${r?.error ?? "unknown"}`)
        process.exit(1)
      }
      const spec = r.spec as Spec
      up = spec.type === "stdio" ? stdioUpstream(spec) : spec.type === "http" ? httpUpstream(spec) : sseUpstream(spec)
      for (const [line, msg] of early.splice(0)) up.send(line, msg)
    })
}

if (SERVER) main()
