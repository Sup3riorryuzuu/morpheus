#!/usr/bin/env node
// Real MCP startup probe.
//
// Usage: node scripts/mcp-smoke.mjs --server filesystem [--workspace <dir>] [--json]
//        node scripts/mcp-smoke.mjs --server filesystem --command-json '["node","<path>/dist/index.js"]'
//
// Starts one configured MCP server over real stdio and checks the whole lifecycle the runtime
// depends on: spawn, handshake, tool discovery, authorization (allow / ask / deny), roots
// confinement, execution, and clean shutdown. It also checks two failure paths: a missing
// executable and a server that exits during the handshake.
//
// This contacts nothing outside the machine. It does not read credentials: a server that declares
// {env:VAR} fails to start if the variable is missing, which is reported, not worked around.
//
// Nothing here is destructive: a temporary workspace is created, one file is read, one path outside
// it is refused, and every server is closed.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expandPath, loadServers } from "../src/mcp/config.mjs";
import { createMcpClient, McpApprovalRequired } from "../src/mcp/client.mjs";
import { parseJsonc } from "../src/config/jsonc.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const has = (name) => args.includes(name);

const serverName = flag("--server");
if (!serverName) {
  console.error("usage: mcp-smoke.mjs --server <name> [--workspace <dir>] [--command-json '<json>'] [--json]");
  process.exit(2);
}

const results = [];
const record = (check, ok, detail) => {
  results.push({ check, ok, detail });
  if (!has("--json")) console.log(`${ok ? "ok  " : "FAIL"} ${check.padEnd(22)} ${detail}`);
};

const doc = parseJsonc(readFileSync(join(root, "config", "mcp", "servers.jsonc"), "utf8"), "config/mcp/servers.jsonc");
const { all } = loadServers(doc, { reserved: ["morpheus"] });
const configured = all[serverName];
if (!configured) {
  console.error(`unknown server "${serverName}"; configured: ${Object.keys(all).join(", ")}`);
  process.exit(2);
}
if (configured.disabled && !has("--allow-disabled")) {
  console.error(`server "${serverName}" is disabled in config/mcp/servers.jsonc; enable it or pass --allow-disabled`);
  process.exit(2);
}

const workspace = resolve(flag("--workspace") ?? mkdtempSync(join(tmpdir(), "morpheus-mcp-")));
const ownsWorkspace = !flag("--workspace");
writeFileSync(join(workspace, "probe.txt"), "morpheus mcp probe\n");

// The roots are the property under test: an override changes the command, never the reach.
const roots = (configured.roots ?? []).map((r) => expandPath(r, homedir(), { workspace }));
const command = flag("--command-json") ? JSON.parse(flag("--command-json")) : configured.command;
const server = { ...configured, roots, command: [...command, ...roots] };

const base = { server, name: serverName, workspace, cwd: workspace, timeoutMs: 20000 };
const allowAll = [{ action: `${serverName}_*`, resource: "*", effect: "allow" }];

async function withClient(rules, fn) {
  const client = createMcpClient({ ...base, rules });
  try {
    await client.start();
    await fn(client);
  } finally {
    client.close();
  }
}

try {
  // 1. startup + handshake + discovery + execution, all allowed
  await withClient(allowAll, async (client) => {
    record("handshake", client.state === "ready", `state=${client.state}`);
    const tools = await client.listTools();
    record("tool discovery", tools.length > 0, `${tools.length} tools: ${tools.slice(0, 6).map((t) => t.name).join(", ")}${tools.length > 6 ? ", …" : ""}`);
    const allowed = tools.find((t) => t.rawName === "list_allowed_directories");
    if (allowed) {
      const result = await client.callTool("list_allowed_directories", {});
      const text = result.text.replace(/\s+/g, " ").slice(0, 200);
      // The server reports the roots it was given. They must be the workspace we passed, not the
      // home directory the migrated config used to expose (the parent has to be refused separately,
      // see the roots-confinement check below).
      const confined = text.toLowerCase().includes(workspace.toLowerCase());
      record("roots reported", result.isError === false && confined, text);
    }
    const read = await client.callTool("read_file", { path: join(workspace, "probe.txt") });
    record("execution", read.isError === false && read.text.includes("morpheus mcp probe"), read.text.trim().slice(0, 60));
    record("namespacing", read.tool === `${serverName}_read_file`, read.tool);
  });

  // 2. authorization: an empty ruleset asks, approval runs it
  await withClient([], async (client) => {
    const decision = client.decide("read_file", { path: join(workspace, "probe.txt") });
    record("unknown action → ask", decision.effect === "ask", `effect=${decision.effect}`);
    const deniedWithoutApproval = await client
      .callTool("read_file", { path: join(workspace, "probe.txt") })
      .then(() => "ran")
      .catch((err) => (err instanceof McpApprovalRequired ? "refused" : `${err.name}: ${err.message}`));
    record("approval required", deniedWithoutApproval === "refused", deniedWithoutApproval);
    const approved = await client.callTool("read_file", { path: join(workspace, "probe.txt") }, { approved: true });
    record("approval executes", approved.isError === false, approved.text.trim().slice(0, 40));
  });

  // 3. authorization: deny is final, approval cannot relax it
  await withClient([{ action: `${serverName}_read_file`, resource: "*", effect: "deny" }], async (client) => {
    const outcome = await client
      .callTool("read_file", { path: join(workspace, "probe.txt") }, { approved: true })
      .then(() => "ran")
      .catch((err) => err.code ?? err.name);
    record("deny not overridable", outcome === "mcp-denied", String(outcome));
  });

  // 4. roots confinement: a path outside the allowlist is refused before the server sees it
  await withClient(allowAll, async (client) => {
    const outside = join(dirname(workspace), "outside-probe.txt");
    const outcome = await client
      .callTool("read_file", { path: outside }, { approved: true })
      .then(() => "ran")
      .catch((err) => err.code ?? err.name);
    record("roots confinement", outcome === "mcp-path-denied", String(outcome));
  });

  // 5. clean shutdown: the client reports closed and the child is gone
  const closing = createMcpClient({ ...base, rules: allowAll });
  await closing.start();
  closing.close();
  await new Promise((r) => setTimeout(r, 120));
  record("clean shutdown", closing.state === "closed", `state=${closing.state}`);

  // 6. failure recovery: a missing executable
  const missing = createMcpClient({ ...base, rules: allowAll, server: { ...server, command: ["morpheus-definitely-not-a-binary-xyz"] } });
  const missingOutcome = await missing
    .start()
    .then(() => "started")
    .catch((err) => `${err.name}: ${/not found/.test(err.message) ? "names the executable" : err.message}`);
  record("missing executable", /McpConnectionError/.test(missingOutcome), missingOutcome);

  // 7. failure recovery: a server that exits during the handshake
  const crash = createMcpClient({
    ...base,
    rules: allowAll,
    server: { ...server, command: ["node", join(root, "test", "fixtures", "mcp-crash-server.mjs")] },
  });
  const crashOutcome = await crash
    .start()
    .then(() => "started")
    .catch((err) => `${err.name}/${err.code}`);
  crash.close();
  record("crash during handshake", /McpConnectionError/.test(crashOutcome), crashOutcome);
} finally {
  if (ownsWorkspace) rmSync(workspace, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
if (has("--json")) {
  process.stdout.write(JSON.stringify({ server: serverName, command: server.command.join(" "), workspace, results, passed: results.length - failed.length, total: results.length }, null, 2) + "\n");
} else {
  console.log(`\n${results.length - failed.length}/${results.length} checks passed (${serverName})`);
}
process.exit(failed.length ? 1 : 0);
