import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compileRuleset, evaluate } from "../src/policy/engine.mjs";
import {
  createMcpClient, resolveChildEnvironment, assertInsideRoots, McpApprovalRequired,
  McpConnectionError, McpTimeoutError, McpClientError,
} from "../src/mcp/client.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name) => join(here, "fixtures", name);
const policy = JSON.parse(readFileSync(join(here, "..", "policy", "permissions.json"), "utf8"));
const shippedRules = compileRuleset(policy, "builder");

const local = (script, extra = {}) => ({
  type: "local",
  command: [process.execPath, script],
  ...extra,
});

async function withClient(options, body) {
  const client = createMcpClient({ name: "fixture", timeoutMs: 5000, ...options });
  try {
    await body(client);
  } finally {
    client.close();
  }
}

// ------------------------------------------------------------------ environment

test("the child receives only the host basics and its declared references", () => {
  const env = { PATH: "/bin", HOME: "/home/u", SECRET_TOKEN: "s3cr3t", MORPHEUS_HOME: "/h" };
  const child = resolveChildEnvironment({ API_TOKEN: "{env:SECRET_TOKEN}" }, env);
  assert.equal(child.PATH, "/bin");
  assert.equal(child.HOME, "/home/u");
  assert.equal(child.API_TOKEN, "s3cr3t", "declared references are substituted");
  assert.equal(child.MORPHEUS_HOME, undefined, "undeclared host variables are not forwarded");
  assert.equal(child.ANYTHING_ELSE, undefined);
});

test("a declared but unset variable refuses to start the server", () => {
  assert.throws(() => resolveChildEnvironment({ NOTION_TOKEN: "{env:NOTION_TOKEN}" }, { PATH: "/bin" }), McpConnectionError);
  assert.throws(() => resolveChildEnvironment({ X: "literal" }, {}), /expected an \{env:VAR\} reference/);
});

test("a spawned server does not receive an undeclared host secret", async () => {
  const env = { ...process.env, MORPHEUS_TEST_SECRET: "leak-canary" };
  await withClient({ server: local(fixture("mcp-fixture-server.mjs")), env, rules: shippedRules }, async (client) => {
    await client.start();
    const result = await client.callTool("env_names", {}, { approved: true });
    assert.match(result.text, /PATH/);
    assert.doesNotMatch(result.text, /MORPHEUS_TEST_SECRET/, "an imported server must not inherit arbitrary host secrets");
  });
});

// ------------------------------------------------------------------ lifecycle and discovery

test("handshake, tool discovery and naming", async () => {
  await withClient({ server: local(fixture("mcp-fixture-server.mjs")), env: process.env, rules: shippedRules }, async (client) => {
    const init = await client.start();
    assert.equal(client.state, "ready");
    assert.equal(init.serverInfo.name, "fixture");
    const tools = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ["fixture_echo", "fixture_env_names", "fixture_explode"]);
    assert.equal(tools.find((t) => t.rawName === "echo").server, "fixture");
    // Second listing is served from the cache, not another round trip.
    assert.equal(await client.listTools(), tools);
  });
});

test("tool execution returns content, text and the authorization decision", async () => {
  const rules = [{ action: "fixture_*", resource: "*", effect: "allow" }];
  await withClient({ server: local(fixture("mcp-fixture-server.mjs")), env: process.env, rules }, async (client) => {
    await client.start();
    const result = await client.callTool("fixture_echo", { text: "ping" });
    assert.equal(result.isError, false);
    assert.equal(result.text, "echo:ping");
    assert.equal(result.decision, "allow");
  });
});

test("a tool that reports isError is passed through, not thrown", async () => {
  const rules = [{ action: "fixture_*", resource: "*", effect: "allow" }];
  await withClient({ server: local(fixture("mcp-fixture-server.mjs")), env: process.env, rules }, async (client) => {
    await client.start();
    const result = await client.callTool("fixture_explode", {});
    assert.equal(result.isError, true);
    assert.match(result.text, /boom/);
  });
});

test("an unknown tool is rejected by name", async () => {
  await withClient({ server: local(fixture("mcp-fixture-server.mjs")), env: process.env }, async (client) => {
    await client.start();
    await assert.rejects(() => client.callTool("fixture_nope", {}, { approved: true }), /has no tool/);
  });
});

// ------------------------------------------------------------------ permissions

test("an unreviewed tool defaults to ask and needs explicit approval", async () => {
  await withClient({ server: local(fixture("mcp-fixture-server.mjs")), env: process.env, rules: shippedRules }, async (client) => {
    await client.start();
    await assert.rejects(
      () => client.callTool("fixture_echo", { text: "x" }),
      (err) => {
        assert.equal(err.name, "McpApprovalRequired");
        assert.equal(err.effect, "ask");
        return true;
      },
    );
    const approved = await client.callTool("fixture_echo", { text: "x" }, { approved: true });
    assert.equal(approved.text, "echo:x");
  });
});

test("SECURITY: approval never overrides a deny", async () => {
  const rules = [{ action: "fixture_*", resource: "*", effect: "deny" }];
  await withClient({ server: local(fixture("mcp-fixture-server.mjs")), env: process.env, rules }, async (client) => {
    await client.start();
    await assert.rejects(
      () => client.callTool("fixture_echo", { text: "x" }, { approved: true }),
      (err) => {
        assert.equal(err.code, "mcp-denied");
        return true;
      },
    );
  });
});

test("the decision goes through the same permission engine as everything else", async () => {
  await withClient({ server: local(fixture("mcp-fixture-server.mjs")), env: process.env, rules: shippedRules, workspace: "/w" }, (client) => {
    assert.equal(client.decide("echo", { path: "/w/a.txt" }).effect, "ask");
    assert.equal(evaluate(shippedRules, { action: "morpheus_calculate", resource: "*" }).effect, "allow");
  });
});

// ------------------------------------------------------------------ filesystem reach

test("SECURITY: paths outside the declared roots are refused after approval too", async () => {
  const roots = [join(here, "..")];
  const server = local(fixture("mcp-fixture-server.mjs"), { roots });
  const rules = [{ action: "fixture_*", resource: "*", effect: "allow" }];
  await withClient({ server, env: process.env, rules, cwd: roots[0] }, async (client) => {
    await client.start();
    await assert.rejects(
      () => client.callTool("fixture_echo", { text: "x", path: process.platform === "win32" ? "C:/Windows/System32/config/SAM" : "/etc/passwd" }, { approved: true }),
      (err) => {
        assert.equal(err.code, "mcp-path-denied");
        return true;
      },
    );
    const inside = await client.callTool("fixture_echo", { text: "x", path: join(roots[0], "policy", "permissions.json") }, { approved: true });
    assert.equal(inside.text, "echo:x");
  });
});

test("assertInsideRoots resolves relative paths against the working directory", () => {
  const base = mkdtempSync(join(tmpdir(), "mcp-roots-"));
  try {
    mkdirSync(join(base, "src"));
    assert.throws(() => assertInsideRoots([base], "../outside.txt", { cwd: base }), /outside the server's allowlist/);
    assert.equal(assertInsideRoots([base], "./src/a.js", { cwd: base }), join(base, "src", "a.js"));
    assert.equal(assertInsideRoots([], "/etc/passwd"), "/etc/passwd", "no roots means no confinement rule");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ failure modes

test("a disabled server cannot be started through the client", () => {
  assert.throws(() => createMcpClient({ name: "stripe", server: { ...local("x.mjs"), disabled: true } }), /is disabled/);
});

test("a remote server is reported as unsupported rather than half-implemented", () => {
  assert.throws(() => createMcpClient({ name: "context7", server: { type: "remote", url: "https://mcp.example/mcp" } }), /only stdio/);
});

test("a server that exits is a connection error that names the stderr tail", async () => {
  const client = createMcpClient({ name: "crash", server: local(fixture("mcp-crash-server.mjs")), timeoutMs: 3000 });
  try {
    await assert.rejects(
      () => client.start(),
      (err) => {
        assert.equal(err.code, "mcp-connection");
        assert.match(err.message, /exited|cannot write|failed/);
        return true;
      },
    );
  } finally {
    client.close();
  }
});

test("a handshake that never answers times out", async () => {
  const client = createMcpClient({ name: "silent", server: local(fixture("mcp-silent-server.mjs")), timeoutMs: 250 });
  try {
    await assert.rejects(() => client.start(), (err) => {
      assert.equal(err.name, "McpTimeoutError");
      assert.match(err.message, /timed out/);
      return true;
    });
  } finally {
    client.close();
  }
});

test("a call after close is refused", async () => {
  const client = createMcpClient({ name: "fixture", server: local(fixture("mcp-fixture-server.mjs")), timeoutMs: 3000 });
  await client.start();
  client.close();
  assert.equal(client.state, "closed");
  await assert.rejects(() => client.callTool("fixture_echo", { text: "x" }, { approved: true }), /closed|not ready/);
});

test("calling before start reports the state instead of crashing", async () => {
  const client = createMcpClient({ name: "fixture", server: local(fixture("mcp-fixture-server.mjs")), timeoutMs: 1000 });
  try {
    await assert.rejects(() => client.listTools(), /not ready \(state idle\)/);
    assert.equal(client.state, "idle");
    assert.ok(new McpTimeoutError("x") instanceof McpClientError);
  } finally {
    client.close();
  }
});
