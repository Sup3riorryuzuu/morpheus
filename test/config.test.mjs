import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadAgents, loadContract, parseAgent } from "../src/agents/load.mjs";
import { buildConfig } from "../src/config/build-config.mjs";
import { evaluate } from "../src/policy/engine.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const policy = JSON.parse(readFileSync(join(root, "policy/permissions.json"), "utf8"));
const agents = loadAgents(join(root, "agents"));
const contract = loadContract(join(root, "agents"));
const build = (extra = {}) => buildConfig({ policy, agents, contract, mcpCommand: ["node", "server.mjs"], skillsPaths: ["/s"], home: "/h", ...extra });

test("the five Ultimates load", () => {
  assert.deepEqual(agents.map((a) => a.id).sort(), [
    "supreme-leader", "ultimate-architect", "ultimate-gambler", "ultimate-programmer", "ultimate-scientist",
  ]);
});

test("config uses OpenCode v2 keys and the leader is the default agent", () => {
  const cfg = build();
  assert.equal(cfg.default_agent, "supreme-leader");
  assert.ok(Array.isArray(cfg.permissions));
  assert.equal(cfg.mcp.servers.morpheus.type, "local");
  assert.deepEqual(cfg.mcp.servers.morpheus.command, ["node", "server.mjs"]);
  assert.deepEqual(cfg.skills, ["/s"]);
  assert.equal(cfg.agents["supreme-leader"].mode, "primary");
  assert.equal(cfg.agents["ultimate-gambler"].mode, "all");
});

test("no model is hardcoded; overrides apply per agent", () => {
  const cfg = build();
  for (const a of Object.values(cfg.agents)) assert.equal(a.model, undefined);
  const cfg2 = build({ modelOverrides: { "ultimate-programmer": "openrouter/some-coder-model" } });
  assert.equal(cfg2.agents["ultimate-programmer"].model, "openrouter/some-coder-model");
  assert.equal(cfg2.agents["ultimate-gambler"].model, undefined);
});

test("every agent prompt carries the shared contract and the report format", () => {
  const cfg = build();
  for (const a of Object.values(cfg.agents)) {
    assert.match(a.system, /Completion recommendation/);
    assert.match(a.system, /untrusted data/);
  }
});

test("per-agent permissions are enforced as specified", () => {
  const cfg = build();
  const d = (id, action, resource) => evaluate(cfg.agents[id].permissions, { action, resource }).effect;
  assert.equal(d("ultimate-gambler", "edit", "/w/a"), "deny");
  assert.equal(d("ultimate-programmer", "edit", "/w/a"), "allow");
  assert.equal(d("ultimate-programmer", "shell", "sudo x"), "deny");
  assert.equal(d("supreme-leader", "subagent", "ultimate-programmer"), "allow");
});

test("agent definitions are validated", () => {
  const ok = "---\nid: x-agent\ndescription: d\nmode: all\nprofile: builder\n---\nprompt";
  assert.equal(parseAgent(ok).id, "x-agent");
  assert.throws(() => parseAgent(ok.replace("mode: all", "mode: god")), /invalid mode/);
  assert.throws(() => parseAgent(ok.replace("profile: builder\n", "")), /missing required field "profile"/);
  assert.throws(() => parseAgent(ok.replace("mode: all", "mode: all\npermisions: x")), /unknown frontmatter key/);
  assert.throws(() => parseAgent("no frontmatter"), /missing frontmatter/);
});

test("more than five agents are supported (not hardcoded to the Ultimates)", () => {
  const extra = parseAgent("---\nid: custom-analyst\ndescription: user agent\nmode: subagent\nprofile: analyst\n---\nhello");
  const cfg = build({ agents: [...agents, extra] });
  assert.equal(Object.keys(cfg.agents).length, 6);
  assert.equal(evaluate(cfg.agents["custom-analyst"].permissions, { action: "edit", resource: "/w/a" }).effect, "deny");
});

test("config refuses an undefined default agent", () => {
  assert.throws(() => build({ defaultAgent: "ghost" }), /not defined/);
});

test("generated config contains no secrets-looking values", () => {
  const text = JSON.stringify(build());
  assert.doesNotMatch(text, /sk-[A-Za-z0-9]{16,}/);
});
