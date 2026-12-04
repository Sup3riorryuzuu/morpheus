import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHandler } from "../src/mcp/handler.mjs";
import { MemoryStore } from "../src/mcp/tools/memory.mjs";

const call = (h, name, args, id = 1) => h({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
const payload = (res) => JSON.parse(res.result.content[0].text);
const mk = () => createHandler({ getMemory: (() => { const m = new MemoryStore(":memory:"); return () => m; })() });

test("initialize negotiates protocol and advertises tools", () => {
  const h = mk();
  const r = h({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
  assert.equal(r.result.protocolVersion, "2024-11-05");
  assert.ok(r.result.capabilities.tools);
  assert.equal(r.result.serverInfo.name, "morpheus");
  assert.equal(h({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "9999" } }).result.protocolVersion, "2025-06-18");
});

test("notifications get no response; ping works", () => {
  const h = mk();
  assert.equal(h({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
  assert.deepEqual(h({ jsonrpc: "2.0", id: 5, method: "ping" }).result, {});
});

test("tools/list exposes schemas for every tool", () => {
  const { tools } = mk()({ jsonrpc: "2.0", id: 1, method: "tools/list" }).result;
  const names = tools.map((t) => t.name);
  for (const n of ["calculate", "expected_value", "sensitivity", "bayes_update", "proportion_interval", "memory_save", "memory_search", "memory_list", "memory_confirm", "memory_delete"]) {
    assert.ok(names.includes(n), n);
  }
  for (const t of tools) {
    assert.equal(t.inputSchema.type, "object");
    assert.ok(t.description.length > 20);
  }
});

test("tools/call runs tools and reports structured errors", () => {
  const h = mk();
  const ok = call(h, "calculate", { expression: "2 + 2 * 3" });
  assert.equal(ok.result.isError, false);
  assert.equal(payload(ok).result, 8);

  const bad = call(h, "calculate", { expression: "1/0" });
  assert.equal(bad.result.isError, true);
  assert.equal(payload(bad).error.type, "CalcError");

  const noBasis = call(h, "expected_value", { outcomes: [{ label: "a", probability: 0.5, value: 1 }, { label: "b", probability: 0.5, value: 0 }] });
  assert.equal(noBasis.result.isError, true);
  assert.match(payload(noBasis).error.message, /probability_basis/);
});

test("protocol errors", () => {
  const h = mk();
  assert.equal(h({ jsonrpc: "2.0", id: 1, method: "nope" }).error.code, -32601);
  assert.equal(h({ id: 1 }).error.code, -32600);
  assert.equal(call(h, "no_such_tool", {}).error.code, -32602);
  assert.equal(h({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "calculate", arguments: [] } }).error.code, -32602);
});

test("SECURITY: unexpected errors do not leak internals", () => {
  const h = createHandler({ getMemory: () => { throw new Error("boom at /secret/path with token abc"); } });
  const r = call(h, "memory_list", {});
  assert.equal(r.result.isError, true);
  assert.doesNotMatch(r.result.content[0].text, /secret|boom|abc/);
  assert.equal(payload(r).error.type, "InternalError");
});

test("memory tools work through the handler", () => {
  const h = mk();
  const saved = payload(call(h, "memory_save", { layer: "project", project: "p1", content: "chose SQLite for state", source: "user" }));
  assert.equal(saved.deduplicated, false);
  assert.equal(payload(call(h, "memory_search", { query: "sqlite", project: "p1" })).results.length, 1);
  assert.equal(payload(call(h, "memory_search", { query: "sqlite" })).results.length, 0);
  const refused = call(h, "memory_save", { layer: "user", content: "token = abcdef123456789", source: "user" });
  assert.equal(refused.result.isError, true);
});

test("END-TO-END over stdio: a real server process speaks MCP", async () => {
  const home = mkdtempSync(join(tmpdir(), "morpheus-e2e-"));
  const server = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "mcp", "server.mjs");
  const child = spawn(process.execPath, ["--no-warnings=ExperimentalWarning", server], { env: { ...process.env, MORPHEUS_HOME: home }, stdio: ["pipe", "pipe", "pipe"] });
  const replies = new Map();
  let buffer = "";
  child.stdout.on("data", (d) => {
    buffer += d;
    let i;
    while ((i = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
      if (line.trim()) { const m = JSON.parse(line); replies.set(m.id, m); }
    }
  });
  const rpc = (msg) => child.stdin.write(JSON.stringify(msg) + "\n");
  const waitFor = async (id) => {
    for (let n = 0; n < 200 && !replies.has(id); n++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(replies.has(id), `no reply for id ${id}`);
    return replies.get(id);
  };
  try {
    rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "0" } } });
    assert.equal((await waitFor(1)).result.serverInfo.name, "morpheus");
    rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
    rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "calculate", arguments: { expression: "sqrt(16) + 1" } } });
    assert.equal(JSON.parse((await waitFor(2)).result.content[0].text).result, 5);
    rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "memory_save", arguments: { layer: "user", content: "e2e persisted fact", source: "tool" } } });
    assert.equal((await waitFor(3)).result.isError, false);
    child.stdin.write("not json\n");
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(replies.get(null).error.code, -32700);
    rpc({ jsonrpc: "2.0", id: 4, method: "tools/list" });
    assert.ok((await waitFor(4)).result.tools.length >= 10);
  } finally {
    child.stdin.end();
    await new Promise((r) => child.on("close", r));
    // The memory written by the server process must have reached disk.
    const reopened = new MemoryStore(join(home, "memory", "morpheus.db"));
    assert.equal(reopened.search({ query: "persisted" }).length, 1);
    reopened.close();
    rmSync(home, { recursive: true, force: true });
  }
});
