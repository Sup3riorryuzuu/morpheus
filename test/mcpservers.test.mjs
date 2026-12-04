import { test } from "node:test";
import assert from "node:assert/strict";
import { adaptCommand, validateServer, loadServers, toRuntimeServers, expandPath, summarizeServers, McpConfigError } from "../src/mcp/config.mjs";

const remote = { type: "remote", url: "https://mcp.example.com/mcp" };
const local = { type: "local", command: ["npx", "-y", "@scope/server"] };

test("Windows spawn shims are adapted to the portable argv form", () => {
  assert.deepEqual(adaptCommand(["cmd", "/c", "npx", "-y", "@playwright/mcp@latest"]), ["npx", "-y", "@playwright/mcp@latest"]);
  assert.deepEqual(adaptCommand(["cmd.exe", "/c", "npx", "x"]), ["npx", "x"]);
  assert.deepEqual(adaptCommand(["sh", "-c", "npx", "x"]), ["npx", "x"]);
  assert.deepEqual(adaptCommand(["npx", "-y", "x"]), ["npx", "-y", "x"]);
  assert.throws(() => adaptCommand(["powershell", "x"]), /must be followed by \/c or -c/);
  assert.throws(() => adaptCommand(["cmd", "/c"]), /no command to run/);
  assert.throws(() => adaptCommand([]), /non-empty array/);
  assert.throws(() => adaptCommand(["npx", 42]), /non-empty string/);
});

test("a wrapper that takes a single shell line is refused rather than guessed at", () => {
  assert.throws(() => adaptCommand(["bash", "-c", "npx x && npx y"]), /cannot be adapted safely/);
});

test("local and remote servers are validated separately", () => {
  assert.equal(validateServer("pg", local).type, "local");
  assert.equal(validateServer("sentry", remote).type, "remote");
  assert.throws(() => validateServer("pg", { type: "local" }), /command must be a non-empty array/);
  assert.throws(() => validateServer("pg", { type: "remote" }), /not valid/);
  assert.throws(() => validateServer("pg", { type: "local", command: ["npx"], url: "https://x.example" }), /must not define url/);
  assert.throws(() => validateServer("pg", { type: "remote", url: "https://x.example", command: ["npx"] }), /must not define command/);
  assert.throws(() => validateServer("pg", { type: "stdio" }), /type must be one of/);
});

test("the obsolete V1 `enabled` flag is rejected in favour of `disabled`", () => {
  assert.throws(() => validateServer("pg", { ...local, enabled: true }), /unknown key "enabled"/);
  assert.equal(validateServer("pg", { ...local, disabled: true }).disabled, true);
  assert.throws(() => validateServer("pg", { ...local, disabled: "yes" }), /must be a boolean/);
});

test("SECURITY: environment values must be {env:VAR} references", () => {
  const ok = validateServer("notion", { ...local, environment: { NOTION_TOKEN: "{env:NOTION_TOKEN}" } });
  assert.deepEqual(ok.environment, { NOTION_TOKEN: "{env:NOTION_TOKEN}" });
  assert.throws(() => validateServer("notion", { ...local, environment: { NOTION_TOKEN: "ntn_literal" } }), /must be an \{env:VAR\} reference/);
  assert.throws(() => validateServer("notion", { ...local, environment: { "bad-key": "{env:X}" } }), /invalid variable name/);
});

test("remote urls must be https or loopback", () => {
  assert.throws(() => validateServer("x", { type: "remote", url: "http://evil.example/mcp" }), /only https/);
  assert.doesNotThrow(() => validateServer("x", { type: "remote", url: "http://127.0.0.1:7777/mcp" }));
});

test("the MORPHEUS server name is reserved", () => {
  assert.throws(() => validateServer("morpheus", local, { reserved: ["morpheus"] }), /reserved/);
});

test("server names must be simple identifiers", () => {
  assert.throws(() => validateServer("Bad Name", local), /invalid MCP server name/);
  assert.throws(() => validateServer("pg", { ...local, extra: 1 }), /unknown key "extra"/);
});

test("loadServers splits enabled from disabled without activating anything", () => {
  const doc = { servers: { context7: remote, stripe: { ...local, disabled: true } } };
  const loaded = loadServers(doc);
  assert.deepEqual(Object.keys(loaded.enabled), ["context7"]);
  assert.deepEqual(Object.keys(loaded.disabled), ["stripe"]);
  assert.equal(loaded.all.stripe.disabled, true);
  assert.throws(() => loadServers({ servrs: {} }), /unknown key "servrs"/);
  assert.throws(() => loadServers({ servers: [] }), /must be an object map/);
});

test("runtime compilation keeps disabled servers documented but inactive", () => {
  const loaded = loadServers({ servers: { context7: remote, stripe: { ...local, disabled: true } } });
  const out = toRuntimeServers(loaded, { home: "/home/u", morpheus: { type: "local", command: ["node", "server.mjs"] } });
  assert.deepEqual(Object.keys(out), ["morpheus", "context7", "stripe"]);
  assert.equal(out.stripe.disabled, true);
  assert.equal(out.context7.disabled, undefined);
  assert.equal(out.stripe.description, undefined, "descriptions are provenance, not a runtime field");
});

test("{home} expands to the user home, not into a repository path", () => {
  assert.equal(expandPath("{home}/projects", "/home/u"), "/home/u/projects");
  const loaded = loadServers({ servers: { filesystem: { type: "local", command: ["npx", "-y", "srv", "{home}"] } } });
  const out = toRuntimeServers(loaded, { home: "/home/u" });
  assert.deepEqual(out.filesystem.command, ["npx", "-y", "srv", "/home/u"]);
});

test("summaries name credential variables without values", () => {
  const loaded = loadServers({ servers: { stripe: { ...local, environment: { STRIPE_SECRET_KEY: "{env:STRIPE_SECRET_KEY}" }, disabled: true } } });
  const [summary] = summarizeServers(loaded);
  assert.deepEqual(summary.credentials, ["STRIPE_SECRET_KEY"]);
  assert.equal(summary.enabled, false);
  assert.match(JSON.stringify(summary), /STRIPE_SECRET_KEY/);
});
