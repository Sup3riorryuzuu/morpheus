#!/usr/bin/env node
// MORPHEUS MCP server over stdio (newline-delimited JSON-RPC 2.0).
// stdout carries protocol messages only; diagnostics go to stderr.
import { createInterface } from "node:readline";
import { join } from "node:path";
import { homedir } from "node:os";
import { createHandler } from "./handler.mjs";
import { MemoryStore } from "./tools/memory.mjs";

const home = process.env.MORPHEUS_HOME ?? join(homedir(), ".config", "morpheus");
let memory;
const getMemory = () => (memory ??= new MemoryStore(join(home, "memory", "morpheus.db")));
const handle = createHandler({ getMemory });

const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  try {
    const response = handle(message);
    if (response) send(response);
  } catch (err) {
    console.error("[morpheus-mcp] unhandled error:", err?.message);
    if (message?.id !== undefined) send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "Internal error" } });
  }
});
rl.on("close", () => {
  memory?.close();
  process.exit(0);
});
