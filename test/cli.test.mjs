// End-to-end tests for the `morpheus` entry point.
//
// These call `main()` in-process (the same function `bin/morpheus.mjs` calls) with a real provider
// transport pointed at a local HTTP server, so the path under test is the one a user takes:
//
//   argv -> load configuration -> provider client -> createRuntime -> agent -> skill discovery
//        -> provider request (real HTTP) -> permission decision -> tool execution -> verification
//        -> rendering -> exit code
//
// Mocked: the model and the network endpoint (a local OpenAI-compatible server). Not mocked: the
// pipeline, the permission engine, the skill registry, the provider client, the tools, the CLI.
// No test contacts the internet and no real credential exists here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, EXIT } from "../src/cli/main.mjs";
import { createProviderClient } from "../src/providers/client.mjs";

const KEY = "test-key-not-a-real-credential";
const MODEL = "mock/model-1";

async function mockProvider(handler) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : null;
    requests.push({ url: req.url, headers: req.headers, body });
    await handler(req, res, { count: requests.length, body });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseURL: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      }),
  };
}

const json = (res, status, payload) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
};

const providerFor = (baseURL) => [
  {
    id: "mock",
    name: "Mock Provider",
    package: "@opencode/ai/providers/openai-compatible",
    protocol: "openai-compatible",
    baseURL,
    credentials: { env: "MOCK_API_KEY" },
    models: { "model-1": { name: "Model One", limit: { context: 8000, output: 1000 } } },
  },
];

const textBody = (text) => ({ model: "model-1", choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }] });
const toolBody = (name, args) => ({
  model: "model-1",
  choices: [
    {
      message: { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name, arguments: JSON.stringify(args) } }] },
      finish_reason: "tool_calls",
    },
  ],
});

function captured() {
  let text = "";
  return {
    stream: { write: (chunk) => { text += chunk; return true; }, isTTY: false },
    get value() {
      return text;
    },
  };
}

/** A fake child environment: real PATH so spawned commands work, a temp MORPHEUS_HOME, one key. */
function environment(home) {
  return { ...process.env, MORPHEUS_HOME: home, MOCK_API_KEY: KEY };
}

async function runCli(args, { env, cwd, providers, factory }) {
  const out = captured();
  const err = captured();
  const code = await main(args, {
    env,
    cwd,
    providers,
    stdout: out.stream,
    stderr: err.stream,
    interactive: false,
    providerClientFactory: factory ?? (({ providers: registry, env: childEnv }) => createProviderClient({ providers: registry, env: childEnv, sleepImpl: async () => {} })),
  });
  return { code, out: out.value, err: err.value };
}

function workspaceWithFile() {
  const dir = mkdtempSync(join(tmpdir(), "morpheus-cli-"));
  writeFileSync(join(dir, "notes.txt"), "hello from notes");
  return dir;
}

// ------------------------------------------------------------------ entry point

test("cli: --help documents run/doctor/provider and exits 0", async () => {
  const { code, out } = await runCli(["--help"], { env: process.env });
  assert.equal(code, EXIT.ok);
  assert.match(out, /morpheus run "<task>"/);
  assert.match(out, /morpheus doctor/);
  assert.match(out, /morpheus provider check/);
});

test("cli: no command prints usage and exits 2", async () => {
  const { code, out } = await runCli([], { env: process.env });
  assert.equal(code, EXIT.usage);
  assert.match(out, /usage:/);
});

test("cli provider check: local loopback endpoint works without a credential", async () => {
  const server = await mockProvider((req, res, { body }) => {
    if (body.stream) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        'data: {"choices":[{"delta":{"content":"pong"}}]}\n\n' +
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
        "data: [DONE]\n\n",
      );
    } else {
      json(res, 200, textBody("pong"));
    }
  });
  try {
    const local = [{
      id: "local", name: "Local", package: "@opencode/ai/providers/openai-compatible",
      protocol: "openai-compatible", baseURL: server.baseURL,
      models: { "model-1": { name: "Local Model" } },
    }];
    const { code, out, err } = await runCli(
      ["provider", "check", "--model", "local/model-1"],
      { env: process.env, providers: local },
    );
    assert.equal(code, EXIT.ok, `${err}\n${out}`);
    assert.match(out, /no credential required for this loopback endpoint/);
    assert.match(out, /generation/);
    assert.match(out, /streaming/);
    assert.equal(server.requests[0].headers.authorization, undefined);
  } finally {
    await server.close();
  }
});

test("cli: an unknown command exits 2 rather than guessing", async () => {
  const { code, err } = await runCli(["fly"], { env: process.env });
  assert.equal(code, EXIT.usage);
  assert.match(err, /unknown command "fly"/);
});

// ------------------------------------------------------------------ run: the whole chain

test("cli run: task -> agent -> skill discovery -> provider -> policy -> tool -> verification", async () => {
  // State-free script: a conversation without a tool result asks for the file, one with it answers.
  const seenTool = (body) => body.messages.some((message) => message.role === "tool");
  const server = await mockProvider((req, res, { body }) =>
    seenTool(body) ? json(res, 200, textBody("It says: hello from notes")) : json(res, 200, toolBody("read", { path: "notes.txt" })),
  );
  const workspace = workspaceWithFile();
  const home = mkdtempSync(join(tmpdir(), "morpheus-home-"));
  try {
    const { code, out, err } = await runCli(
      ["run", "read notes.txt and tell me what it says", "--agent", "ultimate-programmer", "--json"],
      { env: environment(home), cwd: workspace, providers: providerFor(server.baseURL) },
    );
    assert.equal(code, EXIT.ok, err);
    const report = JSON.parse(out);

    // Route -> agent, with the agent's own ruleset.
    assert.equal(report.agent, "ultimate-programmer");
    assert.equal(report.status, "completed");
    assert.equal(report.verification.passed, true);
    assert.equal(report.model, MODEL);

    // The provider request was real HTTP, authenticated from the environment, with tools offered.
    assert.equal(server.requests.length, 2);
    assert.equal(server.requests[0].headers.authorization, `Bearer ${KEY}`);
    assert.equal(server.requests[0].body.model, "model-1");
    assert.equal(server.requests[0].body.stream, false);
    assert.ok(server.requests[0].body.tools.some((tool) => tool.function.name === "read"));
    assert.ok(server.requests[0].body.tools.some((tool) => tool.function.name === "morpheus_calculate"));

    // The tool ran through the permission engine, and its output reached the model.
    assert.equal(report.toolCalls.length, 1);
    assert.equal(report.toolCalls[0].decision, "allow");
    assert.equal(report.toolCalls[0].ok, true);
    assert.equal(report.toolCalls[0].result.content, "hello from notes");
    const toolMessage = server.requests[1].body.messages.find((message) => message.role === "tool");
    assert.match(toolMessage.content, /hello from notes/);

    // No credential anywhere in what the user sees.
    assert.equal(out.includes(KEY), false, "the API key must never be printed");
    assert.equal(err.includes(KEY), false);
  } finally {
    await server.close();
    rmSync(workspace, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("cli run: progress goes to stderr and the answer to stdout", async () => {
  const server = await mockProvider((req, res) => json(res, 200, textBody("Done.")));
  const workspace = workspaceWithFile();
  const home = mkdtempSync(join(tmpdir(), "morpheus-home-"));
  try {
    const { code, out, err } = await runCli(
      ["run", "read notes.txt", "--agent", "ultimate-programmer"],
      { env: environment(home), cwd: workspace, providers: providerFor(server.baseURL) },
    );
    assert.equal(code, EXIT.unverified);
    assert.match(err, /→ agent ultimate-programmer/);
    assert.match(err, /→ model call 1/);
    assert.match(out, /⚠ unverified/);
    assert.match(out, /claim, not evidence/);
    assert.doesNotMatch(out, /→ agent/);
  } finally {
    await server.close();
    rmSync(workspace, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("cli run: a denied tool is never executed and the run exits 3", async () => {
  const seenTool = (body) => body.messages.some((message) => message.role === "tool");
  const server = await mockProvider((req, res, { body }) =>
    seenTool(body) ? json(res, 200, textBody("I could not run it")) : json(res, 200, toolBody("shell", { command: "sudo ls" })),
  );
  const workspace = workspaceWithFile();
  const home = mkdtempSync(join(tmpdir(), "morpheus-home-"));
  try {
    const { code, out, err } = await runCli(
      ["run", "run sudo ls", "--agent", "supreme-leader", "--json"],
      { env: environment(home), cwd: workspace, providers: providerFor(server.baseURL) },
    );
    assert.equal(code, EXIT.unverified, err);
    const report = JSON.parse(out);
    assert.equal(report.toolCalls[0].decision, "deny");
    assert.equal(report.toolCalls[0].ok, false);
    assert.equal(report.toolCalls[0].result, undefined, "a denied call produced no result");
    assert.ok(report.verification.reasons.some((reason) => /denied by policy/.test(reason)));
  } finally {
    await server.close();
    rmSync(workspace, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("cli run: an `ask` tool stops without approval, and --yes grants it", async () => {
  const seenTool = (body) => body.messages.some((message) => message.role === "tool");
  const server = await mockProvider((req, res, { body }) =>
    seenTool(body) ? json(res, 200, textBody("Node is installed.")) : json(res, 200, toolBody("shell", { command: "node --version" })),
  );
  const workspace = workspaceWithFile();
  const home = mkdtempSync(join(tmpdir(), "morpheus-home-"));
  try {
    const blocked = await runCli(
      ["run", "check the node version", "--agent", "ultimate-programmer", "--json"],
      { env: environment(home), cwd: workspace, providers: providerFor(server.baseURL) },
    );
    assert.equal(blocked.code, EXIT.awaiting);
    const blockedReport = JSON.parse(blocked.out);
    assert.equal(blockedReport.status, "awaiting-approval");
    assert.equal(blockedReport.pendingApproval.tool, "shell");
    assert.equal(blockedReport.toolCalls[0].decision, "ask");
    assert.equal(blockedReport.toolCalls[0].ok, false, "nothing ran without approval");

    const approved = await runCli(
      ["run", "check the node version", "--agent", "ultimate-programmer", "--json", "--yes"],
      { env: environment(home), cwd: workspace, providers: providerFor(server.baseURL) },
    );
    assert.equal(approved.code, EXIT.ok);
    const approvedReport = JSON.parse(approved.out);
    assert.equal(approvedReport.status, "completed");
    assert.equal(approvedReport.toolCalls[0].decision, "ask");
    assert.equal(approvedReport.toolCalls[0].approved, true);
    assert.equal(approvedReport.toolCalls[0].ok, true);
    assert.match(approvedReport.toolCalls[0].result.stdout, /^v\d+\./);
  } finally {
    await server.close();
    rmSync(workspace, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("cli run: a provider failure exits 1 with no false completion", async () => {
  const server = await mockProvider((req, res) => json(res, 500, { error: { message: "overloaded" } }));
  const workspace = workspaceWithFile();
  const home = mkdtempSync(join(tmpdir(), "morpheus-home-"));
  try {
    const { code, out } = await runCli(
      ["run", "do something", "--agent", "ultimate-programmer", "--json"],
      { env: environment(home), cwd: workspace, providers: providerFor(server.baseURL) },
    );
    assert.equal(code, EXIT.failed);
    const report = JSON.parse(out);
    assert.equal(report.status, "failed");
    assert.match(report.error.message, /HTTP 500/);
    assert.equal(report.verification.passed, false);
  } finally {
    await server.close();
    rmSync(workspace, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("cli run: a missing task, unknown agent and missing provider are usage errors", async () => {
  const noTask = await runCli(["run", "--json"], { env: process.env });
  assert.equal(noTask.code, EXIT.usage);
  assert.match(noTask.err, /needs a task/);

  const badAgent = await runCli(["run", "anything", "--agent", "ghost", "--json"], { env: process.env, providers: providerFor("https://x.example/v1") });
  assert.equal(badAgent.code, EXIT.usage);
  assert.match(badAgent.err, /unknown agent "ghost"/);

  const noProviders = await runCli(["run", "anything", "--json"], { env: { ...process.env, MOCK_API_KEY: "" }, providers: [] });
  assert.equal(noProviders.code, EXIT.usage);
  assert.match(noProviders.err, /no providers are configured/);
});

// ------------------------------------------------------------------ doctor and provider check

test("cli doctor: loads every source and states the security boundary", async () => {
  const { code, out } = await runCli(["doctor", "--json"], { env: process.env });
  assert.equal(code, EXIT.ok, out);
  const report = JSON.parse(out);
  assert.ok(report.agents.includes("supreme-leader"));
  assert.equal(report.agents.length, 5);
  assert.equal(report.skills.total, 14);
  assert.ok(report.policy.profiles >= 7);
  assert.deepEqual(report.surfaces.map((surface) => surface.id), ["pipeline", "config", "session", "mcp"]);
  assert.ok(report.providers.length >= 3);
  assert.match(report.providers[0].credential, /^env:/);
  assert.equal(JSON.stringify(report).includes("sk-"), false);
});

test("cli provider check: a real transport against a local endpoint passes every check", async () => {
  const server = await mockProvider((req, res, { body }) => {
    if (body?.stream === true) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"choices":[{"delta":{"content":"po"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":"ng"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n');
      res.end("data: [DONE]\n\n");
      return;
    }
    json(res, 200, textBody("pong"));
  });
  try {
    const { code, out, err } = await runCli(
      ["provider", "check", "--model", MODEL],
      { env: environment(mkdtempSync(join(tmpdir(), "morpheus-home-"))), providers: providerFor(server.baseURL) },
    );
    assert.equal(code, EXIT.ok, err + out);
    assert.match(out, /credential\s+ok/);
    assert.match(out, /request\s+ok/);
    assert.match(out, /generation\s+ok/);
    assert.match(out, /streaming\s+ok/);
    assert.match(out, /5\/5 checks passed/);
    assert.equal(server.requests[0].headers.authorization, `Bearer ${KEY}`);
    assert.match(server.requests[0].url, /\/v1\/chat\/completions$/);
    assert.equal(out.includes(KEY), false);
  } finally {
    await server.close();
  }
});

test("cli provider check: a missing credential is reported, not guessed", async () => {
  const { code, out } = await runCli(["provider", "check", "--model", MODEL], {
    env: { ...process.env, MOCK_API_KEY: "" },
    providers: providerFor("https://x.example/v1"),
  });
  assert.equal(code, EXIT.usage);
  assert.match(out, /credential\s+FAIL/);
  assert.match(out, /MOCK_API_KEY is not set/);
});

test("cli provider check: an authentication failure exits 1 and never echoes the key", async () => {
  const server = await mockProvider((req, res) => json(res, 401, { error: { message: "invalid api key" } }));
  try {
    const { code, out, err } = await runCli(["provider", "check", "--model", MODEL], {
      env: environment(mkdtempSync(join(tmpdir(), "morpheus-home-"))),
      providers: providerFor(server.baseURL),
    });
    assert.equal(code, EXIT.failed);
    assert.match(out, /generation\s+FAIL/);
    assert.match(out, /ProviderAuthError/);
    assert.equal((out + err).includes(KEY), false);
  } finally {
    await server.close();
  }
});

// ------------------------------------------------------------------ streaming through the CLI

const sse = (res, deltas) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const text of deltas) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
  res.end("data: [DONE]\n\n");
};

test("cli run --stream: the answer arrives incrementally and is not printed twice", async () => {
  const server = await mockProvider((req, res) => sse(res, ["Hello ", "from ", "the stream"]));
  const workspace = workspaceWithFile();
  const home = mkdtempSync(join(tmpdir(), "morpheus-home-"));
  try {
    const { code, out, err } = await runCli(
      ["run", "say hello", "--agent", "ultimate-programmer", "--stream"],
      { env: environment(home), cwd: workspace, providers: providerFor(server.baseURL) },
    );
    assert.equal(code, EXIT.unverified, err);
    assert.equal(server.requests[0].body.stream, true, "the request asked for a stream");
    assert.match(out, /Hello from the stream/);
    assert.equal(out.split("Hello from the stream").length - 1, 1, "the streamed text is not reprinted");
    assert.match(err, /streaming/);
    assert.match(out, /⚠ unverified/);
  } finally {
    await server.close();
    rmSync(workspace, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("cli run --stream --json: streaming is presentation only, stdout stays one JSON document", async () => {
  // With --json the CLI must not stream, so the mock answers the way a real provider would for a
  // non-streaming request: a JSON body, not an event stream.
  const server = await mockProvider((req, res, { body }) =>
    body?.stream === true ? sse(res, ["json", " mode"]) : json(res, 200, textBody("json mode")),
  );
  const workspace = workspaceWithFile();
  const home = mkdtempSync(join(tmpdir(), "morpheus-home-"));
  try {
    const { code, out } = await runCli(
      ["run", "say hello", "--agent", "ultimate-programmer", "--stream", "--json"],
      { env: environment(home), cwd: workspace, providers: providerFor(server.baseURL) },
    );
    assert.equal(code, EXIT.unverified);
    const report = JSON.parse(out);
    assert.equal(report.status, "unverified");
    assert.equal(report.streamed, false, "--json disables streaming, so chat() is used");
    assert.equal(server.requests[0].body.stream, false);
  } finally {
    await server.close();
    rmSync(workspace, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("cli run: provider check reports the endpoint it actually used", async () => {
  const server = await mockProvider((req, res, { body }) =>
    body?.stream === true ? sse(res, ["pong"]) : json(res, 200, textBody("pong")),
  );
  try {
    const { out } = await runCli(["provider", "check", "--model", MODEL], {
      env: environment(mkdtempSync(join(tmpdir(), "morpheus-home-"))),
      providers: providerFor(server.baseURL),
    });
    assert.match(out, /\/v1\/chat\/completions/);
    assert.equal(server.requests[0].body.stream, false, "the generation check is a single request");
  } finally {
    await server.close();
  }
});
