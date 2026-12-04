// Streaming execution through the same pipeline.
//
// The transport already produced typed events; what is tested here is that the runtime consumes them
// without a second orchestration path: text accumulates, tool calls are assembled and authorized,
// cancellation is distinguished from failure, a broken connection keeps its partial output, and the
// non-streaming call is still the default.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRuntime } from "../src/runtime/pipeline.mjs";
import { collectStream } from "../src/runtime/stream.mjs";
import { loadAgents, loadContract } from "../src/agents/load.mjs";
import { discoverSkills } from "../src/skills/registry.mjs";
import { parseJsonc } from "../src/config/jsonc.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const policy = JSON.parse(readFileSync(join(root, "policy", "permissions.json"), "utf8"));
const agents = loadAgents(join(root, "agents"));
const contract = loadContract(join(root, "agents"));
const manifest = parseJsonc(readFileSync(join(root, "skills", "manifest.json"), "utf8"), "skills/manifest.json");
const { skills } = discoverSkills(join(root, "skills"), { manifest });

const delta = (text) => ({ type: "text-delta", text });
const toolCall = (name, args, id = `call_${name}`) => ({ type: "tool-call", id, name, arguments: args });
const finish = (reason = "stop") => ({ type: "finish", reason, usage: { completion_tokens: 3 } });

/** A client that can stream scripts of events, and fails loudly if chat() is used. */
function streamClient(scripts) {
  const calls = [];
  return {
    calls,
    async chat() {
      throw new Error("chat() must not be used when streaming is enabled");
    },
    async *stream(ref, options) {
      calls.push({ ref, options });
      const script = scripts.shift() ?? [];
      for (const event of script) {
        // The transport observes the abort signal while reading, like a real fetch body.
        if (options.signal?.aborted) {
          const err = new Error("aborted");
          err.name = "AbortError";
          throw err;
        }
        if (event instanceof Error) throw event;
        yield event;
      }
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
  return { executed, tools: ["read", "edit", "shell"].map(make) };
}

function runtimeWith(client, { streaming = true, streamed, tools } = {}) {
  return createRuntime({
    policy,
    agents,
    contract,
    skills,
    client,
    tools: tools ?? toolset().tools,
    workspace: "/w",
    model: "mock/model-1",
    streaming,
    onEvent: streamed,
  });
}

// ------------------------------------------------------------------ collectStream (the adapter)

test("collectStream reassembles text, tool calls, finish reason and usage", async () => {
  const client = streamClient([
    [delta("Hel"), delta("lo "), toolCall("read", { path: "a.txt" }), finish("tool_calls")],
  ]);
  const seen = [];
  const response = await collectStream(client, "mock/model-1", {
    messages: [{ role: "user", content: "hi" }],
    onDelta: (text) => seen.push(text),
  });
  assert.equal(response.text, "Hello ");
  assert.deepEqual(seen, ["Hel", "lo "]);
  assert.deepEqual(response.toolCalls, [{ id: "call_read", name: "read", arguments: { path: "a.txt" } }]);
  assert.equal(response.finishReason, "tool_calls");
  assert.deepEqual(response.usage, { completion_tokens: 3 });
});

test("collectStream refuses a client that cannot stream instead of silently degrading", async () => {
  await assert.rejects(() => collectStream({}, "m", { messages: [] }), /needs a provider client with stream/);
});

// ------------------------------------------------------------------ the pipeline on a stream

test("streaming run: deltas reach the listener, the tool is authorized and the report is verified", async () => {
  const executed = [];
  const tools = ["read"].map((name) => ({
    name,
    description: "read",
    inputSchema: { type: "object", properties: { path: { type: "string" } } },
    run: (args) => {
      executed.push(args.path);
      return { tool: name, path: args.path, ok: true };
    },
  }));
  const client = streamClient([
    [delta("Let me "), toolCall("read", { path: "/w/src/a.js" }), finish("tool_calls")],
    [delta("It is "), delta("fine."), finish("stop")],
  ]);
  const events = [];
  const runtime = runtimeWith(client, { tools, streamed: (event) => events.push(event) });
  const report = await runtime.runTask("read the parser", { agentId: "ultimate-programmer" });

  assert.equal(report.status, "completed");
  assert.equal(report.streamed, true);
  assert.equal(report.apiCalls, 2);
  assert.equal(report.toolCalls[0].decision, "allow");
  assert.deepEqual(executed, ["/w/src/a.js"]);
  assert.equal(report.text, "It is fine.");
  assert.equal(client.calls.length, 2);
  assert.deepEqual(events.filter((e) => e.event === "text-delta").map((e) => e.text), ["Let me ", "It is ", "fine."]);
  // The tool result went back to the model as a tool message, exactly as on the non-streaming path.
  const toolMessage = client.calls[1].options.messages.find((m) => m.role === "tool");
  assert.equal(toolMessage.tool_call_id, "call_read");
});

test("streaming keeps permission checks: a denied tool is never executed", async () => {
  const client = streamClient([[toolCall("shell", { command: "sudo ls" }), finish("tool_calls")], [delta("no")]]);
  const runtime = runtimeWith(client, { tools: toolset().tools });
  const report = await runtime.runTask("run sudo", { agentId: "supreme-leader" });
  assert.equal(report.toolCalls[0].decision, "deny");
  assert.equal(report.toolCalls[0].ok, false);
});

test("an interrupted stream fails with the partial text it received", async () => {
  const client = streamClient([[delta("Partial "), delta("answer"), new Error("socket hang up")]]);
  const runtime = runtimeWith(client);
  const report = await runtime.runTask("say something", { agentId: "ultimate-programmer" });
  assert.equal(report.status, "failed");
  assert.equal(report.text, "Partial answer");
  assert.equal(report.error.partial, "Partial answer");
  assert.match(report.error.message, /socket hang up/);
  assert.ok(report.verification.reasons.some((reason) => /partial output/.test(reason)));
  assert.equal(report.verification.passed, false);
});

test("cancellation is reported as aborted, not as a failure or a completed task", async () => {
  const controller = new AbortController();
  const client = streamClient([[delta("thinking…"), delta("still thinking"), delta("done")]]);
  let aborted = false;
  const runtime = runtimeWith(client, {
    streamed: (event) => {
      if (event.event === "text-delta" && !aborted) {
        aborted = true;
        controller.abort();
      }
    },
  });
  const report = await runtime.runTask("think forever", { agentId: "ultimate-programmer", signal: controller.signal });
  assert.equal(report.status, "aborted");
  assert.equal(report.verification.passed, false);
  assert.deepEqual(report.verification.reasons, ["aborted"]);
  assert.match(report.text, /thinking/);
});

test("an already-aborted signal makes no provider call", async () => {
  const client = streamClient([[delta("never")]]);
  const controller = new AbortController();
  controller.abort();
  const report = await runtimeWith(client).runTask("nothing", { agentId: "ultimate-programmer", signal: controller.signal });
  assert.equal(report.status, "aborted");
  assert.equal(client.calls.length, 0);
});

// ------------------------------------------------------------------ compatibility

test("streaming is off by default: the same client uses chat()", async () => {
  const calls = [];
  const client = {
    async chat(ref, options) {
      calls.push({ kind: "chat", ref, options });
      return { text: "from chat", toolCalls: [], finishReason: "stop" };
    },
    async *stream() {
      calls.push({ kind: "stream" });
      yield finish();
    },
  };
  const report = await runtimeWith(client, { streaming: false }).runTask("hi", { agentId: "ultimate-programmer" });
  assert.equal(report.text, "from chat");
  assert.equal(report.streamed, false);
  assert.deepEqual(calls.map((call) => call.kind), ["chat"]);
});

test("a client without stream() falls back to chat() instead of failing the task", async () => {
  const calls = [];
  const client = {
    async chat(ref, options) {
      calls.push(options.messages.length);
      return { text: "fallback", toolCalls: [], finishReason: "stop" };
    },
  };
  const report = await runtimeWith(client, { streaming: true }).runTask("hi", { agentId: "ultimate-programmer" });
  assert.equal(report.text, "fallback");
  assert.equal(report.streamed, false);
  assert.equal(calls.length, 1);
});

test("runTask can enable streaming per call without changing the runtime default", async () => {
  const client = streamClient([[delta("per-call"), finish()]]);
  const runtime = runtimeWith(client, { streaming: false });
  const report = await runtime.runTask("hi", { agentId: "ultimate-programmer", streaming: true });
  assert.equal(report.text, "per-call");
  assert.equal(report.streamed, true);
});

// ------------------------------------------------------------------ delegation

test("runPlan forwards the streaming flag and the abort signal to every step", async () => {
  const client = streamClient([
    [toolCall("read", { path: "/w/src/a.js" }), delta("A"), finish("tool_calls")],
    [delta("a done"), finish()],
    [toolCall("read", { path: "/w/src/b.js" }), delta("B"), finish("tool_calls")],
    [delta("b done"), finish()],
  ]);
  // Streaming is off at the runtime level: only the plan's option can turn it on.
  const runtime = runtimeWith(client, { streaming: false });
  const controller = new AbortController();
  const plan = runtime.plan([
    { id: "a", description: "read the parser", agent: "ultimate-programmer" },
    { id: "b", description: "review the design", agent: "ultimate-architect", dependsOn: ["a"] },
  ]);
  const run = await runtime.runPlan(plan, { streaming: true, signal: controller.signal });

  assert.deepEqual(run.summary.completed, ["a", "b"]);
  assert.equal(run.aborted, false);
  assert.equal(client.calls.length, 4);
  for (const call of client.calls) assert.equal(call.options.signal, controller.signal);
  for (const result of run.results) assert.equal(result.report.streamed, true);
});

test("an aborted step cancels the plan instead of retrying it", async () => {
  const controller = new AbortController();
  const client = streamClient([[delta("working"), delta("more")]]);
  const runtime = runtimeWith(client, {
    streamed: (event) => {
      if (event.event === "text-delta") controller.abort();
    },
  });
  const plan = runtime.plan([
    { id: "a", description: "read the parser", agent: "ultimate-programmer" },
    { id: "b", description: "review the design", agent: "ultimate-architect", dependsOn: ["a"] },
  ]);
  const run = await runtime.runPlan(plan, { retries: 3, signal: controller.signal });

  assert.deepEqual(run.summary.cancelled, ["a"]);
  assert.deepEqual(run.summary.blocked, ["b"]);
  assert.equal(run.aborted, true);
  assert.equal(run.results.length, 1);
  assert.equal(client.calls.length, 1, "an aborted step is not retried");
});
