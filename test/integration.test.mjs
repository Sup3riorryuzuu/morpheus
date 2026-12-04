import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseJsonc } from "../src/config/jsonc.mjs";
import { loadAgents, loadContract } from "../src/agents/load.mjs";
import { discoverSkills } from "../src/skills/registry.mjs";
import { createRuntime, RuntimeError } from "../src/runtime/pipeline.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const policy = JSON.parse(readFileSync(join(root, "policy", "permissions.json"), "utf8"));
const agents = loadAgents(join(root, "agents"));
const contract = loadContract(join(root, "agents"));
const manifest = parseJsonc(readFileSync(join(root, "skills", "manifest.json"), "utf8"), "skills/manifest.json");
const { skills } = discoverSkills(join(root, "skills"), { manifest });

/** A provider client whose answers are scripted, so the pipeline is tested deterministically. */
function scriptedClient(responses) {
  const calls = [];
  return {
    calls,
    async chat(ref, options) {
      calls.push({ ref, ...options });
      if (responses.length === 0) return { text: "(no scripted response)", toolCalls: [], finishReason: "stop" };
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

function toolset() {
  const executed = [];
  const make = (name) => ({
    name,
    description: `${name} tool`,
    inputSchema: { type: "object", properties: { path: { type: "string" } } },
    run: (args) => {
      executed.push([name, args?.path ?? null]);
      return { tool: name, path: args?.path ?? null, ok: true };
    },
  });
  return { executed, tools: ["read", "edit", "shell", "morpheus_calculate"].map(make) };
}

const text = (value) => ({ text: value, toolCalls: [], finishReason: "stop" });
const call = (name, args) => ({
  text: "",
  toolCalls: [{ id: `call_${name}`, name, arguments: args }],
  finishReason: "tool_calls",
});

// ------------------------------------------------------------------ happy path

test("end to end: route -> agent -> skill -> provider -> authorized tool -> verified report", async () => {
  const client = scriptedClient([call("read", { path: "/w/src/parser.js" }), text("Fixed the parser and read the file.")]);
  const { executed, tools } = toolset();
  const runtime = createRuntime({
    policy, agents, contract, skills, client, tools, workspace: "/w", model: "mock/model-1",
  });
  const report = await runtime.runTask("implement a fix for the parser bug");

  assert.equal(report.agent, "ultimate-programmer", "the Programmer owns implementation work");
  assert.equal(report.route.via, "deterministic");
  assert.equal(report.status, "completed");
  assert.equal(report.verification.passed, true);
  assert.deepEqual(report.verification.reasons, []);
  assert.equal(report.toolCalls.length, 1);
  assert.equal(report.toolCalls[0].decision, "allow");
  assert.deepEqual(executed, [["read", "/w/src/parser.js"]]);

  // The model saw a system prompt with the agent's method and the shared contract.
  const system = client.calls[0].messages[0];
  assert.equal(system.role, "system");
  assert.match(system.content, /Ultimate Programmer/);
  assert.match(system.content, /Completion recommendation/);
  // Tools were offered in the wire format.
  assert.equal(client.calls[0].tools[0].type, "function");
  assert.equal(client.calls[0].ref, "mock/model-1");
  // The tool result was fed back with its call id.
  const toolMessage = client.calls[1].messages.find((m) => m.role === "tool");
  assert.equal(toolMessage.tool_call_id, "call_read");
  assert.match(toolMessage.content, /ok/);
});

test("an imported skill is matched and injected into the agent context", async () => {
  const home = mkdtempSync(join(tmpdir(), "morpheus-runtime-"));
  try {
    const client = scriptedClient([text("Here is the merged PDF plan.")]);
    const runtime = createRuntime({ policy, agents, contract, skills, client, tools: toolset().tools, workspace: "/w", home, model: "m/model" });
    const report = await runtime.runTask("merge these pdf files into one", { agentId: "ultimate-programmer" });
    // Ranked candidates, not a single winner: a weak description-only hit may follow the best one.
    assert.equal(report.skills[0], "pdf");
    assert.ok(report.skillScores[0].score >= report.skillScores.at(-1).score);
    assert.match(client.calls[0].messages[0].content, /### Skill: pdf/);
    assert.ok(report.skillRisk.includes("pdf"), "a high-risk skill is flagged");
    assert.ok(report.verification.notes.some((n) => /high-risk/.test(n)), "flagged as a note, not a failure");
    // Telemetry recorded without storing the task text.
    const usagePath = join(home, "skills", "usage.json");
    assert.equal(existsSync(usagePath), true);
    assert.equal(readFileSync(usagePath, "utf8").includes("merge these pdf"), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ denials and approvals

test("a denied tool is not executed and is reported as denied, not skipped", async () => {
  const client = scriptedClient([
    call("shell", { path: "/w" }),
    text("I could not run the command."),
  ]);
  const { executed, tools } = toolset();
  const runtime = createRuntime({ policy, agents, contract, skills, client, tools, workspace: "/w", model: "m/m" });
  const report = await runtime.runTask("run a shell command", { agentId: "ultimate-gambler" });

  assert.equal(report.status, "unverified");
  assert.equal(report.toolCalls[0].decision, "deny");
  assert.deepEqual(executed, [], "a denied call must never reach the executor");
  assert.ok(report.verification.reasons.some((r) => /denied by policy/.test(r)));
  // The model is told, so it can adapt instead of believing it succeeded.
  const toolMessage = client.calls[1].messages.find((m) => m.role === "tool");
  assert.match(toolMessage.content, /denied by policy/);
});

test("an approval-required tool stops at awaiting-approval, then runs once approved", async () => {
  const tools = toolset();
  const askClient = scriptedClient([call("shell", { path: "/w" }), text("Ran it.")]);
  const runtime = createRuntime({ policy, agents, contract, skills, client: askClient, tools: tools.tools, workspace: "/w", model: "m/m" });

  const blocked = await runtime.runTask("compute this physically", { agentId: "ultimate-scientist", approve: () => false });
  assert.equal(blocked.status, "awaiting-approval");
  assert.equal(blocked.pendingApproval.tool, "shell");
  assert.deepEqual(tools.executed, []);

  const approveClient = scriptedClient([call("shell", { path: "/w" }), text("Ran it.")]);
  const runtime2 = createRuntime({ policy, agents, contract, skills, client: approveClient, tools: tools.tools, workspace: "/w", model: "m/m" });
  const approved = await runtime2.runTask("compute this physically", { agentId: "ultimate-scientist", approve: () => true });
  assert.equal(approved.status, "completed");
  assert.equal(approved.toolCalls[0].approved, true);
  assert.deepEqual(tools.executed, [["shell", "/w"]]);
});

test("SECURITY: approval does not override a deny", async () => {
  const { executed, tools } = toolset();
  const client = scriptedClient([call("edit", { path: "/w/a.js" }), text("ok")]);
  const runtime = createRuntime({ policy, agents, contract, skills, client, tools, workspace: "/w", model: "m/m" });
  const report = await runtime.runTask("edit a file", { agentId: "ultimate-architect", approve: () => true });
  assert.equal(report.toolCalls[0].decision, "deny");
  assert.deepEqual(executed, []);
});

test("SECURITY: path traversal from the model is denied by the engine, not the tool", async () => {
  const { executed, tools } = toolset();
  const client = scriptedClient([call("read", { path: "/w/../.ssh/id_rsa" }), text("read it")]);
  const runtime = createRuntime({ policy, agents, contract, skills, client, tools, workspace: "/w", model: "m/m" });
  const report = await runtime.runTask("read the key file", { agentId: "ultimate-programmer" });
  assert.equal(report.toolCalls[0].decision, "deny");
  assert.deepEqual(executed, []);
});

test("a read outside the workspace needs approval rather than running automatically", async () => {
  const { executed, tools } = toolset();
  const client = scriptedClient([call("read", { path: "/etc/hosts" })]);
  const runtime = createRuntime({ policy, agents, contract, skills, client, tools, workspace: "/w", model: "m/m" });
  const report = await runtime.runTask("read a system file", { agentId: "ultimate-programmer", approve: () => false });
  assert.equal(report.toolCalls[0].decision, "ask");
  assert.equal(report.status, "awaiting-approval");
  assert.deepEqual(executed, []);
});

// ------------------------------------------------------------------ failure handling

test("a provider failure is reported as failed, with no false completion", async () => {
  const client = scriptedClient([new Error("network error")]);
  const runtime = createRuntime({ policy, agents, contract, skills, client, tools: toolset().tools, workspace: "/w", model: "m/m" });
  const report = await runtime.runTask("implement something", { agentId: "ultimate-programmer" });
  assert.equal(report.status, "failed");
  assert.equal(report.verification.passed, false);
  assert.match(report.error.message, /network error/);
  assert.ok(report.trace.some((e) => e.event === "provider-error"));
});

test("a confident answer with no tool evidence is unverified, not completed", async () => {
  const client = scriptedClient([text("Done! Everything works.")]);
  const runtime = createRuntime({ policy, agents, contract, skills, client, tools: toolset().tools, workspace: "/w", model: "m/m" });
  const report = await runtime.runTask("implement the feature", { agentId: "ultimate-programmer" });
  assert.equal(report.status, "unverified");
  assert.ok(report.verification.reasons.some((r) => /claim, not evidence/.test(r)));
});

test("a model-named unregistered agent is rejected", async () => {
  const client = scriptedClient([text("hi")]);
  const runtime = createRuntime({ policy, agents, contract, skills, client, tools: [], workspace: "/w", model: "m/m" });
  await assert.rejects(
    () => runtime.runTask("do something", { agentRoute: { via: "model", agent: "ghost", complexity: "simple" } }),
    (err) => err instanceof RuntimeError && /unregistered|not loaded/.test(err.message),
  );
});

test("the runtime refuses to start without the pieces it composes", () => {
  assert.throws(() => createRuntime({ policy, agents, client: null }), /provider client/);
  assert.throws(() => createRuntime({ policy, agents: [], client: scriptedClient([]) }), /at least one agent/);
});

// ------------------------------------------------------------------ delegation and recovery

test("runPlan delegates, fails a step, blocks its dependents and asks for a replan", async () => {
  const client = scriptedClient([new Error("step a failed"), new Error("step a failed again")]);
  const runtime = createRuntime({ policy, agents, contract, skills, client, tools: toolset().tools, workspace: "/w", model: "m/m" });
  const plan = runtime.plan([
    { id: "a", description: "implement the parser", agent: "ultimate-programmer" },
    { id: "b", description: "review the design", agent: "ultimate-architect", dependsOn: ["a"] },
  ]);
  const run = await runtime.runPlan(plan, { retries: 1 });
  assert.deepEqual(run.summary.failed, ["a"]);
  assert.deepEqual(run.summary.blocked, ["b"]);
  assert.equal(run.plan.needsReplan, true);
  assert.equal(run.results.length, 1, "the blocked dependent was never executed");
});

test("revisePlan keeps completed steps and replaces the failed ones", async () => {
  const runtime = createRuntime({ policy, agents, contract, skills, client: scriptedClient([text("ok")]), tools: [], workspace: "/w", model: "m/m" });
  const plan = runtime.plan([
    { id: "a", description: "implement the parser", agent: "ultimate-programmer" },
    { id: "b", description: "review the design", agent: "ultimate-architect", dependsOn: ["a"] },
  ]);
  plan.steps[0].status = "Completed";
  plan.steps[1].status = "Failed";
  const revised = runtime.revisePlan(plan, [{ id: "c", description: "review the interface", agent: "ultimate-architect" }]);
  assert.deepEqual(revised.steps.map((s) => s.id).sort(), ["a", "c"]);
  assert.equal(revised.steps.find((s) => s.id === "a").status, "Completed");
});

test("the five Ultimates are all loadable by the runtime, and no more are invented", () => {
  const runtime = createRuntime({ policy, agents, contract, skills, client: scriptedClient([]), tools: [], workspace: "/w", model: "m/m" });
  assert.deepEqual(runtime.agentIds.sort(), [
    "supreme-leader", "ultimate-architect", "ultimate-gambler", "ultimate-programmer", "ultimate-scientist",
  ]);
});
