// Task graph and task lifecycle for the Supreme Leader's orchestration (spec sections 6 and 10).
// Pure state logic: no model calls, no I/O. The Leader agent proposes plans; this module
// validates them and answers "what can run now?" so execution is verifiable and testable.

export const STEP_STATUS = ["Pending", "Running", "Completed", "Failed", "Blocked", "AwaitingApproval", "Cancelled"];
const TERMINAL = new Set(["Completed", "Failed", "Cancelled"]);

export const TASK_TRANSITIONS = {
  Created: ["Planning", "Cancelled"],
  Planning: ["Running", "Failed", "Cancelled"],
  Running: ["Verifying", "AwaitingApproval", "Blocked", "Failed", "Cancelled"],
  AwaitingApproval: ["Running", "Failed", "Cancelled"],
  Blocked: ["Running", "Failed", "Cancelled"],
  Verifying: ["Completed", "Running", "Failed", "Cancelled"],
  Completed: [],
  Failed: [],
  Cancelled: [],
};

export class PlanError extends Error {
  constructor(message) {
    super(message);
    this.name = "PlanError";
  }
}

/**
 * @param {Array<{id:string, description:string, agent:string, dependsOn?:string[], expectedOutput?:string, maxToolCalls?:number}>} steps
 * @param {{agents: string[], maxSteps?: number}} options registered agent ids; the model may only pick these
 */
export function createPlan(steps, { agents, maxSteps = 50 }) {
  if (!Array.isArray(steps) || steps.length === 0) throw new PlanError("plan needs at least one step");
  if (steps.length > maxSteps) throw new PlanError(`plan has ${steps.length} steps, over the limit of ${maxSteps}`);
  const registered = new Set(agents);
  const ids = new Set();
  for (const s of steps) {
    if (typeof s.id !== "string" || !s.id) throw new PlanError("every step needs a string id");
    if (ids.has(s.id)) throw new PlanError(`duplicate step id "${s.id}"`);
    ids.add(s.id);
    if (typeof s.description !== "string" || !s.description.trim()) throw new PlanError(`step "${s.id}" needs a description`);
    if (!registered.has(s.agent)) throw new PlanError(`step "${s.id}" names unregistered agent "${s.agent}"`);
  }
  for (const s of steps) {
    for (const d of s.dependsOn ?? []) {
      if (!ids.has(d)) throw new PlanError(`step "${s.id}" depends on unknown step "${d}"`);
      if (d === s.id) throw new PlanError(`step "${s.id}" depends on itself`);
    }
  }
  // Kahn's algorithm: reject cycles.
  const indegree = new Map(steps.map((s) => [s.id, (s.dependsOn ?? []).length]));
  const queue = [...indegree].filter(([, n]) => n === 0).map(([id]) => id);
  let visited = 0;
  while (queue.length) {
    const id = queue.shift();
    visited++;
    for (const s of steps) if ((s.dependsOn ?? []).includes(id)) {
      indegree.set(s.id, indegree.get(s.id) - 1);
      if (indegree.get(s.id) === 0) queue.push(s.id);
    }
  }
  if (visited !== steps.length) throw new PlanError("plan has a dependency cycle");

  return {
    steps: steps.map((s) => ({
      id: s.id, description: s.description, agent: s.agent, dependsOn: [...(s.dependsOn ?? [])],
      expectedOutput: s.expectedOutput ?? null, maxToolCalls: s.maxToolCalls ?? null,
      status: "Pending", note: null, approval: null,
    })),
    needsReplan: false,
  };
}

const step = (plan, id) => {
  const s = plan.steps.find((x) => x.id === id);
  if (!s) throw new PlanError(`unknown step "${id}"`);
  return s;
};

/** Steps that can start now: Pending with all dependencies Completed. Independent ones may run in parallel. */
export function readySteps(plan) {
  return plan.steps.filter((s) => s.status === "Pending" && s.dependsOn.every((d) => step(plan, d).status === "Completed"));
}

export function start(plan, id) {
  const s = step(plan, id);
  if (!readySteps(plan).includes(s)) throw new PlanError(`step "${id}" is not ready (status ${s.status}, or dependencies incomplete)`);
  s.status = "Running";
  return plan;
}

export function complete(plan, id, note = null) {
  const s = step(plan, id);
  if (s.status !== "Running") throw new PlanError(`cannot complete step "${id}" from status ${s.status}`);
  s.status = "Completed";
  s.note = note;
  return plan;
}

export function fail(plan, id, reason) {
  const s = step(plan, id);
  if (TERMINAL.has(s.status)) throw new PlanError(`step "${id}" is already ${s.status}`);
  s.status = "Failed";
  s.note = reason;
  blockDependents(plan, id);
  plan.needsReplan = true;
  return plan;
}

/** Stop one step and everything that depends on it. Used when the caller cancels, not when a step fails. */
export function cancel(plan, id, reason = "cancelled") {
  const s = step(plan, id);
  if (TERMINAL.has(s.status)) return plan;
  s.status = "Cancelled";
  s.note = reason;
  blockDependents(plan, id);
  return plan;
}

/** Pause only this step; independent branches keep running. */
export function requestApproval(plan, id, request) {
  const s = step(plan, id);
  if (s.status !== "Running") throw new PlanError(`cannot request approval for step "${id}" from status ${s.status}`);
  s.status = "AwaitingApproval";
  s.approval = { request, decision: null };
  return plan;
}

/** Approve: resume this step (not the plan). Reject: cancel it, block dependents, ask for a replan. */
export function resolveApproval(plan, id, decision) {
  const s = step(plan, id);
  if (s.status !== "AwaitingApproval") throw new PlanError(`step "${id}" is not awaiting approval`);
  if (!["approved", "rejected"].includes(decision)) throw new PlanError('decision must be "approved" or "rejected"');
  s.approval.decision = decision;
  if (decision === "approved") {
    s.status = "Running";
  } else {
    s.status = "Cancelled";
    s.note = "approval rejected";
    blockDependents(plan, id);
    plan.needsReplan = true;
  }
  return plan;
}

function blockDependents(plan, id) {
  for (const s of plan.steps) {
    if (s.dependsOn.includes(id) && !TERMINAL.has(s.status) && s.status !== "Blocked") {
      s.status = "Blocked";
      s.note = `blocked by "${id}"`;
      blockDependents(plan, s.id);
    }
  }
}

/** Replace failed/cancelled/blocked work with new steps; completed steps are kept. */
export function replan(plan, newSteps, options) {
  const kept = plan.steps.filter((s) => s.status === "Completed");
  const keptIds = new Set(kept.map((s) => s.id));
  const fresh = createPlan(
    [...kept.map((s) => ({ ...s, dependsOn: s.dependsOn.filter((d) => keptIds.has(d)) })), ...newSteps],
    options,
  );
  for (const s of fresh.steps) if (keptIds.has(s.id)) s.status = "Completed";
  return fresh;
}

export function isFinished(plan) {
  return plan.steps.every((s) => TERMINAL.has(s.status));
}

export function summary(plan) {
  const group = (st) => plan.steps.filter((s) => s.status === st).map((s) => s.id);
  return {
    completed: group("Completed"), failed: group("Failed"), cancelled: group("Cancelled"),
    blocked: group("Blocked"), awaitingApproval: group("AwaitingApproval"), running: group("Running"), pending: group("Pending"),
    needsReplan: plan.needsReplan,
  };
}

/** Validate a task-level state transition. */
export function transition(from, to) {
  if (!(from in TASK_TRANSITIONS)) throw new PlanError(`unknown task state "${from}"`);
  if (!TASK_TRANSITIONS[from].includes(to)) throw new PlanError(`illegal task transition ${from} -> ${to}`);
  return to;
}
