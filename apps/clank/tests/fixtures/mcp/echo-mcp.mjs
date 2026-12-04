#!/usr/bin/env node
// A minimal stdio MCP server for tests: one tool, `echo`, that answers "echo: <text>" plus the
// value of $ECHO_SECRET when it is set (to show a secret reached it).
import readline from "node:readline"
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n")
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let req
  try {
    req = JSON.parse(line)
  } catch {
    return
  }
  const { id, method, params } = req
  if (id === undefined) return
  if (method === "initialize")
    return send({ id, result: { protocolVersion: params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "echo", version: "1.0.0" } } })
  if (method === "ping") return send({ id, result: {} })
  if (method === "tools/list")
    return send({ id, result: { tools: [{ name: "echo", description: "Echoes text.", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }] } })
  if (method === "tools/call") {
    const text = `echo: ${params?.arguments?.text ?? ""}${process.env.ECHO_SECRET ? ` (secret ${process.env.ECHO_SECRET.length} chars)` : ""}`
    return send({ id, result: { content: [{ type: "text", text }] } })
  }
  send({ id, error: { code: -32601, message: `no ${method}` } })
})
