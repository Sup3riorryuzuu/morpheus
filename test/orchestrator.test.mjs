import { test } from "node:test";
import assert from "node:assert/strict";
import * as P from "../src/orchestrator/plan.mjs";
import { route, validateModelRoute } from "../src/orchestrator/router.mjs";

const agents = ["supreme-leader", "ultimate-scientist", "ultimate-gambler", "ultimate-architect", "ultimate-programmer"];
const opts = { agents };
const sample = () => P.createPlan([
  { id: "research", description: "find the governing equations", agent: "ultimate-scientist" },
  { id: "design", description: "design the simulator", agent: "ultimate-architect", dependsOn: ["research"] },
  { id: "implement", description: "implement it", agent: "ultimate-programmer", dependsOn: ["design"] },
  { id: "uncertainty", description: "analyze uncertainty", agent: "ultimate-gambler", dependsOn: ["research"] },
  { id: "report", description: "write the report", agent: "supreme-leader", dependsOn: ["implement", "uncertainty"] },
], opts);

test("plan validation: agents, dependencies, ids, cycles, size", () => {
  assert.throws(() => P.createPlan([], opts), /at least one/);
  assert.throws(() => P.createPlan([{ id: "a", description: "d", agent: "ghost" }], opts), /unregistered agent "ghost"/);
  assert.throws(() => P.createPlan([{ id: "a", description: "d", agent: "supreme-leader", dependsOn: ["zzz"] }], opts), /unknown step/);
  assert.throws(() => P.createPlan([{ id: "a", description: "d", agent: "supreme-leader" }, { id: "a", description: "d", agent: "supreme-leader" }], opts), /duplicate/);
  assert.throws(() => P.createPlan([{ id: "a", description: "d", agent: "supreme-leader", dependsOn: ["a"] }], opts), /itself/);
  assert.throws(() => P.createPlan([
    { id: "a", description: "d", agent: "supreme-leader", dependsOn: ["b"] },
    { id: "b", description: "d", agent: "supreme-leader", dependsOn: ["a"] },
  ], opts), /cycle/);
  assert.throws(() => P.createPlan([{ id: "a", description: "d", agent: "supreme-leader" }], { agents, maxSteps: 0 }), /over the limit/);
});

test("dependency tracking: ready steps follow completed dependencies; independent steps run in parallel", () => {
  const plan = sample();
  assert.deepEqual(P.readySteps(plan).map((s) => s.id), ["research"]);
  assert.throws(() => P.start(plan, "design"), /not ready/);
  P.start(plan, "research"); P.complete(plan, "research");
  assert.deepEqual(P.readySteps(plan).map((s) => s.id).sort(), ["design", "uncertainty"]);
  P.start(plan, "design"); P.start(plan, "uncertainty"); // parallel
  P.complete(plan, "design"); P.complete(plan, "uncertainty");
  P.start(plan, "implement"); P.complete(plan, "implement");
  assert.deepEqual(P.readySteps(plan).map((s) => s.id), ["report"]);
  P.start(plan, "report"); P.complete(plan, "report");
  assert.ok(P.isFinished(plan));
  assert.equal(P.summary(plan).completed.length, 5);
});

test("approval pauses only the affected branch; approval resumes that step", () => {
  const plan = sample();
  P.start(plan, "research"); P.complete(plan, "research");
  P.start(plan, "design"); P.start(plan, "uncertainty");
  P.complete(plan, "design");
  P.start(plan, "implement");
  P.requestApproval(plan, "implement", { action: "shell", resource: "npm install numpy" });
  assert.equal(plan.steps.find((s) => s.id === "implement").status, "AwaitingApproval");
  // independent work continues
  P.complete(plan, "uncertainty");
  assert.equal(P.summary(plan).awaitingApproval[0], "implement");
  // report is not ready while implement is waiting
  assert.deepEqual(P.readySteps(plan).map((s) => s.id), []);
  P.resolveApproval(plan, "implement", "approved");
  assert.equal(plan.steps.find((s) => s.id === "implement").status, "Running");
  assert.equal(plan.steps.find((s) => s.id === "research").status, "Completed"); // not restarted
  assert.equal(plan.needsReplan, false);
});

test("rejection cancels the step, blocks dependents and requests a replan", () => {
  const plan = sample();
  P.start(plan, "research"); P.complete(plan, "research");
  P.start(plan, "design"); P.complete(plan, "design");
  P.start(plan, "implement");
  P.requestApproval(plan, "implement", { action: "shell", resource: "pip install x" });
  P.resolveApproval(plan, "implement", "rejected");
  const s = P.summary(plan);
  assert.deepEqual(s.cancelled, ["implement"]);
  assert.deepEqual(s.blocked, ["report"]);
  assert.ok(s.needsReplan);
  // replan keeps completed work and offers an alternative
  const next = P.replan(plan, [
    { id: "implement-stdlib", description: "implement using only the standard library", agent: "ultimate-programmer", dependsOn: ["design"] },
    { id: "report2", description: "report", agent: "supreme-leader", dependsOn: ["implement-stdlib"] },
  ], opts);
  assert.equal(next.steps.find((x) => x.id === "research").status, "Completed");
  assert.deepEqual(P.readySteps(next).map((x) => x.id).sort(), ["implement-stdlib", "uncertainty"].filter((id) => next.steps.some((x) => x.id === id)));
  assert.ok(!next.needsReplan);
});

test("a failure is never reported as completion and blocks dependents transitively", () => {
  const plan = sample();
  P.start(plan, "research");
  P.fail(plan, "research", "source unavailable");
  const s = P.summary(plan);
  assert.deepEqual(s.failed, ["research"]);
  assert.deepEqual(s.blocked.sort(), ["design", "implement", "report", "uncertainty"]);
  assert.equal(P.isFinished(plan), false);
  assert.throws(() => P.complete(plan, "research"), /cannot complete/);
});

test("state guards", () => {
  const plan = sample();
  assert.throws(() => P.complete(plan, "research"), /cannot complete/);
  assert.throws(() => P.requestApproval(plan, "research", {}), /cannot request approval/);
  assert.throws(() => P.resolveApproval(plan, "research", "approved"), /not awaiting/);
  assert.throws(() => P.start(plan, "nope"), /unknown step/);
  P.start(plan, "research"); P.requestApproval(plan, "research", {});
  assert.throws(() => P.resolveApproval(plan, "research", "maybe"), /approved/);
});

test("task lifecycle transitions follow the spec state machine", () => {
  assert.equal(P.transition("Created", "Planning"), "Planning");
  assert.equal(P.transition("Running", "AwaitingApproval"), "AwaitingApproval");
  assert.equal(P.transition("AwaitingApproval", "Running"), "Running");
  assert.equal(P.transition("Verifying", "Completed"), "Completed");
  assert.throws(() => P.transition("Running", "Completed"), /illegal/); // must verify first
  assert.throws(() => P.transition("Completed", "Running"), /illegal/);
  assert.throws(() => P.transition("Cancelled", "Running"), /illegal/);
  assert.throws(() => P.transition("Nope", "Running"), /unknown task state/);
});

test("router: simple tasks do not trigger five agents", () => {
  const r = route("calculate the expected value of this bet", { registered: agents });
  assert.deepEqual(r, { complexity: "medium", agent: "ultimate-gambler", via: "deterministic" });
  assert.equal(route("fix the bug in parser.ts", { registered: agents }).agent, "ultimate-programmer");
  assert.equal(route("derive the equation of motion", { registered: agents }).agent, "ultimate-scientist");
  assert.equal(route("hello", { registered: agents }).complexity, "simple");
});

test("router: complex or multi-domain tasks go to the Supreme Leader", () => {
  const r = route("Research a problem, build a model, implement a simulation and analyze the probability of failure", { registered: agents });
  assert.equal(r.agent, "supreme-leader");
  assert.equal(r.complexity, "complex");
  assert.equal(route("implement the parser and derive the equation", { registered: agents }).agent, "supreme-leader");
});

test("router: unregistered agents are never selected; model routes are validated", () => {
  assert.equal(route("compute the odds", { registered: ["supreme-leader"] }).agent, "supreme-leader");
  assert.deepEqual(validateModelRoute({ agent: "ultimate-architect", complexity: "medium" }, { registered: agents }), { complexity: "medium", agent: "ultimate-architect", via: "model" });
  assert.throws(() => validateModelRoute({ agent: "root-shell", complexity: "simple" }, { registered: agents }), /unregistered/);
  assert.throws(() => validateModelRoute({ agent: "supreme-leader", complexity: "huge" }, { registered: agents }), /complexity/);
  assert.throws(() => validateModelRoute("ultimate-gambler", { registered: agents }), /object/);
  assert.throws(() => route("  ", { registered: agents }), /non-empty/);
});
