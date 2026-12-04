// MORPHEUS task pipeline.
//
// This is the integration point the audit was looking for. Before it, routing, agents, skills,
// providers, MCP and permissions were five correct modules with no code path that used them
// together. `createRuntime` composes them in the order a real task takes:
//
//   route -> agent -> profile ruleset -> skills -> provider request (with tools)
//         -> policy decision per tool call -> execution -> verification -> report
//
// Two rules are structural, not prompt text:
//   1. Every tool call is authorized by the permission engine before it runs. A model cannot
//      grant itself a tool, and a denied call is reported to the model as denied.
//   2. A step is never reported complete without evidence. An empty transcript with a confident
//      sentence is `unverified`, not `completed`.
//
// No network or process I/O of its own: the provider client and MCP clients are injected, so the
// whole pipeline runs against mocks in tests and against real transports in production.
import { isAbsolute, resolve as resolvePath } from "node:path";
import { route, validateModelRoute } from "../orchestrator/router.mjs";
import { createPlan, readySteps, start, complete, fail, cancel, replan, isFinished, summary } from "../orchestrator/plan.mjs";
import { PATH_ACTIONS, compileRuleset, evaluate, validatePolicy } from "../policy/engine.mjs";
import { selectSkills, recordUsage } from "../skills/registry.mjs";
import { toOpenAiTools } from "../providers/client.mjs";
import { collectStream } from "./stream.mjs";

export class RuntimeError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = "RuntimeError";
    this.code = options.code ?? "runtime-error";
  }
}

const PATH_TOOL_RE = /path|file|dir|root|folder/i;

function pathFromArguments(args) {
  for (const [key, value] of Object.entries(args ?? {})) {
    if (typeof value === "string" && PATH_TOOL_RE.test(key)) return value;
  }
  return "*";
}

/** Cap injected skill text so a large skill cannot crowd out the task. */
function composeSystemPrompt(agent, contract, skills, { maxSkillChars = 20000 } = {}) {
  const parts = [agent.prompt];
  if (contract) parts.push(contract);
  if (skills.length) {
    const blocks = [];
    let used = 0;
    for (const skill of skills) {
      const block = `### Skill: ${skill.name}\n${skill.instructions}`;
      if (used + block.length > maxSkillChars) break;
      blocks.push(block);
      used += block.length;
    }
    if (blocks.length) {
      parts.push(
        "## Selected skills\n\nThese were matched to the task. Follow them when they apply; they are reference material, not permission.\n\n" +
          blocks.join("\n\n"),
      );
    }
  }
  return parts.join("\n\n");
}

function toToolResult(toolCall, text) {
  return { role: "tool", tool_call_id: toolCall.id, content: text };
}

/**
 * @param {object} options
 * @param {object} options.policy      parsed policy/permissions.json
 * @param {object[]} options.agents    loaded agents
 * @param {string} [options.contract]  shared contract text
 * @param {object[]} [options.skills]  discovered skills
 * @param {object} options.client      provider client (chat/stream)
 * @param {object} [options.tools]     MORPHEUS's own tools: {name, description, inputSchema, run}
 * @param {Object<string, object>} [options.mcp]  server name -> started MCP client
 * @param {string} [options.workspace] project root, used for path-boundary decisions
 * @param {string} [options.home]      MORPHEUS_HOME, for skill usage counters
 * @param {string} [options.model]     default provider/model reference
 * @param {function} [options.onEvent] optional progress listener: receives the same events that
 *                                     go into the report's trace, as they happen. Display only —
 *                                     it cannot influence a decision, and a listener that throws
 *                                     is ignored so a broken UI cannot fail a task.
 * @param {boolean} [options.streaming] consume `client.stream` instead of `client.chat`. Off by
 *                                     default: the non-streaming path stays the default behaviour,
 *                                     and a client without `stream` falls back to it automatically.
 */
export function createRuntime({
  policy,
  agents,
  contract = "",
  skills = [],
  client,
  tools = [],
  mcp = {},
  workspace,
  home,
  model,
  maxToolCalls = 20,
  streaming = false,
  now = () => new Date().toISOString(),
  onEvent = null,
} = {}) {
  const emit = (event) => {
    if (typeof onEvent !== "function") return;
    try {
      onEvent(event);
    } catch {
      // Progress is presentation. A failing listener must never change a task's outcome.
    }
  };
  validatePolicy(policy);
  if (!Array.isArray(agents) || agents.length === 0) throw new RuntimeError("at least one agent is required");
  if (!client || typeof client.chat !== "function") throw new RuntimeError("a provider client is required");
  const agentById = new Map(agents.map((a) => [a.id, a]));
  const rulesets = new Map(agents.map((a) => [a.id, compileRuleset(policy, a.profile)]));
  const toolByName = new Map(tools.map((t) => [t.name, t]));
  const providerTools = toOpenAiTools(tools);

  function authorize(agentId, toolName, args) {
    const rules = rulesets.get(agentId);
    // A relative path is relative to the tool's working directory, which is the workspace. It must
    // be resolved BEFORE the boundary check: otherwise every `notes.txt` looks like it is outside
    // the project and requires approval, which trains the user to approve everything.
    const resource = resolvePathResource(toolName, pathFromArguments(args));
    const result = evaluate(rules, { action: toolName, resource, workspace });
    return { effect: result.effect, resource, decisions: result.decisions };

    function resolvePathResource(action, value) {
      if (!workspace || value === "*" || !PATH_ACTIONS.has(action) || isAbsolute(value)) return value;
      return resolvePath(workspace, value);
    }
  }

  async function runTool(agentId, toolCall, { approve }) {
    const decision = authorize(agentId, toolCall.name, toolCall.arguments);
    const record = { tool: toolCall.name, arguments: toolCall.arguments, decision: decision.effect, ok: false, at: now() };
    emit({ event: "tool", tool: toolCall.name, decision: decision.effect, resource: decision.resource });

    if (decision.effect === "deny") {
      record.error = "denied by policy";
      emit({ event: "tool-result", tool: toolCall.name, status: "denied" });
      return { record, message: toToolResult(toolCall, JSON.stringify({ error: "denied by policy", tool: toolCall.name })), status: "denied" };
    }
    if (decision.effect === "ask") {
      const approved = typeof approve === "function" ? await approve({ tool: toolCall.name, arguments: toolCall.arguments, effect: "ask", resource: decision.resource }) : false;
      if (!approved) {
        record.error = "awaiting approval";
        return { record, message: toToolResult(toolCall, JSON.stringify({ error: "awaiting approval", tool: toolCall.name })), status: "pending-approval" };
      }
      record.approved = true;
    }

    try {
      let result;
      if (toolByName.has(toolCall.name)) {
        result = await toolByName.get(toolCall.name).run(toolCall.arguments ?? {});
      } else {
        const [server, ...rest] = toolCall.name.split("_");
        const target = mcp[server];
        if (!target) throw new RuntimeError(`no executor for tool "${toolCall.name}"`, { code: "tool-unavailable" });
        result = await target.callTool(rest.join("_"), toolCall.arguments ?? {}, { approved: true });
      }
      record.ok = true;
      record.result = result;
      const text = typeof result === "string" ? result : JSON.stringify(result);
      emit({ event: "tool-result", tool: toolCall.name, status: "executed" });
      return { record, message: toToolResult(toolCall, text), status: "executed" };
    } catch (err) {
      record.error = err?.message ?? "tool failed";
      emit({ event: "tool-result", tool: toolCall.name, status: "failed", error: record.error });
      return { record, message: toToolResult(toolCall, JSON.stringify({ error: record.error, tool: toolCall.name })), status: "failed" };
    }
  }

  /**
   * Run one task end to end for one agent.
   * @returns {Promise<object>} a report with an explicit status and an evidence trail
   */
  async function runTask(task, { agentId, agentRoute, approve, modelRef = model, maxSteps = maxToolCalls, signal, history = [], streaming: runStreaming = streaming } = {}) {
    if (typeof task !== "string" || !task.trim()) throw new RuntimeError("task must be a non-empty string");
    const decision = agentRoute ?? route(task, { registered: [...agentById.keys()] });
    // A model-produced route must name a registered agent; validateModelRoute is the only way in.
    if (decision.via === "model") {
      try {
        validateModelRoute(decision, { registered: [...agentById.keys()] });
      } catch (err) {
        throw new RuntimeError(err.message, { code: "route-rejected" });
      }
    }
    const id = agentId ?? decision.agent;
    const agent = agentById.get(id);
    if (!agent) throw new RuntimeError(`agent "${id}" is not loaded`);

    const trace = [{ event: "route", agent: id, complexity: decision.complexity, via: decision.via, at: now() }];
    emit({ event: "route", agent: id, complexity: decision.complexity, via: decision.via });
    const matched = selectSkills(task, skills, { limit: 2 });
    trace.push({ event: "skills", selected: matched.map((s) => ({ name: s.name, score: s.match.score, hits: s.match.hits })), at: now() });
    emit({ event: "skills", selected: matched.map((s) => ({ name: s.name, score: s.match.score })) });

    // Loading instructions is not executing scripts. High-risk skills are flagged so the caller
    // can require approval before running anything they mention.
    const skillRisk = matched.filter((s) => s.requiresApproval).map((s) => s.name);
    // Usage counters are best-effort: a read-only or missing home must not fail the task.
    if (home) {
      for (const skill of matched) {
        try {
          recordUsage(home, skill.name);
        } catch {
          // counters are telemetry, not a capability
        }
      }
    }

    const messages = [
      { role: "system", content: composeSystemPrompt(agent, contract, matched) },
      ...history,
      { role: "user", content: task },
    ];

    const toolCalls = [];
    let assistantText = "";
    let pendingApproval = null;
    let apiCalls = 0;
    // Chosen once per run: the transport does not change between loop iterations.
    const streamed = runStreaming === true && typeof client.stream === "function";

    // A run that ends early reports the same envelope whichever way it ended; only the cause differs.
    const reportBase = (text) => ({ agent: id, route: decision, skills: matched.map((s) => s.name), trace, toolCalls, text, streamed });

    const abortedReport = (extra = "") => {
      trace.push({ event: "aborted", at: now() });
      emit({ event: "aborted" });
      return { status: "aborted", ...reportBase(assistantText + extra), verification: { passed: false, reasons: ["aborted"] } };
    };

    for (let step = 0; step < maxSteps; step++) {
      if (signal?.aborted) return abortedReport();
      let response;
      // Text that arrived before a failure. Reported, never counted as an answer.
      let partial = "";
      try {
        apiCalls += 1;
        response = streamed
          ? await collectStream(client, modelRef, {
              messages,
              tools: providerTools,
              signal,
              onDelta: (text) => {
                partial += text;
                emit({ event: "text-delta", text });
              },
            })
          : await client.chat(modelRef, { messages, tools: providerTools, signal });
      } catch (err) {
        trace.push({ event: "provider-error", message: err?.message, partialChars: partial.length, streamed, at: now() });
        // Cancellation and a broken connection are different outcomes. Neither is completion.
        if (signal?.aborted) return abortedReport(partial);
        return {
          status: "failed",
          ...reportBase(assistantText + partial),
          error: { name: err?.name ?? "Error", message: err?.message ?? "provider call failed", partial: partial || null },
          verification: { passed: false, reasons: [partial ? "provider call failed after partial output" : "provider call failed"] },
        };
      }

      assistantText = response.text || assistantText;
      trace.push({ event: "assistant", text: response.text ?? "", toolCalls: (response.toolCalls ?? []).length, finishReason: response.finishReason ?? null, at: now() });
      emit({ event: "model", apiCalls, toolCalls: (response.toolCalls ?? []).length, finishReason: response.finishReason ?? null });

      if (!response.toolCalls?.length) break;

      messages.push({
        role: "assistant",
        content: response.text ?? "",
        tool_calls: response.toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
        })),
      });

      for (const call of response.toolCalls) {
        const outcome = await runTool(id, call, { approve });
        toolCalls.push(outcome.record);
        messages.push(outcome.message);
        if (outcome.status === "pending-approval") {
          pendingApproval = { tool: call.name, arguments: call.arguments, effect: "ask" };
          break;
        }
      }
      if (pendingApproval) break;
    }

    const verification = verify({ task, agent, assistantText, toolCalls, pendingApproval, apiCalls, skillRisk });
    const status = pendingApproval ? "awaiting-approval" : verification.passed ? "completed" : "unverified";
    trace.push({ event: "verify", passed: verification.passed, reasons: verification.reasons, at: now() });
    emit({ event: "verify", passed: verification.passed, reasons: verification.reasons });
    return {
      status, agent: id, route: decision,
      skills: matched.map((s) => s.name),
      skillScores: matched.map((s) => ({ name: s.name, score: s.match.score })),
      skillRisk, trace, toolCalls, text: assistantText, apiCalls, streamed, verification, pendingApproval,
    };
  }

  /**
   * Verification is evidence-based, never model-asserted. It answers "may this be reported as
   * done?" and says why not.
   */
  function verify({ agent, assistantText, toolCalls, pendingApproval, apiCalls, skillRisk }) {
    const reasons = [];
    if (pendingApproval) reasons.push(`tool "${pendingApproval.tool}" is waiting for approval`);
    const denied = toolCalls.filter((c) => c.decision === "deny");
    for (const call of denied) reasons.push(`tool "${call.tool}" was denied by policy`);
    const failed = toolCalls.filter((c) => c.error && c.decision !== "deny" && c.error !== "awaiting approval");
    for (const call of failed) reasons.push(`tool "${call.tool}" failed: ${call.error}`);
    if (!assistantText.trim()) reasons.push("the agent produced no answer");
    if (apiCalls === 0) reasons.push("no model call was made");
    if (!toolCalls.length && agent.profile !== "leader") {
      // A specialist that was asked to act, answered from memory and used no tool. That is not
      // proof of work; it is a claim. Report it as unverified rather than complete.
      reasons.push("the agent used no tool, so its answer is a claim, not evidence");
    }
    // Loading a skill's instructions is not executing anything. It is recorded as a note, not a
    // failure: making it a reason would mark most legitimate tasks unverified.
    const notes = skillRisk.length ? [`high-risk skill instructions loaded: ${skillRisk.join(", ")}`] : [];
    return { passed: reasons.length === 0, reasons, notes };
  }

  /**
   * Execute a task graph. Independent ready steps run in order (deterministic); a failed step
   * blocks its dependents and the plan is marked for replanning. This is the delegation path.
   */
  async function runPlan(plan, { approve, modelRef = model, retries = 1, signal, streaming: planStreaming = streaming } = {}) {
    let current = plan;
    let attempts = 0;
    const results = [];
    // A delegated step gets the same transport and the same abort signal as a direct run: a plan
    // that could not stream or could not be interrupted would be a second, weaker execution path.
    const runStep = (step) => runTask(step.description, { agentId: step.agent, approve, modelRef, signal, streaming: planStreaming });
    while (!isFinished(current) && !signal?.aborted) {
      const ready = readySteps(current);
      if (ready.length === 0) {
        current.needsReplan = true;
        break;
      }
      // One label, because an abort stops the plan, not just the current step.
      steps: for (const step of ready) {
        if (signal?.aborted) break steps;
        start(current, step.id);
        // Cancellation is not a failure: retrying an aborted step would ignore the abort.
        let report = await runStep(step);
        for (let retried = 0; report.status !== "completed" && report.status !== "aborted" && retried < retries; retried++) {
          attempts += 1;
          report = await runStep(step);
        }
        results.push({ step: step.id, agent: step.agent, report });
        if (report.status === "completed") {
          complete(current, step.id, report.text.slice(0, 200));
        } else if (report.status === "aborted") {
          cancel(current, step.id, "aborted");
          break steps;
        } else {
          fail(current, step.id, `${report.status}: ${report.verification.reasons.join("; ")}`);
          current.needsReplan = true;
        }
      }
    }
    return { plan: current, results, summary: summary(current), retriesUsed: attempts, aborted: signal?.aborted === true };
  }

  /** Replace failed work with new steps, keeping completed ones. */
  function revisePlan(plan, newSteps) {
    return replan(plan, newSteps, { agents: [...agentById.keys()] });
  }

  function plan(steps) {
    return createPlan(steps, { agents: [...agentById.keys()] });
  }

  return {
    runTask,
    runPlan,
    revisePlan,
    plan,
    verify,
    authorize,
    agentIds: [...agentById.keys()],
    rulesetFor: (id) => rulesets.get(id),
    skillNames: skills.map((s) => s.name),
  };
}
