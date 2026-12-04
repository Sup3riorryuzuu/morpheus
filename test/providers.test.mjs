import { test } from "node:test";
import assert from "node:assert/strict";
import {
  validateProvider, validateRegistry, parseModelRef, formatModelRef, resolveModel,
  listModels, toRuntimeProviders, summarizeProviders, assertEndpoint, ProviderError,
} from "../src/providers/registry.mjs";

const custom = {
  id: "gw",
  name: "Gateway",
  package: "@opencode/ai/providers/openai-compatible",
  protocol: "openai-compatible",
  baseURL: "https://gw.example.com/v1",
  credentials: { env: "GW_API_KEY" },
  models: {
    "coder-1": { name: "Coder 1", limit: { context: 200000, output: 16000 }, capabilities: { tools: true, streaming: true }, role: "coding" },
    "reason:free": { name: "Reasoner (free)" },
  },
};
const builtin = { id: "openrouter", name: "OpenRouter", builtin: true, credentials: { env: "OPENROUTER_API_KEY" }, models: {} };

test("a well-formed custom provider validates", () => {
  assert.doesNotThrow(() => validateProvider(structuredClone(custom)));
});

test("a builtin provider needs no package, protocol or baseURL", () => {
  assert.doesNotThrow(() => validateProvider(structuredClone(builtin)));
});

test("credential-free providers are allowed only on HTTP loopback endpoints", () => {
  const local = {
    id: "local", name: "Local Ollama", package: "@opencode/ai/providers/openai-compatible",
    protocol: "openai-compatible", baseURL: "http://127.0.0.1:11434/v1", models: {},
  };
  assert.doesNotThrow(() => validateProvider(local));
  assert.throws(() => validateProvider({ ...local, baseURL: "https://api.example.com/v1" }), /credentials.env is required/);
  assert.throws(() => validateProvider({ ...local, baseURL: "http://192.168.1.10:11434/v1" }), /only https/);
});

test("OpenRouter's builtin definition also exposes its OpenAI-compatible endpoint to MORPHEUS", () => {
  const provider = {
    id: "openrouter", name: "OpenRouter", builtin: true,
    protocol: "openai-compatible", baseURL: "https://openrouter.ai/api/v1",
    credentials: { env: "OPENROUTER_API_KEY" }, models: {},
  };
  assert.doesNotThrow(() => validateProvider(provider));
  assert.equal(resolveModel([provider], "openrouter/anthropic/claude-sonnet-4").catalogue, "provider");
});

test("a non-builtin provider must declare package, protocol and baseURL", () => {
  const p = structuredClone(custom);
  delete p.baseURL;
  assert.throws(() => validateProvider(p), /baseURL/);
});

test("SECURITY: inline credential shapes are rejected", () => {
  for (const value of ["sk-abcdefghijklmnopqrstuvwx", "sk-or-v1-abcdefghijklmnopqrstuvwx", "Bearer abcdefghijklmnopqrstuvwxyz", "AKIAIOSFODNN7EXAMPLE"]) {
    const p = structuredClone(custom);
    p.credentials.env = value;
    assert.throws(() => validateProvider(p), ProviderError);
  }
  const p = structuredClone(custom);
  p.headers = { Authorization: "Bearer abcdefghijklmnopqrstuvwxyz" };
  assert.throws(() => validateProvider(p), /inline credential/);
});

test("credentials must be an environment variable NAME; storing a value is impossible", () => {
  const p = structuredClone(custom);
  p.credentials = { value: "secret" };
  assert.throws(() => validateProvider(p), /unknown key "value"/);
  const q = structuredClone(custom);
  q.credentials = { env: "lowercase" };
  assert.throws(() => validateProvider(q), /environment variable name/);
  const r = structuredClone(custom);
  delete r.credentials;
  assert.throws(() => validateProvider(r), /credentials\.env is required/);
});

test("unresolved template placeholders and fake packages are rejected", () => {
  const p = structuredClone(custom);
  p.baseURL = "https://PLACEHOLDER.example.com/v1";
  assert.throws(() => validateProvider(p), /PLACEHOLDER/);
  const q = structuredClone(custom);
  q.package = "@PLACEHOLDER/pkg";
  assert.throws(() => validateProvider(q), /real package/);
});

test("only https (or loopback http) endpoints are accepted", () => {
  assert.equal(assertEndpoint("https://api.example.com/v1", "u"), "https://api.example.com/v1");
  assert.equal(assertEndpoint("http://127.0.0.1:11434/v1", "u"), "http://127.0.0.1:11434/v1");
  assert.equal(assertEndpoint("http://localhost:8080/v1", "u"), "http://localhost:8080/v1");
  assert.throws(() => assertEndpoint("http://api.example.com/v1", "u"), /only https/);
  assert.throws(() => assertEndpoint("ftp://x.example.com", "u"), /only https/);
  assert.throws(() => assertEndpoint("not a url", "u"), /not a valid URL/);
});

test("model metadata is validated, not trusted", () => {
  const bad = structuredClone(custom);
  bad.models["coder-1"].limit = { context: -1 };
  assert.throws(() => validateProvider(bad), /positive integer/);
  const bad2 = structuredClone(custom);
  bad2.models["coder-1"].capabilities = { tools: "yes" };
  assert.throws(() => validateProvider(bad2), /must be a boolean/);
  const bad3 = structuredClone(custom);
  bad3.models["coder-1"].role = "wizard";
  assert.throws(() => validateProvider(bad3), /role must be one of/);
  const bad4 = structuredClone(custom);
  bad4.models["coder-1"].nope = 1;
  assert.throws(() => validateProvider(bad4), /unknown key "nope"/);
});

test("duplicate and reserved provider ids are rejected", () => {
  assert.throws(() => validateRegistry([structuredClone(custom), structuredClone(custom)]), /duplicate provider id/);
  assert.throws(() => validateRegistry([structuredClone(custom)], { reserved: ["gw"] }), /reserved/);
});

test("model references: only the first slash separates provider from model", () => {
  assert.deepEqual(parseModelRef("oneai/deepseek-v4.1-flash:free"), { provider: "oneai", model: "deepseek-v4.1-flash:free" });
  assert.deepEqual(parseModelRef("openrouter/moonshotai/kimi-k2"), { provider: "openrouter", model: "moonshotai/kimi-k2" });
  assert.equal(formatModelRef("oneai", "auto:best"), "oneai/auto:best");
  assert.throws(() => parseModelRef("noslash"), /must look like provider\/model/);
  assert.throws(() => parseModelRef("/model"), /must look like/);
  assert.throws(() => parseModelRef("provider/"), /must look like/);
  assert.throws(() => parseModelRef(""), /non-empty/);
});

test("resolving a model reports metadata, or that the provider owns its catalogue", () => {
  const registry = validateRegistry([structuredClone(custom), structuredClone(builtin)]);
  const resolved = resolveModel(registry, "gw/coder-1");
  assert.equal(resolved.name, "Coder 1");
  assert.equal(resolved.catalogue, "registry");
  assert.deepEqual(resolved.limit, { context: 200000, output: 16000 });
  const unknownModel = resolveModel(registry, "gw/reason:free");
  assert.equal(unknownModel.name, "Reasoner (free)");
  assert.equal(unknownModel.capabilities, null, "unknown metadata stays unknown, it is never invented");
  assert.equal(resolveModel(registry, "openrouter/anything").catalogue, "provider");
  assert.throws(() => resolveModel(registry, "ghost/x"), /unknown provider "ghost"/);
  assert.throws(() => resolveModel(registry, "gw/nope"), /unknown model "nope"/);
});

test("listModels enumerates provider/model refs across providers", () => {
  const registry = validateRegistry([structuredClone(custom), structuredClone(builtin)]);
  assert.deepEqual(listModels(registry).map((m) => m.ref).sort(), ["gw/coder-1", "gw/reason:free"]);
});

test("runtime compilation emits references, never values", () => {
  const out = toRuntimeProviders([structuredClone(custom), structuredClone(builtin)]);
  assert.deepEqual(out.gw.env, ["GW_API_KEY"]);
  assert.equal(out.gw.settings.apiKey, "{env:GW_API_KEY}");
  assert.equal(out.gw.settings.baseURL, "https://gw.example.com/v1");
  assert.equal(out.gw.package, "@opencode/ai/providers/openai-compatible");
  // Registry-only metadata is not emitted into the runtime schema.
  assert.equal(out.gw.protocol, undefined);
  assert.equal(out.gw.models["coder-1"].capabilities, undefined);
  assert.equal(out.gw.models["coder-1"].role, undefined);
  assert.deepEqual(out.gw.models["coder-1"], { name: "Coder 1", limit: { context: 200000, output: 16000 } });
  // A provider with no declared models emits no models block at all.
  assert.equal(out.openrouter.models, undefined);
  const local = toRuntimeProviders([{
    id: "local", name: "Local", package: "@opencode/ai/providers/openai-compatible",
    protocol: "openai-compatible", baseURL: "http://127.0.0.1:11434/v1", models: {},
  }]).local;
  assert.equal(local.settings.baseURL, "http://127.0.0.1:11434/v1");
  assert.equal(local.settings.apiKey, undefined);
  assert.equal(local.env, undefined);
  assert.doesNotMatch(JSON.stringify(out), /sk-|Bearer |\{file:/);
});

test("include filter limits which providers reach the runtime config", () => {
  const out = toRuntimeProviders([structuredClone(custom), structuredClone(builtin)], { include: ["openrouter"] });
  assert.deepEqual(Object.keys(out), ["openrouter"]);
});

test("summaries expose variable names and endpoints only", () => {
  const [summary] = summarizeProviders([structuredClone(custom)]);
  assert.equal(summary.credential, "env:GW_API_KEY");
  assert.equal(summary.models, 2);
  assert.doesNotMatch(JSON.stringify(summary), /apiKey/);
});
