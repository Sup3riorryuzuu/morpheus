import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  createProviderClient, buildRequest, describeRequest, resolveCredential, normalizeResponse,
  isRetryable, toOpenAiTools, isServedLocally, ProviderAuthError, ProviderRequestError, ProviderTransportError,
} from "../src/providers/client.mjs";

const KEY = "test-key-not-a-real-credential";

/** A local OpenAI-compatible mock. Records every request it receives. */
async function mockServer(handler) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push({ url: req.url, headers: req.headers, body: body ? JSON.parse(body) : null });
    await handler(req, res, requests.length);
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

const provider = (baseURL) => ({
  id: "mock",
  name: "Mock",
  package: "@opencode/ai/providers/openai-compatible",
  protocol: "openai-compatible",
  baseURL,
  credentials: { env: "MOCK_API_KEY" },
  models: { "model-1": { name: "Model One", limit: { context: 8000, output: 1000 } } },
});
const env = { MOCK_API_KEY: KEY };
const messages = [{ role: "user", content: "hi" }];
const clientFor = (baseURL, extra = {}) =>
  createProviderClient({ providers: [provider(baseURL)], env, sleepImpl: async () => {}, ...extra });

const okBody = {
  model: "model-1",
  choices: [{ message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 4, completion_tokens: 1 },
};

// ------------------------------------------------------------------ request construction

test("request construction: endpoint, bearer auth, model and body", () => {
  const request = buildRequest([provider("https://api.example.com/v1/")], "mock/model-1", { messages, env });
  assert.equal(request.url, "https://api.example.com/v1/chat/completions");
  assert.equal(request.headers.authorization, `Bearer ${KEY}`);
  assert.equal(request.headers["content-type"], "application/json");
  assert.equal(request.body.model, "model-1");
  assert.equal(request.body.stream, false);
  assert.deepEqual(request.body.messages, messages);
});

test("tools and generation options reach the wire body", () => {
  const tools = toOpenAiTools([{ name: "read", description: "Read a file", inputSchema: { type: "object", properties: { path: { type: "string" } } } }]);
  const request = buildRequest([provider("https://api.example.com/v1")], "mock/model-1", {
    messages, env, tools, temperature: 0.2, maxTokens: 512,
  });
  assert.equal(request.body.tools[0].type, "function");
  assert.equal(request.body.tools[0].function.name, "read");
  assert.equal(request.body.tool_choice, "auto");
  assert.equal(request.body.temperature, 0.2);
  assert.equal(request.body.max_tokens, 512);
});

test("describe() lists header names, never header values", () => {
  const request = buildRequest([provider("https://api.example.com/v1")], "mock/model-1", { messages, env });
  const described = describeRequest(request);
  assert.deepEqual(described.headers, ["content-type", "authorization"]);
  assert.doesNotMatch(JSON.stringify(described), new RegExp(KEY));
});

test("a missing credential is refused before any network call", () => {
  assert.throws(() => resolveCredential(provider("https://x.example/v1"), {}), ProviderAuthError);
  assert.throws(() => buildRequest([provider("https://x.example/v1")], "mock/model-1", { messages, env: {} }), /MOCK_API_KEY is not set/);
});

test("unauthenticated loopback provider sends no Authorization header", async () => {
  const server = await mockServer((req, res) => json(res, 200, okBody));
  try {
    const local = {
      id: "local", name: "Local", package: "@opencode/ai/providers/openai-compatible",
      protocol: "openai-compatible", baseURL: server.baseURL, models: { "model-1": { name: "Model One" } },
    };
    const client = createProviderClient({ providers: [local], env: {} });
    const result = await client.chat("local/model-1", { messages });
    assert.equal(result.text, "hello");
    assert.equal(server.requests[0].headers.authorization, undefined);
  } finally {
    await server.close();
  }
});

test("OpenRouter's builtin provider can use its declared OpenAI-compatible endpoint", () => {
  const openrouter = {
    id: "openrouter", name: "OpenRouter", builtin: true,
    protocol: "openai-compatible", baseURL: "https://openrouter.ai/api/v1",
    credentials: { env: "OPENROUTER_API_KEY" }, models: {},
  };
  const request = buildRequest([openrouter], "openrouter/anthropic/claude-sonnet-4", {
    messages, env: { OPENROUTER_API_KEY: KEY },
  });
  assert.equal(request.url, "https://openrouter.ai/api/v1/chat/completions");
  assert.equal(request.body.model, "anthropic/claude-sonnet-4");
  assert.equal(request.headers.authorization, `Bearer ${KEY}`);
});

test("a builtin provider with no endpoint is not served by this client", () => {
  const builtin = { id: "openrouter", name: "OpenRouter", builtin: true, credentials: { env: "OPENROUTER_API_KEY" }, models: {} };
  assert.equal(isServedLocally([builtin], "openrouter/x"), false);
  assert.throws(() => buildRequest([builtin], "openrouter/x", { messages, env: { OPENROUTER_API_KEY: "k".repeat(20) } }), /built into the runtime/);
});

test("invalid messages and tool schemas are rejected locally", () => {
  const base = [provider("https://x.example/v1")];
  assert.throws(() => buildRequest(base, "mock/model-1", { messages: [], env }), /non-empty array/);
  assert.throws(() => buildRequest(base, "mock/model-1", { messages: [{ role: "wizard", content: "x" }], env }), /role must be one of/);
  assert.throws(() => buildRequest(base, "mock/model-1", { messages, env, tools: [{ type: "function" }] }), /type:"function"/);
});

test("a model the registry does not know is refused", () => {
  assert.throws(() => buildRequest([provider("https://x.example/v1")], "mock/nope", { messages, env }), /unknown model/);
});

// ------------------------------------------------------------------ success and mapping

test("chat: success maps text, usage and finish reason", async () => {
  const server = await mockServer((req, res) => json(res, 200, okBody));
  try {
    const client = clientFor(server.baseURL);
    const result = await client.chat("mock/model-1", { messages });
    assert.equal(result.text, "hello");
    assert.equal(result.finishReason, "stop");
    assert.deepEqual(result.usage, { prompt_tokens: 4, completion_tokens: 1 });
    assert.equal(result.toolCalls.length, 0);
    assert.equal(server.requests[0].url, "/v1/chat/completions");
    assert.equal(server.requests[0].headers.authorization, `Bearer ${KEY}`);
  } finally {
    await server.close();
  }
});

test("chat: tool calls are parsed from JSON arguments", async () => {
  const body = {
    choices: [{
      message: {
        content: "",
        tool_calls: [{ id: "call_9", type: "function", function: { name: "read", arguments: '{"path":"a.txt"}' } }],
      },
      finish_reason: "tool_calls",
    }],
  };
  const server = await mockServer((req, res) => json(res, 200, body));
  try {
    const result = await clientFor(server.baseURL).chat("mock/model-1", { messages });
    assert.equal(result.toolCalls.length, 1);
    assert.deepEqual(result.toolCalls[0], { id: "call_9", name: "read", arguments: { path: "a.txt" }, raw: '{"path":"a.txt"}' });
  } finally {
    await server.close();
  }
});

test("chat: non-JSON tool arguments are a request error, not a silent empty object", () => {
  const body = { choices: [{ message: { content: "", tool_calls: [{ function: { name: "read", arguments: "{not json" } }] }, finish_reason: "tool_calls" }] };
  assert.throws(() => normalizeResponse(body, "mock/model-1"), /not JSON/);
});

test("chat: a response with no choices is an error", () => {
  assert.throws(() => normalizeResponse({}, "mock/model-1"), ProviderRequestError);
});

// ------------------------------------------------------------------ failures and retries

test("401 is an auth error, is not retried, and does not leak the key", async () => {
  const server = await mockServer((req, res) => json(res, 401, { error: { message: "invalid api key" } }));
  try {
    await assert.rejects(
      () => clientFor(server.baseURL).chat("mock/model-1", { messages }),
      (err) => {
        assert.equal(err.name, "ProviderAuthError");
        assert.match(err.message, /HTTP 401/);
        assert.doesNotMatch(err.message, new RegExp(KEY));
        return true;
      },
    );
    assert.equal(server.requests.length, 1, "an auth failure must not be retried");
  } finally {
    await server.close();
  }
});

test("400 is a request error and is not retried", async () => {
  const server = await mockServer((req, res) => json(res, 400, { error: { message: "max_tokens too large" } }));
  try {
    await assert.rejects(() => clientFor(server.baseURL).chat("mock/model-1", { messages }), (err) => {
      assert.equal(err.name, "ProviderRequestError");
      assert.equal(err.status, 400);
      assert.match(err.message, /max_tokens too large/);
      return true;
    });
    assert.equal(server.requests.length, 1);
  } finally {
    await server.close();
  }
});

test("429 is retried and succeeds on the next attempt", async () => {
  const server = await mockServer((req, res, count) =>
    count === 1 ? (res.writeHead(429, { "retry-after": "0", "content-type": "application/json" }), res.end("{}")) : json(res, 200, okBody),
  );
  try {
    const result = await clientFor(server.baseURL).chat("mock/model-1", { messages });
    assert.equal(result.text, "hello");
    assert.equal(server.requests.length, 2);
  } finally {
    await server.close();
  }
});

test("5xx exhausts the retry budget and reports how many attempts were made", async () => {
  const server = await mockServer((req, res) => json(res, 503, { error: { message: "overloaded" } }));
  try {
    await assert.rejects(
      () => clientFor(server.baseURL, { maxRetries: 2 }).chat("mock/model-1", { messages }),
      (err) => {
        assert.equal(err.name, "ProviderTransportError");
        assert.equal(err.attempts, 3);
        assert.match(err.message, /HTTP 503/);
        return true;
      },
    );
    assert.equal(server.requests.length, 3);
  } finally {
    await server.close();
  }
});

test("a timeout aborts the request instead of hanging", async () => {
  const server = await mockServer(() => {
    // never respond
  });
  try {
    await assert.rejects(
      () => clientFor(server.baseURL, { timeoutMs: 60, maxRetries: 0 }).chat("mock/model-1", { messages }),
      (err) => {
        assert.equal(err.name, "ProviderTransportError");
        assert.match(err.message, /timed out/);
        return true;
      },
    );
  } finally {
    await server.close();
  }
});

test("retryable statuses are a documented set", () => {
  for (const status of [408, 429, 500, 502, 503, 504]) assert.equal(isRetryable(status), true, `${status} should retry`);
  for (const status of [400, 401, 403, 404, 422]) assert.equal(isRetryable(status), false, `${status} should not retry`);
});

// ------------------------------------------------------------------ streaming

test("stream: text deltas, assembled tool call and finish event", async () => {
  const chunks = [
    'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"lo "}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read","arguments":"{\\"pa"}}]}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"th\\":\\"a.txt\\"}"}}]}}]}\n\n',
    'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
    "data: [DONE]\n\n",
  ];
  const server = await mockServer((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    // Split mid-block to prove the parser buffers across chunk boundaries.
    res.write(chunks[0] + chunks[1]);
    res.write(chunks[2].slice(0, 20));
    res.write(chunks[2].slice(20) + chunks.slice(3).join(""));
    res.end();
  });
  try {
    const events = [];
    for await (const event of clientFor(server.baseURL).stream("mock/model-1", { messages })) events.push(event);
    const text = events.filter((e) => e.type === "text-delta").map((e) => e.text).join("");
    assert.equal(text, "Hello ");
    const toolCall = events.find((e) => e.type === "tool-call");
    assert.equal(toolCall.name, "read");
    assert.deepEqual(toolCall.arguments, { path: "a.txt" });
    assert.equal(toolCall.id, "call_1");
    const finish = events.find((e) => e.type === "finish");
    assert.equal(finish.reason, "tool_calls");
    assert.equal(server.requests[0].body.stream, true);
  } finally {
    await server.close();
  }
});

test("stream: an HTTP error is raised before any delta is yielded", async () => {
  const server = await mockServer((req, res) => json(res, 403, { error: { message: "no access" } }));
  try {
    const iterator = clientFor(server.baseURL).stream("mock/model-1", { messages });
    await assert.rejects(() => iterator.next(), ProviderAuthError);
  } finally {
    await server.close();
  }
});
