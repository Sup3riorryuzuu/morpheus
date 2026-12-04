#!/usr/bin/env node
// Test fixture: a minimal MCP server over stdio. Not part of MORPHEUS's runtime.
// It exists so the client can be tested against a REAL spawned process without network access
// and without npx downloads.
import { createInterface } from "node:readline";

const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");

const TOOLS = [
  {
    name: "echo",
    description: "Echo the given text back.",
    inputSchema: { type: "object", properties: { text: { type: "string" }, path: { type: "string" } }, required: ["text"] },
  },
  {
    name: "env_names",
    description: "List the names of the environment variables this process received.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "explode",
    description: "Always throws, to exercise error mapping.",
    inputSchema: { type: "object", properties: {} },
  },
];

createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = message;
  const reply = (result) => send({ jsonrpc: "2.0", id, result });
  const fail = (code, text) => send({ jsonrpc: "2.0", id, error: { code, message: text } });

  if (method === "initialize") {
    return reply({
      protocolVersion: params?.protocolVersion ?? "2025-06-18",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "fixture", version: "1.0.0" },
    });
  }
  if (method === "notifications/initialized") return;
  if (method === "tools/list") return reply({ tools: TOOLS });
  if (method === "tools/call") {
    const tool = params?.name;
    const args = params?.arguments ?? {};
    if (tool === "echo") {
      return reply({ content: [{ type: "text", text: `echo:${args.text ?? ""}` }], isError: false });
    }
    if (tool === "env_names") {
      return reply({ content: [{ type: "text", text: Object.keys(process.env).sort().join(",") }], isError: false });
    }
    if (tool === "explode") {
      return reply({ content: [{ type: "text", text: JSON.stringify({ error: "boom" }) }], isError: true });
    }
    return fail(-32602, `unknown tool ${tool}`);
  }
  if (id !== undefined) fail(-32601, `method not found: ${method}`);
});
