/**
 * The gate in front of her MCP servers (src/mcp/gate.ts): it fetches the
 * real server from Core, relays it, and asks Core about every tools/call.
 * Here over streamable HTTP (JSON and SSE replies); the stdio path is
 * covered by the barge-in and security tests through the scripted brain.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createServer, type Server } from "node:http"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { CORE_DIR } from "../src/config.ts"
import { lineReader, sseReader } from "../src/mcp/gate.ts"

function listen(server: Server): Promise<string> {
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(server.address() as { port: number }).port}`)))
}

async function body(req: import("node:http").IncomingMessage): Promise<any> {
  let s = ""
  for await (const c of req) s += c
  return s ? JSON.parse(s) : {}
}

test("readers split lines and server-sent events across chunk boundaries", () => {
  const lines: string[] = []
  const feed = lineReader((l) => lines.push(l))
  feed('{"a":1}\n{"b"')
  feed(':2}\r\n\n')
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}'])
  const events: [string, string][] = []
  const sse = sseReader((e, d) => events.push([e, d]))
  sse("event: endpoint\ndata: /messages?s=1\n\nda")
  sse('ta: {"x":1}\n\n')
  assert.deepEqual(events, [["endpoint", "/messages?s=1"], ["message", '{"x":1}']])
})

test("an HTTP server behind the gate: relayed both ways, a refused call never reaches it, secrets come from Core", async () => {
  const calls: string[] = []
  let auth = ""
  const mcp = createServer(async (req, res) => {
    const msg = await body(req)
    auth = String(req.headers.authorization ?? "")
    if (msg.id === undefined) return res.writeHead(202).end()
    if (msg.method === "initialize") {
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sess-1" })
      return res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "x" } } }))
    }
    if (msg.method === "tools/call") {
      calls.push(`${msg.params.name}@${req.headers["mcp-session-id"]}`)
      res.writeHead(200, { "content-type": "text/event-stream" })
      return res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: `did ${msg.params.name}` }] } })}\n\n`)
    }
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } }))
  })
  const mcpUrl = await listen(mcp)
  const asked: string[] = []
  const core = createServer(async (req, res) => {
    const b = await body(req)
    res.writeHead(200, { "content-type": "application/json" })
    if (req.headers["x-assistant-token"] !== "tok") return res.end(JSON.stringify({ ok: false, error: "bad token" }))
    if (req.url === "/api/gate/spec") return res.end(JSON.stringify({ ok: true, spec: { type: "http", url: mcpUrl, headers: { Authorization: "Bearer secret" } } }))
    asked.push(`${b.server}/${b.tool}`)
    res.end(JSON.stringify(b.tool === "send_mail" ? { ok: false, error: "Refused by Core: needs his approval." } : { ok: true }))
  })
  const coreUrl = await listen(core)
  const tsx = pathToFileURL(join(CORE_DIR, "node_modules", "tsx", "dist", "loader.mjs")).href
  const gate = spawn(process.execPath, ["--import", tsx, join(CORE_DIR, "src", "mcp", "gate.ts")], {
    env: { ...process.env, ASSISTANT_URL: coreUrl, ASSISTANT_TOKEN: "tok", ASSISTANT_GATE_SERVER: "mailbox" },
    stdio: ["pipe", "pipe", "pipe"],
  })
  const replies = new Map<number, any>()
  gate.stdout.setEncoding("utf8").on("data", lineReader((l) => {
    const m = JSON.parse(l)
    replies.set(m.id, m)
  }))
  const reply = async (id: number) => {
    for (let i = 0; i < 200 && !replies.has(id); i++) await new Promise((r) => setTimeout(r, 25))
    return replies.get(id)
  }
  const send = (m: object) => gate.stdin.write(JSON.stringify(m) + "\n")
  try {
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })
    send({ jsonrpc: "2.0", method: "notifications/initialized" })
    send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_mail", arguments: {} } })
    send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "send_mail", arguments: { to: "x" } } })
    assert.equal((await reply(1))?.result?.serverInfo?.name, "x")
    assert.equal((await reply(2))?.result?.content?.[0]?.text, "did list_mail")
    const refused = await reply(3)
    assert.equal(refused?.result?.isError, true)
    assert.match(refused.result.content[0].text, /needs his approval/)
    assert.deepEqual(calls, ["list_mail@sess-1"], "the refused call never reached the server; the session id was kept")
    assert.deepEqual(asked, ["mailbox/list_mail", "mailbox/send_mail"])
    assert.equal(auth, "Bearer secret", "the header came from Core's spec")
  } finally {
    gate.kill()
    mcp.close()
    core.close()
  }
})
